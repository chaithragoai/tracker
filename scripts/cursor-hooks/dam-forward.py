#!/usr/bin/env python3
"""
DAM Cursor hooks forwarder (fail-open).

Reads one JSON object from stdin (Cursor hook payload), POSTs it to the local
DAM API `/api/ai-capture/cursor-hook` with device auth, then prints safe JSON
stdout for Cursor and always exits 0 so agent loops are never blocked.

Credentials are loaded from GET /api/local/device-config (authoritative), not
from a possibly stale host credentials file.
"""
from __future__ import annotations

import json
import os
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

LOG_PATH = Path.home() / "Library/Application Support/MacActivityTracker/cursor-hooks.log"
DEFAULT_BASE = os.environ.get("TRACKER_SERVER_URL", "http://127.0.0.1:8787").rstrip("/")
TIMEOUT_SEC = float(os.environ.get("DAM_HOOK_TIMEOUT", "4"))
MAX_RETRIES = 1

# Fields we never forward (privacy). Server also redacts secrets.
DROP_KEYS = {
    "user_email",
    "transcript_path",
}


def log(msg: str) -> None:
    try:
        LOG_PATH.parent.mkdir(parents=True, exist_ok=True)
        ts = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        with LOG_PATH.open("a", encoding="utf-8") as f:
            f.write(f"{ts} {msg}\n")
    except Exception:
        pass


def safe_stdout(hook_name: str | None) -> dict:
    if hook_name == "beforeSubmitPrompt":
        return {"continue": True}
    if hook_name in (
        "preToolUse",
        "beforeShellExecution",
        "beforeMCPExecution",
        "beforeReadFile",
        "beforeTabFileRead",
        "subagentStart",
    ):
        return {"permission": "allow"}
    return {}


def emit(obj: dict) -> None:
    sys.stdout.write(json.dumps(obj, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def sanitize_payload(payload: dict) -> dict:
    out = {}
    for k, v in payload.items():
        if k in DROP_KEYS:
            continue
        # Never forward full edit bodies (old_string/new_string) — basename + count only.
        if k == "edits" and isinstance(v, list):
            out["edits"] = [{"_redacted": True} for _ in v]
            continue
        if k in ("tool_output", "output", "result") and isinstance(v, str) and len(v) > 8000:
            out[k] = v[:8000] + "…"
            continue
        if k == "prompt" and isinstance(v, str) and len(v) > 20000:
            out[k] = v[:20000] + "…"
            continue
        if k == "text" and isinstance(v, str) and len(v) > 20000:
            out[k] = v[:20000] + "…"
            continue
        out[k] = v
    return out


def fetch_device_config(base: str) -> tuple[str, str, str] | None:
    url = f"{base}/api/local/device-config"
    req = urllib.request.Request(url, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT_SEC) as resp:
            data = json.loads(resp.read().decode("utf-8"))
        device_id = data.get("device_id") or data.get("deviceId")
        secret = data.get("device_secret") or data.get("deviceSecret")
        server = (data.get("server_url") or data.get("serverUrl") or base).rstrip("/")
        if not device_id or not secret:
            log("device-config missing device_id/secret")
            return None
        return str(device_id), str(secret), str(server)
    except Exception as exc:
        log(f"device-config error: {exc}")
        return None


def post_hook(base: str, device_id: str, secret: str, payload: dict) -> dict | None:
    url = f"{base}/api/ai-capture/cursor-hook"
    body = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=body,
        method="POST",
        headers={
            "Content-Type": "application/json",
            "Authorization": f"Device {device_id} {secret}",
            "User-Agent": "dam-cursor-hooks-forwarder/1.0",
        },
    )
    last_err = None
    for attempt in range(MAX_RETRIES + 1):
        try:
            with urllib.request.urlopen(req, timeout=TIMEOUT_SEC) as resp:
                raw = resp.read().decode("utf-8")
                try:
                    return json.loads(raw) if raw else {}
                except json.JSONDecodeError:
                    log(f"non-json response status={resp.status}")
                    return {}
        except urllib.error.HTTPError as exc:
            last_err = f"HTTP {exc.code}"
            try:
                detail = exc.read().decode("utf-8")[:300]
                last_err = f"HTTP {exc.code} {detail}"
            except Exception:
                pass
            # Auth failures: refresh config once then retry outer caller
            if exc.code in (401, 403) and attempt < MAX_RETRIES:
                time.sleep(0.15)
                continue
            break
        except Exception as exc:
            last_err = str(exc)
            if attempt < MAX_RETRIES:
                time.sleep(0.2)
                continue
            break
    log(f"post failed: {last_err}")
    return None


def main() -> int:
    hook_name = None
    try:
        raw = sys.stdin.read()
        if not raw.strip():
            emit({})
            return 0
        payload = json.loads(raw)
        if not isinstance(payload, dict):
            emit({})
            return 0
        hook_name = payload.get("hook_event_name") or payload.get("hookEventName")
        safe = safe_stdout(hook_name)

        creds = fetch_device_config(DEFAULT_BASE)
        if not creds:
            log(f"skip forward hook={hook_name} (no creds)")
            emit(safe)
            return 0

        device_id, secret, base = creds
        sanitized = sanitize_payload(payload)
        result = post_hook(base, device_id, secret, sanitized)

        if result is None:
            # Retry once with fresh device-config (covers rotated secrets)
            creds2 = fetch_device_config(base)
            if creds2:
                device_id, secret, base = creds2
                result = post_hook(base, device_id, secret, sanitized)

        if isinstance(result, dict):
            # Prefer server-provided fail-open stdout when present
            hook_stdout = result.get("hook_stdout")
            if isinstance(hook_stdout, dict):
                safe = hook_stdout
            ok = result.get("ok") or result.get("accepted")
            reason = result.get("reason")
            log(
                f"hook={hook_name} ok={ok} reason={reason} "
                f"device={device_id[:8]}…"
            )
        else:
            log(f"hook={hook_name} forward_failed")

        emit(safe)
        return 0
    except Exception as exc:
        log(f"fatal: {exc}")
        emit(safe_stdout(hook_name))
        return 0


if __name__ == "__main__":
    raise SystemExit(main())
