# DAM Phase 3 – Step 25: Chrome Extension Heartbeat Reliability Fix

**Date:** 2026-12-01  
**Mode:** Inspect → implement → test → live verification.

## Background

Step 24 confirmed:
- Chrome remained open.
- Extension heartbeats stopped at 10:37:53 IST.
- Server and PostgreSQL were healthy.
- The MV3 service worker / chrome.alarms path is the suspected failure.
- `postHeartbeat` silently catches errors and does not properly check `response.ok`.

## Objective

Make Chrome Extension heartbeat failures visible and improve heartbeat reliability without generating fake activity.

## Tasks

1. Inspect the existing heartbeat implementation in `extension/background.js`.
2. Fix `postHeartbeat`:
   - Check HTTP response status.
   - Handle network failures.
   - Record successful and failed attempts.
   - Never log credentials, tokens or private browsing content.
3. Improve service-worker alarm registration and recovery:
   - Ensure the one-minute heartbeat alarm is registered reliably.
   - Re-register it safely on service-worker startup.
   - Prevent duplicate alarms.
   - Handle alarm callback failures.
4. Add a small host-visible diagnostic log containing timestamps, attempt results and safe error details.
5. Preserve existing outbox behaviour for actual activity events.
6. Do not queue heartbeats as user activity.
7. Do not generate synthetic activity or fake heartbeats.
8. Preserve existing authentication, deduplication and privacy protections.
9. Check whether Capture Health can distinguish:
   - Chrome closed.
   - Chrome open but extension heartbeat overdue.
   - Heartbeat request failed.
   - Extension successfully connected.

## Testing

- Test successful heartbeat delivery.
- Test HTTP 401/403 responses.
- Test server unavailable/network failure.
- Test service-worker startup and alarm re-registration.
- Test duplicate alarm prevention.
- Test that activity outbox delivery remains unaffected.
- Verify heartbeat records reach PostgreSQL.
- Verify Capture Health changes to Healthy after successful heartbeats.

## Safety

- Do not rewrite historical PostgreSQL data.
- Do not change idle measurement or classification.
- Do not change PACA attribution or sticky task.
- Do not kill the Mac Agent or legacy process.
- Do not modify unrelated Mac Agent functionality.
- Back up affected files before changes.
- Do not reload or reinstall the extension without first explaining why it is required.

## Final Report

Create `DAM_PHASE3_STEP25_CHROME_HEARTBEAT_FIX_REPORT.md`.

Include:
- Root cause addressed.
- Files changed.
- Tests and results.
- Live PostgreSQL verification.
- Actual extension heartbeat timestamps.
- Capture Health status.
- Remaining limitations.

Give an honest verdict: SUCCESSFUL, PARTIAL or BLOCKED.

Do not claim success based only on unit tests. Perform real live verification.