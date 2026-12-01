/**
 * Content script — semantic operations only (not raw keylogging).
 * Never records password/sensitive field values.
 */

(function () {
  if (window.__macActivityTrackerContent) return;
  window.__macActivityTrackerContent = true;

  const SENSITIVE_TYPE = /password|email|tel|hidden/i;
  const SENSITIVE_NAME = /pass|token|secret|card|cvv|ssn|otp|auth/i;

  document.addEventListener('click', onClick, true);
  document.addEventListener('submit', onSubmit, true);
  document.addEventListener('change', onChange, true);

  // Detect in-page search boxes (heuristic)
  document.addEventListener(
    'keydown',
    (e) => {
      if (e.key !== 'Enter') return;
      const el = e.target;
      if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)) return;
      if (isSensitive(el)) return;
      if (looksLikeSearch(el)) {
        send('search', 'unknown', {
          semantic: 'search_submitted',
          fieldName: safeName(el),
          queryLength: (el.value || '').length,
          // Do not send the query text by default (privacy)
        });
      }
    },
    true
  );

  function onClick(e) {
    const el = e.target;
    if (!(el instanceof Element)) return;
    const interactive = el.closest('a, button, [role="button"], input[type="submit"], input[type="button"]');
    if (!interactive) return;

    const semantic = classifyClick(interactive);
    send('click', 'unknown', {
      semantic,
      tag: interactive.tagName.toLowerCase(),
      text: clipText(interactive),
      href: interactive instanceof HTMLAnchorElement ? safeHref(interactive.href) : undefined,
    });
  }

  function onSubmit(e) {
    const form = e.target;
    if (!(form instanceof HTMLFormElement)) return;
    if (formHasSensitiveFields(form)) {
      send('formSubmit', 'unknown', {
        semantic: 'form_submitted_sensitive_redacted',
        action: safeHref(form.action || location.href),
        method: (form.method || 'get').toLowerCase(),
        fieldCount: form.elements.length,
      });
      return;
    }
    send('formSubmit', 'unknown', {
      semantic: 'form_submitted',
      action: safeHref(form.action || location.href),
      method: (form.method || 'get').toLowerCase(),
      fieldCount: form.elements.length,
    });
  }

  function onChange(e) {
    const el = e.target;
    if (!(el instanceof HTMLSelectElement || el instanceof HTMLInputElement)) return;
    if (isSensitive(el)) return;
    if (el instanceof HTMLSelectElement || el.type === 'checkbox' || el.type === 'radio' || el.type === 'search') {
      send('operation', 'unknown', {
        semantic: el instanceof HTMLSelectElement ? 'filter_changed' : 'input_changed',
        fieldName: safeName(el),
        inputType: el instanceof HTMLInputElement ? el.type : 'select',
      });
    }
  }

  function classifyClick(el) {
    const text = (el.textContent || '').toLowerCase();
    if (/search|find|filter|query/.test(text)) return 'clicked_search_control';
    if (/submit|save|send|create|update|delete/.test(text)) return 'clicked_action_control';
    if (el instanceof HTMLAnchorElement) return 'opened_link';
    return 'clicked_control';
  }

  function looksLikeSearch(el) {
    if (el instanceof HTMLInputElement && (el.type === 'search' || el.name === 'q' || el.name === 'query')) return true;
    const attrs = `${el.name || ''} ${el.id || ''} ${el.placeholder || ''} ${el.getAttribute('aria-label') || ''}`.toLowerCase();
    return /search|query|filter|find/.test(attrs);
  }

  function isSensitive(el) {
    if (el instanceof HTMLInputElement) {
      if (SENSITIVE_TYPE.test(el.type || '')) return true;
      if (el.autocomplete && /password|cc-|one-time/i.test(el.autocomplete)) return true;
    }
    return SENSITIVE_NAME.test(safeName(el));
  }

  function formHasSensitiveFields(form) {
    for (const el of Array.from(form.elements)) {
      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
        if (isSensitive(el)) return true;
      }
    }
    return false;
  }

  function safeName(el) {
    return el.name || el.id || el.getAttribute('aria-label') || '';
  }

  function clipText(el) {
    const t = (el.getAttribute('aria-label') || el.textContent || '').replace(/\s+/g, ' ').trim();
    return t.slice(0, 80);
  }

  function safeHref(href) {
    try {
      const u = new URL(href, location.href);
      // Strip likely secrets from query
      for (const key of [...u.searchParams.keys()]) {
        if (/token|pass|secret|key|auth|session/i.test(key)) u.searchParams.set(key, 'REDACTED');
      }
      return u.toString().slice(0, 500);
    } catch {
      return undefined;
    }
  }

  function send(operationType, outcome, metadata) {
    try {
      chrome.runtime.sendMessage({
        type: 'pageOperation',
        operationType,
        outcome,
        metadata,
      });
    } catch {
      // Extension context invalidated
    }
  }

  /**
   * Step 28 — lightweight SW wake while a normal http(s) page is open.
   * Step 29 — diagnostic pings / contentScriptReady (no URLs or page content).
   * Visible pages only. Does not guarantee timers when all tabs are chrome:// or idle.
   */
  const HEARTBEAT_PING_MS = 60_000;
  let pingTimer = null;

  function reportWakeDiag(payload) {
    try {
      chrome.runtime.sendMessage({ type: 'damWakeDiag', ...payload }, () => {
        void chrome.runtime.lastError;
      });
    } catch {
      // Extension context invalidated
    }
  }

  function announceContentScriptReady() {
    const visibilityState = document.visibilityState;
    try {
      chrome.runtime.sendMessage({
        type: 'contentScriptReady',
        visibilityState,
      }, () => {
        const err = chrome.runtime.lastError?.message || null;
        // Do not claim injection success here — only record messaging failure tokens.
        if (!err) return;
        reportWakeDiag({
          kind: 'content_ready',
          visibilityState,
          sent: false,
          messagingError: err,
          reason: 'send_failed',
        });
      });
    } catch (err) {
      reportWakeDiag({
        kind: 'content_ready',
        visibilityState,
        sent: false,
        messagingError: err?.message || 'send_failed',
        reason: 'send_threw',
      });
    }
  }

  function pingHeartbeatCheck() {
    const visibilityState = document.visibilityState;
    try {
      if (visibilityState !== 'visible') {
        reportWakeDiag({
          kind: 'content_ping',
          visibilityState,
          sent: false,
          reason: 'not_visible',
        });
        return;
      }
      chrome.runtime.sendMessage({ type: 'damHeartbeatCheck' }, () => {
        const err = chrome.runtime.lastError?.message || null;
        reportWakeDiag({
          kind: 'content_ping',
          visibilityState,
          sent: true,
          messagingError: err,
          reason: err ? undefined : null,
        });
      });
    } catch (err) {
      reportWakeDiag({
        kind: 'content_ping',
        visibilityState,
        sent: false,
        messagingError: err?.message || 'send_failed',
        reason: 'send_threw',
      });
    }
  }

  function startHeartbeatWatchdog() {
    if (pingTimer != null) return;
    pingHeartbeatCheck();
    pingTimer = setInterval(pingHeartbeatCheck, HEARTBEAT_PING_MS);
  }

  function stopHeartbeatWatchdog() {
    if (pingTimer == null) return;
    clearInterval(pingTimer);
    pingTimer = null;
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') startHeartbeatWatchdog();
    else stopHeartbeatWatchdog();
  });

  announceContentScriptReady();
  if (document.visibilityState === 'visible') startHeartbeatWatchdog();
})();

