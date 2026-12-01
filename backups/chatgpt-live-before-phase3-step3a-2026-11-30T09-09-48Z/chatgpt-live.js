/**
 * ChatGPT live capture — content script for chatgpt.com / chat.openai.com.
 *
 * Sends conversation id, title, and visible message role/text to the extension
 * service worker for POST /api/ai-capture/chatgpt-live (consent-gated server-side).
 * Never reads password fields. Does not send cookies or auth headers.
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

  function isChatgptHost() {
    const h = location.hostname;
    if (h === 'chatgpt.com' || h === 'www.chatgpt.com' || h === 'chat.openai.com') return true;
    // Local harness: allow before/after history.replaceState to /c/dam-harness-conversation
    if (h === '127.0.0.1' || h === 'localhost') {
      const blob = `${location.pathname} ${location.href} ${document.title || ''}`;
      if (/chatgpt-live-harness|dam-harness-conversation|DAM Harness/i.test(blob)) return true;
    }
    return false;
  }

  function conversationIdFromUrl() {
    const m = location.pathname.match(/\/(?:c|uc)\/([a-zA-Z0-9_-]+)/);
    if (m) return m[1];
    const m2 = location.pathname.match(/\/g\/[^/]+\/c\/([a-zA-Z0-9_-]+)/);
    return m2 ? m2[1] : null;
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

  /**
   * Extract visible turn messages. Prefer official data-message-* attrs;
   * fall back to role-labelled articles.
   */
  function pushMsg(out, role, text, id, idx) {
    const clipped = clipText(text);
    if (!clipped) return;
    const content = looksSensitive(clipped) && role === 'user' ? '[REDACTED_SENSITIVE]' : clipped;
    out.push({
      role,
      content,
      externalMessageId: id || `dom:${role}:${idx}:${hashLite(clipped)}`,
    });
  }

  function collectMessages() {
    const out = [];
    const nodes = document.querySelectorAll('[data-message-author-role]');
    if (nodes.length) {
      nodes.forEach((el, idx) => {
        const role = (el.getAttribute('data-message-author-role') || 'unknown').toLowerCase();
        if (role !== 'user' && role !== 'assistant' && role !== 'system') return;
        const id = el.getAttribute('data-message-id') || el.getAttribute('data-testid') || null;
        const body =
          el.querySelector('.markdown, [class*="markdown"], .whitespace-pre-wrap')
          || el;
        pushMsg(out, role, body.innerText || body.textContent || '', id, idx);
      });
      return out;
    }

    // Fallback A: articles
    document.querySelectorAll('article').forEach((el, idx) => {
      const label = `${el.getAttribute('data-testid') || ''} ${el.getAttribute('aria-label') || ''}`.toLowerCase();
      let role = 'unknown';
      if (/assistant|chatgpt/.test(label)) role = 'assistant';
      else if (/user|you/.test(label)) role = 'user';
      else return;
      pushMsg(out, role, el.innerText || '', null, idx);
    });
    if (out.length) return out;

    // Fallback B: turn containers used by some ChatGPT builds
    document.querySelectorAll('[data-testid="conversation-turn"], div[class*="agent-turn"], div[class*="group/conversation"]').forEach((el, idx) => {
      const text = clipText(el.innerText || '');
      if (!text || text.length < 2) return;
      const role = /you said|user/i.test(el.innerText?.slice(0, 40) || '') ? 'user' : 'assistant';
      pushMsg(out, role, text, el.getAttribute('data-testid'), idx);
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
    // Skip only when a visible password field is present (avoid hidden login inputs).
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

    // Bound memory
    if (sentKeys.size > 2000) {
      const keep = [...sentKeys].slice(-1000);
      sentKeys.clear();
      keep.forEach((k) => sentKeys.add(k));
    }

    const title = pageTitle();
    const urlPath = location.pathname.slice(0, 300);
    try {
      // Preferred path (background.js ≥0.3.3)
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
      // Compatibility path: existing pageOperation → /api/events → server bridges to ingestChatgptLive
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
      // Extension context invalidated
    }
  }

  function start() {
    if (!isChatgptHost()) return;
    flush();
    timer = setInterval(flush, SCAN_MS);
    try {
      observer = new MutationObserver(() => {
        clearTimeout(observer._t);
        observer._t = setTimeout(flush, 600);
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
