/**
 * Event ingest + session projection.
 * Duplicate primary keys are ignored (restart-safe).
 */

import {
  buildAnalytics,
  activityCeilingMs,
  IDLE_CONTRIBUTION_MAX_MS,
  clampIdleEndMs,
  idleWindowsFromRows,
  unionIntervalSeconds,
} from './analytics.js';
import { formatLocalDate, localDayBounds } from './reportTimezone.js';
import { appendExtensionHeartbeatLog } from './extensionHeartbeatLog.js';
import { redactSensitiveQuery } from '../../../extension/lib/privacy.js';
import { isPrPilotDomain } from './prPilot.js';
import { columnExists, getLocalContext } from '../db/pg/database.js';
import { loadSettings } from './settings.js';
import { ingestChatgptLive } from './chatgptLive.js';

function asIso(value) {
  if (!value) return new Date().toISOString();
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return new Date().toISOString();
  return d.toISOString();
}

function nowIso() {
  return new Date().toISOString();
}

function metadataJson(meta) {
  if (!meta) return '{}';
  if (typeof meta === 'string') return meta;
  return JSON.stringify(meta);
}

function resolveDeviceId(explicit = null) {
  if (explicit != null) return explicit;
  try {
    return getLocalContext().deviceId;
  } catch {
    return null;
  }
}

/**
 * @param {object} [opts]
 * @param {string|null} [opts.deviceId] Server-authenticated device id only (never trust body.device_id).
 */
export async function insertEvent(db, raw, source = 'unknown', opts = {}) {
  const id = raw.id || crypto.randomUUID();
  const timestamp = asIso(raw.timestamp);
  const type = raw.type;
  if (!type) {
    throw new Error('event.type is required');
  }

  const app = raw.app || {};
  const outcome = raw.outcome || 'unknown';
  const enrichedMeta = enrichMetadata(raw);
  // Attribution comes only from authenticated context — ignore client-supplied device_id.
  const deviceId = opts.deviceId ?? null;

  const hasDeviceCol = await columnExists(db, 'events', 'device_id');
  const insert = db.prepare(hasDeviceCol ? `
    INSERT INTO events (
      id, timestamp, type, outcome,
      app_name, bundle_identifier, process_identifier,
      session_id, tab_session_id, duration_seconds,
      metadata_json, source, device_id
    ) VALUES (
      @id, @timestamp, @type, @outcome,
      @app_name, @bundle_identifier, @process_identifier,
      @session_id, @tab_session_id, @duration_seconds,
      @metadata_json, @source, @device_id
    )
    ON CONFLICT DO NOTHING
  ` : `
    INSERT INTO events (
      id, timestamp, type, outcome,
      app_name, bundle_identifier, process_identifier,
      session_id, tab_session_id, duration_seconds,
      metadata_json, source
    ) VALUES (
      @id, @timestamp, @type, @outcome,
      @app_name, @bundle_identifier, @process_identifier,
      @session_id, @tab_session_id, @duration_seconds,
      @metadata_json, @source
    )
    ON CONFLICT DO NOTHING
  `);

  const info = await insert.run({
    id,
    timestamp,
    type,
    outcome,
    app_name: app.name ?? null,
    bundle_identifier: app.bundleIdentifier ?? null,
    process_identifier: app.processIdentifier ?? null,
    session_id: raw.sessionId ?? null,
    tab_session_id: raw.tabSessionId ?? null,
    duration_seconds: raw.durationSeconds ?? null,
    metadata_json: metadataJson(enrichedMeta),
    source,
    device_id: deviceId,
  });

  const inserted = info.changes > 0;
  if (inserted) {
    await projectEvent(db, {
      ...raw,
      id,
      timestamp,
      type,
      outcome,
      app,
      sessionId: raw.sessionId,
      tabSessionId: raw.tabSessionId,
      durationSeconds: raw.durationSeconds,
      metadata: enrichedMeta,
      deviceId, // always server-auth attribution; overrides any body field
    });
    await touchStatus(db, { timestamp, type, app, raw, source, deviceId });
    if (deviceId) {
      // Heartbeats confirm reachability only — do not invent "recent activity".
      if (type === 'extensionHeartbeat') {
        await requireDeviceActivity().recordCheckInOnly(db, deviceId, timestamp);
        appendExtensionHeartbeatLog({
          ok: true,
          status: 200,
          at: timestamp,
          deviceId,
        });
      } else {
        await requireDeviceActivity().recordDeviceActivity(db, deviceId, source, timestamp);
      }
    }
    await indexEventForSearch(db, {
      id,
      type,
      timestamp,
      source,
      app,
      metadata: enrichedMeta,
    });
  }

  return { id, inserted, device_id: deviceId };
}