/* PHASE3_STEP3_CHATGPT_LIVE_APPEND — Step3A DOM collectors */
/**
 * ChatGPT live capture — content script for chatgpt.com / chat.openai.com.
 *
 * Sends conversation id, title, and visible message role/text to the extension
 * service worker for POST /api/ai-capture/chatgpt-live (consent-gated server-side).
 * Never reads password fields. Does not send cookies or auth headers.
 *
 * 2026 logged-in ChatGPT often has ZERO [data-message-author-role] nodes.
 * Collectors verified against current exporters / live DOM reports:
 *  - legacy data-message-author-role / data-message-id
 *  - li[data-message-role]
 *  - [data-chatgpt-search-unit-key$=":user|:assistant"]
 *  - section/div[data-turn="user|assistant"]
 *  - main h4.sr-only "You said:" / "ChatGPT said:" siblings
 */
(function () {
  if (window.__macActivityTrackerChatgptLive) return;
  window.__macActivityTrackerChatgptLive = true;

  const MAX_TEXT = 20_000;
  const SCAN_MS = 2500;
  const sentKeys = new Set();
  let consentCached = null; // null unknown | boolean
  let consentCheckedAt = 0;
  let timer = null;
  let observer = null;
  let lastHref = location.href;

  function isChatgptHost() {
    const h = location.hostname;
    if (h === 'chatgpt.com' || h === 'www.chatgpt.com' || h === 'chat.openai.com') return true;
    if (h === '127.0.0.1' || h === 'localhost') {
      const blob = `${location.pathname} ${location.href} ${document.title || ''}`;
      if (/chatgpt-live-harness|dam-harness-conversation|DAM Harness/i.test(blob)) return true;
    }
    return false;
  }

  function conversationIdFromUrl() {
    const m = location.pathname.match(/\/(?:c|uc)\/([a-zA-Z0-9_.:%-]+)/);
    if (m) return decodeURIComponent(m[1]);
    const m2 = location.pathname.match(/\/g\/[^/]+\/c\/([a-zA-Z0-9_.:%-]+)/);
    return m2 ? decodeURIComponent(m2[1]) : null;
  }

  function pageTitle() {
    const t = (document.title || '').replace(/\s*[—–|-]\s*ChatGPT\s*$/i, '').trim();
    return t.slice(0, 500) || null;
  }

  function clipText(s) {
    const t = String(s || '').replace(/\s+/g, ' ').trim();
    if (!t) return '';
    return t.length > MAX_TEXT ? `${t.slice(0, MAX_TEXT)}…` : t;
  }

  function looksSensitive(text) {
    return /(?:^|\s)(?:password|passwd|api[_-]?key|secret|bearer\s+[a-z0-9._\-]+)\s*[:=]/i.test(text);
  }

  function isVisible(el) {
    if (!(el instanceof Element)) return false;
    if (el.closest('form, [data-thread-composer-backdrop], [data-testid="composer"]')) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  function extractBodyText(el) {
    if (!el) return '';
    const body =
      el.querySelector('.markdown, .prose, [class*="markdown"], [class*="prose"], [data-message-content], .whitespace-pre-wrap')
      || el;
    // Avoid sucking in huge chrome chrome (action bars) when possible
    return clipText(body.innerText || body.textContent || '');
  }

  function pushMsg(out, role, text, id, idx) {
    const clipped = clipText(text);
    if (!clipped || clipped.length < 1) return;
    // Skip pure UI chrome
    if (/^(Copy|Share|Good response|Bad response|Continue generating)$/i.test(clipped)) return;
    const content = looksSensitive(clipped) && role === 'user' ? '[REDACTED_SENSITIVE]' : clipped;
    const externalMessageId = id || `dom:${role}:${idx}:${hashLite(clipped)}`;
    out.push({ role, content, externalMessageId });
  }

  function roleFromUnitKey(el) {
    const key = String(el.getAttribute('data-chatgpt-search-unit-key') || '');
    const m = key.match(/:(user|assistant|system)$/i);
    return m ? m[1].toLowerCase() : '';
  }

  function messageIdFromEl(el) {
    if (!el) return null;
    const raw =
      el.getAttribute('data-message-id')
      || el.getAttribute('data-chatgpt-search-message-ids')
      || el.getAttribute('data-testid')
      || null;
    if (!raw) return null;
    // data-chatgpt-search-message-ids can list the same UUID twice; keep first token only.
    const first = String(raw).trim().split(/[\s,]+/).filter(Boolean)[0];
    return first || null;
  }

  /**
   * Extract visible turn messages across ChatGPT DOM generations (2024–2026).
   */
  function collectMessages() {
    const out = [];
    const seen = new Set();

    function add(role, text, id, idx) {
      if (!role || (role !== 'user' && role !== 'assistant' && role !== 'system')) return;
      const clipped = clipText(text);
      if (!clipped) return;
      const dedupe = `${role}|${id || ''}|${hashLite(clipped)}`;
      if (seen.has(dedupe)) return;
      seen.add(dedupe);
      pushMsg(out, role, clipped, id, idx);
    }

    // 1) Legacy OpenAI attrs (harness + older builds)
    document.querySelectorAll('[data-message-author-role]').forEach((el, idx) => {
      const role = (el.getAttribute('data-message-author-role') || '').toLowerCase();
      add(role, extractBodyText(el), messageIdFromEl(el), idx);
    });
    if (out.length) return out;

    // 2) Signed-in 2026 search-unit keys (…:user / …:assistant)
    const units = document.querySelectorAll(
      '[data-chatgpt-search-unit-key$=":user"], [data-chatgpt-search-unit-key$=":assistant"], [data-chatgpt-search-unit-key$=":system"]'
    );
    if (units.length) {
      units.forEach((el, idx) => {
        const role = roleFromUnitKey(el);
        add(role, extractBodyText(el), messageIdFromEl(el) || el.getAttribute('data-chatgpt-search-unit-key'), idx);
      });
      if (out.length) return out;
    }

    // 3) li[data-message-role] (logged-out / alternate layout)
    document.querySelectorAll('li[data-message-role]').forEach((el, idx) => {
      const role = (el.getAttribute('data-message-role') || '').toLowerCase();
      add(role, extractBodyText(el), messageIdFromEl(el), idx);
    });
    if (out.length) return out;

    // 4) section/div[data-turn="user|assistant"]
    document.querySelectorAll('[data-turn="user"], [data-turn="assistant"], [data-turn="system"], section[data-turn], div[data-turn]').forEach((el, idx) => {
      const role = (el.getAttribute('data-turn') || '').toLowerCase();
      add(role, extractBodyText(el), messageIdFromEl(el) || el.getAttribute('data-turn-id'), idx);
    });
    if (out.length) return out;

    // 5) conversation-turn testids
    document.querySelectorAll(
      'section[data-testid^="conversation-turn-"], article[data-testid*="conversation-turn"], div[data-testid^="conversation-turn-"], div[data-testid="conversation-turn"], .group\\/conversation-turn'
    ).forEach((el, idx) => {
      let role = 'unknown';
      const labeled = el.querySelector('[data-message-author-role], [data-message-role], [data-turn]');
      if (labeled) {
        role = (
          labeled.getAttribute('data-message-author-role')
          || labeled.getAttribute('data-message-role')
          || labeled.getAttribute('data-turn')
          || ''
        ).toLowerCase();
      }
      if (role !== 'user' && role !== 'assistant' && role !== 'system') {
        const head = (el.querySelector('h1,h2,h3,h4,h5,h6,.sr-only')?.textContent || '').toLowerCase();
        if (/you said|your message|user/i.test(head)) role = 'user';
        else if (/chatgpt said|assistant said|chatgpt/i.test(head)) role = 'assistant';
        else return;
      }
      add(role, extractBodyText(el), messageIdFromEl(el) || el.getAttribute('data-testid'), idx);
    });
    if (out.length) return out;

    // 6) sr-only "You said:" / "ChatGPT said:" headings (verified live 2026)
    const heads = document.querySelectorAll('main h4.sr-only, main h5.sr-only, main .sr-only, h4.sr-only');
    heads.forEach((h, idx) => {
      if (h.closest('form, [data-thread-composer-backdrop]')) return;
      const label = (h.textContent || '').trim();
      let role = '';
      if (/^you said|^your message|^あなた/i.test(label)) role = 'user';
      else if (/^chatgpt said|^assistant said|^chatgpt/i.test(label)) role = 'assistant';
      else return;
      // Body is typically the next sibling block
      let bodyEl = h.nextElementSibling;
      // Skip empty / chrome siblings
      while (bodyEl && !(bodyEl.innerText || '').trim()) bodyEl = bodyEl.nextElementSibling;
      const parent = h.closest('article, section, div[data-testid], li') || h.parentElement;
      const text = extractBodyText(bodyEl || parent);
      add(role, text, messageIdFromEl(parent || h), idx);
    });
    if (out.length) return out;

    // 7) Articles with role-ish labels
    document.querySelectorAll('article').forEach((el, idx) => {
      const label = `${el.getAttribute('data-testid') || ''} ${el.getAttribute('aria-label') || ''}`.toLowerCase();
      let role = 'unknown';
      if (/assistant|chatgpt/.test(label)) role = 'assistant';
      else if (/user|you/.test(label)) role = 'user';
      else return;
      add(role, extractBodyText(el), messageIdFromEl(el), idx);
    });

    return out;
  }

  function hashLite(text) {
    let h = 0;
    const s = String(text);
    for (let i = 0; i < Math.min(s.length, 400); i++) h = (h * 31 + s.charCodeAt(i)) | 0;
    return (h >>> 0).toString(16);
  }

  function askConsent() {
    const now = Date.now();
    if (consentCached != null && now - consentCheckedAt < 60_000) {
      return Promise.resolve(consentCached);
    }
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({ type: 'chatgptLiveConsentCheck' }, (res) => {
          if (chrome.runtime.lastError) {
            resolve(true); // let server gate
            return;
          }
          consentCached = res?.allowed !== false;
          consentCheckedAt = Date.now();
          resolve(consentCached);
        });
      } catch {
        resolve(true);
      }
    });
  }

  async function flush() {
    if (!isChatgptHost()) return;
    const pw = document.querySelector('input[type="password"]');
    if (pw && pw.offsetParent !== null) return;

    const allowed = await askConsent();
    if (!allowed) return;

    const conversationId = conversationIdFromUrl();
    const messages = collectMessages();
    if (!messages.length) return;

    const fresh = messages.filter((m) => {
      const key = `${conversationId || 'none'}|${m.externalMessageId}|${m.role}|${hashLite(m.content)}`;
      if (sentKeys.has(key)) return false;
      sentKeys.add(key);
      return true;
    });
    if (!fresh.length) return;

    if (sentKeys.size > 2000) {
      const keep = [...sentKeys].slice(-1000);
      sentKeys.clear();
      keep.forEach((k) => sentKeys.add(k));
    }

    const title = pageTitle();
    const urlPath = location.pathname.slice(0, 300);
    try {
      chrome.runtime.sendMessage({
        type: 'chatgptLiveCapture',
        conversationId,
        title,
        urlPath,
        messages: fresh,
      });
    } catch {
      /* ignore */
    }
    try {
      chrome.runtime.sendMessage({
        type: 'pageOperation',
        operationType: 'chatgptLiveMessage',
        outcome: 'success',
        metadata: {
          semantic: 'chatgpt_live',
          conversationId: conversationId || '',
          chatTitle: title || '',
          urlPath: urlPath || '',
          messagesJson: JSON.stringify(fresh).slice(0, 100000),
        },
      });
    } catch {
      /* Extension context invalidated */
    }
  }

  function onSpaNavigation() {
    if (location.href === lastHref) return;
    lastHref = location.href;
    // New conversation — allow re-send of overlapping hashes across chats
    sentKeys.clear();
    setTimeout(flush, 800);
    setTimeout(flush, 2500);
  }

  function patchHistory() {
    try {
      const wrap = (type) => {
        const orig = history[type];
        if (typeof orig !== 'function') return;
        history[type] = function patched() {
          const ret = orig.apply(this, arguments);
          onSpaNavigation();
          return ret;
        };
      };
      wrap('pushState');
      wrap('replaceState');
      window.addEventListener('popstate', onSpaNavigation);
    } catch {
      /* ignore */
    }
  }

  function start() {
    if (!isChatgptHost()) return;
    patchHistory();
    flush();
    setTimeout(flush, 1500);
    setTimeout(flush, 4000);
    timer = setInterval(() => {
      if (location.href !== lastHref) onSpaNavigation();
      flush();
    }, SCAN_MS);
    try {
      observer = new MutationObserver(() => {
        clearTimeout(observer._t);
        observer._t = setTimeout(flush, 700);
      });
      observer.observe(document.documentElement, { childList: true, subtree: true });
    } catch {
      /* ignore */
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }
})();
