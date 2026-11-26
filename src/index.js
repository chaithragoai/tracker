import { createServer } from './http.js';
import { trackerMode } from './config.js';
import { loadPacaEnvFile, getPacaConfig } from './services/pacaClient.js';
import {
  startPacaStatusPolling,
  stopPacaStatusPolling,
  getStatusPollIntervalMs,
} from './services/pacaStatusSync.js';
import { initPostgres, closePostgres } from './db/pg/index.js';
import { maybeAlignStickyFromEvidence } from './services/cardEvidenceAttribution.js';

// Load server/.env before handling requests (API key stays in process env only).
loadPacaEnvFile();
const pacaCfg = getPacaConfig();
console.log(
  `[tracker] paca=${pacaCfg.configured ? `configured (${pacaCfg.baseUrl})` : 'not_configured'}`
);

const port = Number(process.env.PORT || 8787);
const host = String(process.env.HOST || '127.0.0.1').trim() || '127.0.0.1';

// Phase 3: PostgreSQL is required — no SQLite fallback for live app data.
const db = await initPostgres();
console.log(`[tracker] mode=${trackerMode()} db=postgresql`);

const app = createServer(db, { port, host });
await app.start();

const poll = startPacaStatusPolling(db);
if (poll.started) {
  console.log(`[tracker] paca status poll every ${getStatusPollIntervalMs()}ms (read-only)`);
} else {
  console.log(`[tracker] paca status poll not started (${poll.reason})`);
}

// Mode C: periodic evidence sticky alignment (dwell/cooldown inside helper)
const evidenceAlignTimer = setInterval(() => {
  maybeAlignStickyFromEvidence(db).catch((err) => {
    console.warn('[tracker] evidence sticky align poll failed:', err?.message || err);
  });
}, 30_000);
if (typeof evidenceAlignTimer.unref === 'function') evidenceAlignTimer.unref();

async function shutdown() {
  clearInterval(evidenceAlignTimer);
  stopPacaStatusPolling();
  await app.stop();
  await closePostgres();
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