function requireDeviceActivity() {
  return {
    async recordCheckInOnly(db, deviceId, timestamp) {
      await db.prepare(`
        UPDATE devices SET last_check_in_at = ?, updated_at = ? WHERE id = ?
      `).run(timestamp, timestamp, deviceId);
    },
    async recordDeviceActivity(db, deviceId, source, timestamp) {
      const ts = timestamp;
      const prev = (await db.prepare(`
        SELECT last_check_in_at, last_mac_event_at, last_chrome_event_at FROM devices WHERE id = ?
      `).get(deviceId)) || {};
      const fields = ['updated_at = ?'];
      const params = [ts];
      if (isNewerOrEqualIso(ts, prev.last_check_in_at)) {
        fields.push('last_check_in_at = ?');
        params.push(ts);
      }
      if (source === 'mac-agent' && isNewerOrEqualIso(ts, prev.last_mac_event_at)) {
        fields.push('last_mac_event_at = ?');
        params.push(ts);
      }
      if (source === 'chrome-extension' && isNewerOrEqualIso(ts, prev.last_chrome_event_at)) {
        fields.push('last_chrome_event_at = ?');
        params.push(ts);
      }
      if (fields.length === 1) return; // only updated_at — nothing advanced
      params.push(deviceId);
      await db.prepare(`UPDATE devices SET ${fields.join(', ')} WHERE id = ?`).run(...params);
    },
  };
}

function safeStoredUrl(url) {
  if (!url) return null;
  return redactSensitiveQuery(String(url)) || String(url).slice(0, 500);
}

/** Merge safe browser fields into metadata for search (never passwords/values). */
function enrichMetadata(raw) {
  const base = typeof raw.metadata === 'object' && raw.metadata ? { ...raw.metadata } : {};
  const tab = raw.tab || {};
  if (raw.title || tab.title) base.title = String(raw.title || tab.title).slice(0, 300);
  const url = raw.url || tab.url;
  if (url) base.url = safeStoredUrl(url);
  if (raw.domain || tab.domain) base.domain = String(raw.domain || tab.domain).slice(0, 200);
  if (raw.browser || tab.browser) base.browser = String(raw.browser || tab.browser);
  if (isPrPilotDomain(raw.domain || tab.domain || url)) {
    base.workSurface = base.workSurface || 'pr_pilot';
    base.displayName = base.displayName || 'PR Pilot';
  }
  return base;
}

async function indexEventForSearch(db, { id, type, timestamp, source, app, metadata }) {
  try {
    let employeeId = null;
    let deviceId = null;
    try {
      const ctx = getLocalContext();
      employeeId = ctx.employeeId;
      deviceId = ctx.deviceId;
    } catch {
      employeeId = null;
      deviceId = null;
    }
    const title = metadata.title || app?.name || type;
    const body = [type, app?.name, app?.bundleIdentifier, metadata.domain, metadata.url, metadata.semantic, metadata.reason]
      .filter(Boolean)
      .join(' ');
    const day = formatLocalDate(timestamp);
    const titleVal = title || type;
    await db.prepare(`
      INSERT INTO activity_search (doc_id, doc_type, employee_id, device_id, title, body, source, day, search_vector)
      VALUES (?, 'event', ?, ?, ?, ?, ?, ?, to_tsvector('english', coalesce(?, '') || ' ' || coalesce(?, '')))
      ON CONFLICT (doc_type, doc_id) DO UPDATE SET
        title = EXCLUDED.title,
        body = EXCLUDED.body,
        source = EXCLUDED.source,
        day = EXCLUDED.day,
        search_vector = EXCLUDED.search_vector
    `).run(id, employeeId, deviceId, titleVal, body, source || 'unknown', day, titleVal, body);
  } catch {
    // Search table may not exist mid-migration
  }
}

async function projectEvent(db, event) {
  switch (event.type) {
    case 'sessionStarted':
      // Frontmost-app model: a new app session ends other still-open app sessions so
      // orphans from agent restarts do not keep accumulating concurrent time.
      await closeOtherOpenAppSessions(db, event);
      await upsertOpenAppSession(db, event);
      break;
    case 'sessionEnded':
    case 'appDeactivated':
      await closeAppSession(db, event);
      break;
    case 'idleStarted':
      await openIdle(db, event);
      break;
    case 'idleEnded':
      await closeIdle(db, event);
      break;
    case 'wake':
      // Valid recovery: close the appropriate open idle so it cannot subtract future focus.
      await closeIdle(db, event);
      break;
    case 'gapDetected':
      await insertGap(db, event);
      break;
    case 'tabSessionStarted':
      // Active-tab model: a new tab session ends other still-open tab sessions so
      // orphaned rows from extension reloads do not keep accumulating forever.
      await closeOtherOpenTabSessions(db, event);
      await upsertOpenTabSession(db, event);
      break;
    case 'tabSessionEnded':
      await closeTabSession(db, event);
      break;
    case 'contextUpdated':
      await applyAppContext(db, event);
      break;
    case 'chatgptLiveMessage':
      // Bridge from chrome-extension pageOperation → ai_messages (not focus time).
      await projectChatgptLiveMessage(db, event);
      break;
    case 'click':
    case 'search':
      await bumpTabEngagement(db, event, event.type === 'search' ? 2 : 1);
      break;
    case 'navigation':
      if (event.outcome === 'success') await bumpTabEngagement(db, event, 0.5);
      break;
    default:
      break;
  }
  await refreshDailySummary(db, formatLocalDate(event.timestamp), { deviceId: event.deviceId ?? null });
}

async function projectChatgptLiveMessage(db, event) {
  const meta = event.metadata || {};
  let messages = [];
  if (typeof meta.messagesJson === 'string' && meta.messagesJson) {
    try {
      const parsed = JSON.parse(meta.messagesJson);
      if (Array.isArray(parsed)) messages = parsed;
    } catch {
      messages = [];
    }
  }
  if (!messages.length && (meta.content || meta.text)) {
    messages = [{
      role: meta.role || 'unknown',
      content: meta.content || meta.text,
      externalMessageId: meta.externalMessageId || meta.messageId || null,
    }];
  }
  if (!messages.length) return;
  await ingestChatgptLive(db, loadSettings(), {
    conversationId: meta.conversationId || meta.externalConversationId || null,
    title: meta.chatTitle || meta.title || null,
    urlPath: meta.urlPath || null,
    messages,
  });
}

async function applyAppContext(db, event) {
  const sid = event.sessionId;
  if (!sid) return;
  const title = event.metadata?.windowTitle || event.metadata?.window_title || null;
  const hint = event.metadata?.projectHint || event.metadata?.project_hint || null;
  if (!title && !hint) return;
  if (!(await columnExists(db, 'app_sessions', 'window_title'))) return;
  await db.prepare(`
    UPDATE app_sessions
    SET window_title = COALESCE(?, window_title),
        project_hint = COALESCE(?, project_hint)
    WHERE id = ?
  `).run(title, hint, sid);
}

async function bumpTabEngagement(db, event, amount) {
  if (!(await columnExists(db, 'tab_sessions', 'engagement_score'))) return;
  const id = event.tabSessionId;
  if (id) {
    await db.prepare(`
      UPDATE tab_sessions SET engagement_score = COALESCE(engagement_score,0) + ?
      WHERE id = ?
    `).run(amount, id);
    return;
  }
  // Fall back: bump the currently open tab session
  const open = await db.prepare(`
    SELECT id FROM tab_sessions WHERE ended_at IS NULL ORDER BY started_at DESC LIMIT 1
  `).get();
  if (open) {
    await db.prepare(`
      UPDATE tab_sessions SET engagement_score = COALESCE(engagement_score,0) + ?
      WHERE id = ?
    `).run(amount, open.id);
  }
}

async function closeOtherOpenAppSessions(db, event) {
  const keepId = event.sessionId;
  if (!keepId) return;
  const ts = event.timestamp;
  const open = await db.prepare(`
    SELECT id, started_at FROM app_sessions
    WHERE ended_at IS NULL AND id != ?
  `).all(keepId);
  const upd = db.prepare(`
    UPDATE app_sessions
    SET ended_at = ?, duration_seconds = ?, end_reason = ?
    WHERE id = ? AND ended_at IS NULL
  `);
  for (const row of open) {
    const start = Date.parse(row.started_at);
    const end = Date.parse(ts);
    const duration = Number.isFinite(start) && Number.isFinite(end)
      ? Math.max(0, (end - start) / 1000)
      : 0;
    await upd.run(ts, duration, 'superseded_by_frontmost_app', row.id);
  }
}

async function upsertOpenAppSession(db, event) {
  if (!event.sessionId) return;
  const title = event.metadata?.windowTitle || event.metadata?.window_title || null;
  const hint = event.metadata?.projectHint || event.metadata?.project_hint || null;
  const hasCtx = await columnExists(db, 'app_sessions', 'window_title');
  const hasDevice = await columnExists(db, 'app_sessions', 'device_id');

  // Repair local/PG desync: a prior out-of-order sessionEnded may have inserted a
  // zero-duration closed row for this same session id. Re-open only that spurious case.
  const existing = await db.prepare(
    'SELECT id, started_at, ended_at, duration_seconds FROM app_sessions WHERE id = ?'
  ).get(event.sessionId);
  if (existing?.ended_at) {
    const dur = Number(existing.duration_seconds);
    const zeroDur = !Number.isFinite(dur) || dur <= 0;
    const sameInstant = String(existing.ended_at) === String(existing.started_at);
    if (zeroDur || sameInstant) {
      await db.prepare(`
        UPDATE app_sessions
        SET ended_at = NULL,
            duration_seconds = NULL,
            end_reason = NULL,
            was_idle = 0,
            window_title = COALESCE(?, window_title),
            project_hint = COALESCE(?, project_hint),
            device_id = COALESCE(?, device_id)
        WHERE id = ?
      `).run(title, hint, event.deviceId ?? null, event.sessionId);
      return;
    }
    // Legitimately closed — do not reopen (avoids double-counting).
    return;
  }

  if (hasDevice && hasCtx) {
    await db.prepare(`
      INSERT INTO app_sessions (
        id, app_name, bundle_identifier, process_identifier, started_at, was_idle, device_id, window_title, project_hint
      ) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        window_title = COALESCE(EXCLUDED.window_title, app_sessions.window_title),
        project_hint = COALESCE(EXCLUDED.project_hint, app_sessions.project_hint)
    `).run(
      event.sessionId,
      event.app?.name || 'Unknown',
      event.app?.bundleIdentifier ?? null,
      event.app?.processIdentifier ?? null,
      event.timestamp,
      event.deviceId ?? null,
      title,
      hint
    );
    return;
  }

  if (hasDevice) {
    await db.prepare(`
      INSERT INTO app_sessions (
        id, app_name, bundle_identifier, process_identifier, started_at, was_idle, device_id
      ) VALUES (?, ?, ?, ?, ?, 0, ?)
      ON CONFLICT DO NOTHING
    `).run(
      event.sessionId,
      event.app?.name || 'Unknown',
      event.app?.bundleIdentifier ?? null,
      event.app?.processIdentifier ?? null,
      event.timestamp,
      event.deviceId ?? null
    );
    return;
  }

  if (hasCtx) {
    await db.prepare(`
      INSERT INTO app_sessions (
        id, app_name, bundle_identifier, process_identifier, started_at, was_idle, window_title, project_hint
      ) VALUES (?, ?, ?, ?, ?, 0, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        window_title = COALESCE(EXCLUDED.window_title, app_sessions.window_title),
        project_hint = COALESCE(EXCLUDED.project_hint, app_sessions.project_hint)
    `).run(
      event.sessionId,
      event.app?.name || 'Unknown',
      event.app?.bundleIdentifier ?? null,
      event.app?.processIdentifier ?? null,
      event.timestamp,
      title,
      hint
    );
    return;
  }

  await db.prepare(`
    INSERT INTO app_sessions (
      id, app_name, bundle_identifier, process_identifier, started_at, was_idle
    ) VALUES (?, ?, ?, ?, ?, 0)
    ON CONFLICT DO NOTHING
  `).run(
    event.sessionId,
    event.app?.name || 'Unknown',
    event.app?.bundleIdentifier ?? null,
    event.app?.processIdentifier ?? null,
    event.timestamp
  );
}

async function closeAppSession(db, event) {
  if (!event.sessionId) return;
  const existing = await db.prepare('SELECT id, started_at, ended_at FROM app_sessions WHERE id = ?').get(event.sessionId);
  if (!existing) {
    // Late close without start — still record a closed row from metadata if possible
    await db.prepare(`
      INSERT INTO app_sessions (
        id, app_name, bundle_identifier, process_identifier,
        started_at, ended_at, duration_seconds, end_reason
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT DO NOTHING
    `).run(
      event.sessionId,
      event.app?.name || 'Unknown',
      event.app?.bundleIdentifier ?? null,
      event.app?.processIdentifier ?? null,
      event.timestamp,
      event.timestamp,
      event.durationSeconds ?? 0,
      event.metadata?.reason ?? event.type
    );
    return;
  }
  if (existing.ended_at) return; // already closed — no overlap rewrite

  const duration = event.durationSeconds ?? secondsBetween(existing.started_at, event.timestamp);
  await db.prepare(`
    UPDATE app_sessions
    SET ended_at = ?, duration_seconds = ?, end_reason = ?
    WHERE id = ? AND ended_at IS NULL
  `).run(event.timestamp, duration, event.metadata?.reason ?? event.type, event.sessionId);
}

async function openIdle(db, event) {
  const id = event.id;
  const ts = event.timestamp;
  // Only one open idle should be active. Close older open orphans at this idle's
  // start (real transition) so they cannot extend and wipe later measured time.
  // Cap orphan close span (Step 12): never write multi-week closed idles.
  const openOthers = await db.prepare(`
    SELECT id, started_at FROM idle_periods
    WHERE ended_at IS NULL AND id != ?
    ORDER BY started_at ASC
  `).all(id);
  const endMs = Date.parse(ts);
  for (const row of openOthers) {
    const startMs = Date.parse(row.started_at);
    // Orphan evidence: still-open idle while a new idleStarted arrives AND span would
    // exceed the safety cap (ancient open). Short overlaps close at the real transition.
    let endedAt = ts;
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && (endMs - startMs) > IDLE_CONTRIBUTION_MAX_MS) {
      endedAt = new Date(clampIdleEndMs(startMs, endMs, IDLE_CONTRIBUTION_MAX_MS)).toISOString();
    }
    const duration = secondsBetween(row.started_at, endedAt);
    await db.prepare(`
      UPDATE idle_periods SET ended_at = ?, duration_seconds = ? WHERE id = ? AND ended_at IS NULL
    `).run(endedAt, duration, row.id);
  }

  await db.prepare(`
    INSERT INTO idle_periods (id, started_at, interrupted_session_id)
    VALUES (?, ?, ?)
    ON CONFLICT DO NOTHING
  `).run(id, ts, event.sessionId ?? null);

  if (event.sessionId) {
    await db.prepare('UPDATE app_sessions SET was_idle = 1 WHERE id = ?').run(event.sessionId);
  }
}

/**
 * Close the open idle period that this idleEnded belongs to.
 * Prefer the interrupted session id when present; otherwise the most recent open
 * idle that started at or before this end (app may have switched during idle).
 * Never closes an open row that started after the end timestamp, and never invents
 * an end for unrelated stale orphans.
 */
async function closeIdle(db, event) {
  const ts = event.timestamp;
  let open = null;
  if (event.sessionId) {
    open = await db.prepare(`
      SELECT id, started_at FROM idle_periods
      WHERE ended_at IS NULL
        AND interrupted_session_id = ?
        AND started_at <= ?
      ORDER BY started_at DESC
      LIMIT 1
    `).get(event.sessionId, ts);
  }
  if (!open) {
    open = await db.prepare(`
      SELECT id, started_at FROM idle_periods
      WHERE ended_at IS NULL
        AND started_at <= ?
      ORDER BY started_at DESC
      LIMIT 1
    `).get(ts);
  }
  if (!open) return;
  // Store genuine idleEnded/wake end accurately (Step 16). Do not truncate a real
  // multi-hour HID idle to 30 minutes. Ancient orphan opens are closed on the
  // openIdle supersede path with a capped end instead.
  const duration = event.durationSeconds ?? secondsBetween(open.started_at, ts);
  await db.prepare(`
    UPDATE idle_periods SET ended_at = ?, duration_seconds = ? WHERE id = ?
  `).run(ts, duration, open.id);
}

async function insertGap(db, event) {
  const start = event.metadata?.gapStart || event.timestamp;
  const end = event.metadata?.gapEnd || event.timestamp;
  await db.prepare(`
    INSERT INTO tracking_gaps (id, started_at, ended_at, duration_seconds, reason)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT DO NOTHING
  `).run(
    event.id,
    asIso(start),
    asIso(end),
    event.durationSeconds ?? secondsBetween(start, end),
    event.metadata?.reason || 'unknown'
  );
}

async function closeOtherOpenTabSessions(db, event) {
  const keepId = event.tabSessionId || event.sessionId;
  if (!keepId) return;
  const ts = event.timestamp;
  const open = await db.prepare(`
    SELECT id, started_at FROM tab_sessions
    WHERE ended_at IS NULL AND id != ?
  `).all(keepId);
  const upd = db.prepare(`
    UPDATE tab_sessions
    SET ended_at = ?, duration_seconds = ?, end_reason = ?
    WHERE id = ? AND ended_at IS NULL
  `);
  for (const row of open) {
    const start = Date.parse(row.started_at);
    const end = Date.parse(ts);
    const duration = Number.isFinite(start) && Number.isFinite(end)
      ? Math.max(0, (end - start) / 1000)
      : 0;
    await upd.run(ts, duration, 'superseded_by_active_tab', row.id);
  }
}

async function upsertOpenTabSession(db, event) {
  if (!event.tabSessionId && !event.sessionId) return;
  const id = event.tabSessionId || event.sessionId;
  const tab = event.tab || {};
  const rawUrl = tab.url ?? event.url ?? null;
  const url = safeStoredUrl(rawUrl);
  const args = [
    id,
    event.browser || tab.browser || 'Chrome',
    tab.tabId ?? event.tabId ?? null,
    tab.title ?? event.title ?? null,
    url,
    tab.domain ?? event.domain ?? domainFromUrl(rawUrl),
    event.timestamp,
  ];
  if (await columnExists(db, 'tab_sessions', 'device_id')) {
    await db.prepare(`
      INSERT INTO tab_sessions (
        id, browser, tab_id, title, url, domain, started_at, device_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT DO NOTHING
    `).run(...args, event.deviceId ?? null);
    return;
  }
  await db.prepare(`
    INSERT INTO tab_sessions (
      id, browser, tab_id, title, url, domain, started_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT DO NOTHING
  `).run(...args);
}

async function closeTabSession(db, event) {
  const id = event.tabSessionId || event.sessionId;
  if (!id) return;
  const existing = await db.prepare('SELECT started_at, ended_at FROM tab_sessions WHERE id = ?').get(id);
  if (!existing || existing.ended_at) return;
  const duration = event.durationSeconds ?? secondsBetween(existing.started_at, event.timestamp);
  await db.prepare(`
    UPDATE tab_sessions
    SET ended_at = ?, duration_seconds = ?, end_reason = ?
    WHERE id = ? AND ended_at IS NULL
  `).run(event.timestamp, duration, event.metadata?.reason ?? event.type, id);
}

/** True when next ISO watermark should replace prev (missing prev always advances). */
function isNewerOrEqualIso(next, prev) {
  if (!next) return false;
  if (!prev) return true;
  const n = Date.parse(next);
  const p = Date.parse(prev);
  if (!Number.isFinite(n)) return false;
  if (!Number.isFinite(p)) return true;
  return n >= p;
}

async function touchStatus(db, { timestamp, type, app, raw, source, deviceId = null }) {
  const statusMap = {
    trackerStarted: 'running',
    trackerStopped: 'stopped',
    trackerPaused: 'paused',
    trackerResumed: 'running',
  };
  const patch = {
    last_event_at: timestamp,
  };
  if (statusMap[type]) patch.status = statusMap[type];
  if (app?.name) {
    patch.current_app_name = app.name;
    patch.current_bundle_identifier = app.bundleIdentifier ?? null;
  }
  if (raw.tab?.title || raw.title) {
    patch.current_tab_title = raw.tab?.title || raw.title;
    patch.current_tab_url = raw.tab?.url || raw.url || null;
  }

  const src = source || raw.source || '';
  if (src === 'mac-agent' || String(type).startsWith('app') || type === 'sessionStarted' || type === 'sessionEnded' || type === 'idleStarted' || type === 'idleEnded' || type === 'gapDetected' || type === 'sleep' || type === 'wake' || statusMap[type]) {
    patch.last_mac_event_at = timestamp;
  }
  if (src === 'chrome-extension' || type === 'extensionHeartbeat' || String(type).startsWith('tab') || ['click', 'search', 'formSubmit', 'navigation', 'download', 'upload', 'operation'].includes(type)) {
    patch.last_chrome_event_at = timestamp;
    patch.extension_last_seen_at = timestamp;
    patch.extension_connected = 1;
  }
  if (type === 'extensionHeartbeat') {
    patch.extension_last_seen_at = timestamp;
    patch.extension_connected = 1;
  }

  const statusDeviceId = resolveDeviceId(deviceId);
  if (!statusDeviceId) return;

  // Outbox may deliver older chrome events after newer heartbeats; never regress watermarks.
  const prev = (await db.prepare(`
    SELECT last_event_at, last_mac_event_at, last_chrome_event_at, extension_last_seen_at
    FROM tracker_status WHERE device_id = ?
  `).get(statusDeviceId)) || {};
  for (const key of ['last_event_at', 'last_mac_event_at', 'last_chrome_event_at', 'extension_last_seen_at']) {
    if (key in patch && !isNewerOrEqualIso(patch[key], prev[key])) {
      delete patch[key];
    }
  }
  // Regressing outbox rows must not rewrite extension_connected either.
  if (!('extension_last_seen_at' in patch)) {
    delete patch.extension_connected;
  }

  // Only update columns that exist (pre-migration safety)
  const colRows = await db.prepare(`
    SELECT column_name AS name
    FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'tracker_status'
  `).all();
  const existing = new Set(colRows.map((c) => c.name));
  const fields = Object.keys(patch).filter((f) => existing.has(f));
  if (!fields.length) return;
  const sets = fields.map((f) => `${f} = @${f}`).join(', ');
  const params = { device_id: statusDeviceId, updated_at: nowIso() };
  for (const f of fields) params[f] = patch[f];
  await db.prepare(`UPDATE tracker_status SET ${sets}, updated_at = @updated_at WHERE device_id = @device_id`).run(params);
}

/** Tracking health for dashboard / extension popup. */
export async function getTrackingHealth(db, { now = Date.now(), deviceId = null } = {}) {
  const statusDeviceId = resolveDeviceId(deviceId);
  const status = statusDeviceId
    ? (await db.prepare('SELECT * FROM tracker_status WHERE device_id = ?').get(statusDeviceId)) || {}
    : {};
  const chromeAgeSec = status.last_chrome_event_at
    ? Math.max(0, (now - Date.parse(status.last_chrome_event_at)) / 1000)
    : null;
  const macAgeSec = status.last_mac_event_at
    ? Math.max(0, (now - Date.parse(status.last_mac_event_at)) / 1000)
    : null;
  const extAgeSec = status.extension_last_seen_at
    ? Math.max(0, (now - Date.parse(status.extension_last_seen_at)) / 1000)
    : null;

  // Extension considered connected if seen within 3 minutes
  const extensionConnected = extAgeSec != null && extAgeSec < 180;

  return {
    status: status.status || 'unknown',
    current_app_name: status.current_app_name || null,
    current_bundle_identifier: status.current_bundle_identifier || null,
    current_tab_title: status.current_tab_title || null,
    current_tab_url: status.current_tab_url || null,
    last_event_at: status.last_event_at || null,
    last_mac_event_at: status.last_mac_event_at || null,
    last_chrome_event_at: status.last_chrome_event_at || null,
    extension_last_seen_at: status.extension_last_seen_at || null,
    extension_connected: extensionConnected,
    mac_event_age_seconds: macAgeSec,
    chrome_event_age_seconds: chromeAgeSec,
    notes: {
      timezone: 'Timestamps stored in UTC ISO-8601; dashboard displays local time.',
      appWebsiteSeparate: true,
      websiteTiming: 'Website time counts active-tab sessions (after Phase 1 hardening).',
    },
  };
}

export async function refreshDailySummary(db, day, { now = Date.now(), deviceId = null } = {}) {
  // Include open sessions by clipping to now (or end of IST day). Civil day = Asia/Kolkata.
  const bounds = localDayBounds(day);
  const dayStart = bounds.fromMs;
  const dayEnd = bounds.toMs; // exclusive next IST midnight
  const clipEndMs = Math.min(now, dayEnd);

  const dayStartIso = new Date(dayStart).toISOString();
  const dayEndIso = new Date(dayEnd).toISOString();
  const appSessions = await db.prepare(`
    SELECT * FROM app_sessions
    WHERE started_at < ? AND (ended_at IS NULL OR ended_at > ?)
  `).all(dayEndIso, dayStartIso);

  const tabSessions = await db.prepare(`
    SELECT * FROM tab_sessions
    WHERE started_at < ? AND (ended_at IS NULL OR ended_at > ?) AND domain IS NOT NULL
  `).all(dayEndIso, dayStartIso);

  const idlePeriods = await db.prepare(`
    SELECT started_at, ended_at FROM idle_periods
    WHERE started_at < ? AND (ended_at IS NULL OR ended_at > ?)
  `).all(dayEndIso, dayStartIso);

  let status = {};
  const statusDeviceId = resolveDeviceId(deviceId);
  try {
    if (statusDeviceId) {
      status = await db.prepare(`
        SELECT last_mac_event_at, last_chrome_event_at FROM tracker_status WHERE device_id = ?
      `).get(statusDeviceId) || {};
    }
  } catch {
    status = {};
  }
  const analytics = buildAnalytics({
    appSessions,
    tabSessions,
    idlePeriods,
    fromMs: dayStart,
    toMs: dayEnd,
    nowMs: clipEndMs,
    macActivityCeilingMs: activityCeilingMs(status.last_mac_event_at, clipEndMs),
    chromeActivityCeilingMs: activityCeilingMs(status.last_chrome_event_at, clipEndMs),
  });

  // Clip idle contribution to the IST day (never sum raw multi-week duration_seconds).
  const idle = unionIntervalSeconds(idleWindowsFromRows(idlePeriods, clipEndMs, {
    fromMs: dayStart,
    toMs: dayEnd,
  }));

  const gapsRow = await db.prepare(`
    SELECT COALESCE(SUM(duration_seconds), 0) AS seconds FROM tracking_gaps
    WHERE started_at >= ? AND started_at < ?
  `).get(dayStartIso, dayEndIso);
  const gaps = Number(gapsRow?.seconds) || 0;

  const opsRow = await db.prepare(`
    SELECT COUNT(*) AS c FROM events
    WHERE timestamp >= ? AND timestamp < ?
      AND (
        type LIKE 'operation%'
        OR type IN ('click','search','formSubmit','navigation','download','upload')
      )
  `).get(dayStartIso, dayEndIso);
  const ops = Number(opsRow?.c) || 0;

  const errorsRow = await db.prepare(`
    SELECT COUNT(*) AS c FROM events
    WHERE timestamp >= ? AND timestamp < ?
      AND (type = 'error' OR outcome = 'failure')
  `).get(dayStartIso, dayEndIso);
  const errors = Number(errorsRow?.c) || 0;

  const appBreakdown = {};
  for (const item of analytics.applications.items) {
    appBreakdown[item.key] = { name: item.name, seconds: item.seconds };
  }
  const domainBreakdown = {};
  for (const item of analytics.websites.items) {
    domainBreakdown[item.key] = item.seconds;
  }
  const active = analytics.summary.totalTrackedAppSeconds;

  const summaryDeviceId = statusDeviceId;
  if (!summaryDeviceId) return;

  await db.prepare(`
    INSERT INTO daily_summaries (
      device_id, day, active_seconds, idle_seconds, app_breakdown_json, domain_breakdown_json,
      operation_count, error_count, gap_seconds, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(device_id, day) DO UPDATE SET
      active_seconds = EXCLUDED.active_seconds,
      idle_seconds = EXCLUDED.idle_seconds,
      app_breakdown_json = EXCLUDED.app_breakdown_json,
      domain_breakdown_json = EXCLUDED.domain_breakdown_json,
      operation_count = EXCLUDED.operation_count,
      error_count = EXCLUDED.error_count,
      gap_seconds = EXCLUDED.gap_seconds,
      updated_at = EXCLUDED.updated_at
  `).run(
    summaryDeviceId,
    day,
    active,
    idle,
    JSON.stringify(appBreakdown),
    JSON.stringify(domainBreakdown),
    ops,
    errors,
    gaps,
    nowIso()
  );
}

function secondsBetween(a, b) {
  const ms = new Date(b).getTime() - new Date(a).getTime();
  return Math.max(0, ms / 1000);
}

function domainFromUrl(url) {
  if (!url) return null;
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

export async function queryEvents(db, { from, to, type, bundle, q, limit = 200 } = {}) {
  const clauses = [];
  const params = {};
  if (from) { clauses.push('timestamp >= @from'); params.from = from; }
  if (to) { clauses.push('timestamp <= @to'); params.to = to; }
  if (type) { clauses.push('type = @type'); params.type = type; }
  if (bundle) { clauses.push('bundle_identifier = @bundle'); params.bundle = bundle; }
  if (q) {
    clauses.push('(app_name LIKE @q OR metadata_json LIKE @q OR type LIKE @q)');
    params.q = `%${q}%`;
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  params.limit = Math.min(Number(limit) || 200, 2000);
  return await db.prepare(`SELECT * FROM events ${where} ORDER BY timestamp DESC LIMIT @limit`).all(params);
}

export async function getStatus(db, { deviceId = null } = {}) {
  const statusDeviceId = resolveDeviceId(deviceId);
  if (!statusDeviceId) return null;
  return await db.prepare('SELECT * FROM tracker_status WHERE device_id = ?').get(statusDeviceId);
}

export async function exportEventsCsv(db, { from, to } = {}) {
  const rows = await queryEvents(db, { from, to, limit: 10000 });
  const header = ['id', 'timestamp', 'type', 'outcome', 'app_name', 'bundle_identifier', 'session_id', 'duration_seconds', 'source'];
  const lines = [header.join(',')];
  for (const r of rows) {
    lines.push([
      csv(r.id), csv(r.timestamp), csv(r.type), csv(r.outcome),
      csv(r.app_name), csv(r.bundle_identifier), csv(r.session_id),
      r.duration_seconds ?? '', csv(r.source),
    ].join(','));
  }
  return lines.join('\n');
}

function csv(value) {
  if (value == null) return '';
  const s = String(value);
  if (/[",\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}
