const statusEl = document.getElementById('status');
const toggleBtn = document.getElementById('toggle');
const connEl = document.getElementById('connection');
// One-shot: if background is older than this popup build, reload unpacked extension.
const POPUP_BUILD = '2026-11-30-phase3-step3a-idfix';
chrome.storage.local.get(['__damExtBuild']).then(async (stored) => {
  if (stored.__damExtBuild !== POPUP_BUILD) {
    await chrome.storage.local.set({ __damExtBuild: POPUP_BUILD });
    try {
      chrome.runtime.reload();
    } catch {
      /* ignore */
    }
  }
});

const deviceEl = document.getElementById('device');
const pacaEl = document.getElementById('paca');

async function refresh() {
  const res = await chrome.runtime.sendMessage({ type: 'getStatus' });
  if (statusEl) {
    statusEl.textContent = res.trackingEnabled ? 'Tracking: ON' : 'Tracking: PAUSED';
  }
  if (toggleBtn) {
    toggleBtn.textContent = res.trackingEnabled ? 'Pause tracking' : 'Resume tracking';
  }
  if (deviceEl) {
    deviceEl.textContent = res.enrolled
      ? `Device: enrolled (${String(res.deviceId || '').slice(0, 8)}…)`
      : 'Device: not enrolled';
    deviceEl.className = res.enrolled ? 'status ok' : 'status bad';
  }
  if (pacaEl) {
    const ps = res.pacaSession;
    if (!ps) {
      pacaEl.textContent = 'Paca session: not synced yet';
      pacaEl.className = 'status';
    } else if (ps.needsLogin) {
      pacaEl.textContent = 'Paca: login required in Chrome';
      pacaEl.className = 'status bad';
    } else if (ps.ok) {
      pacaEl.textContent = `Paca: synced${ps.taskCount != null ? ` · ${ps.taskCount} card(s)` : ''}`;
      pacaEl.className = 'status ok';
    } else {
      pacaEl.textContent = `Paca: ${ps.message || 'sync failed'}`;
      pacaEl.className = 'status bad';
    }
  }
  if (!connEl) return;
  if (!res.serverOk) {
    connEl.textContent = 'Server: offline (start local server on :8787)';
    connEl.className = 'status bad';
  } else if (res.health?.extension_connected) {
    connEl.textContent = 'Server: connected · events arriving';
    connEl.className = 'status ok';
  } else {
    connEl.textContent = 'Server: reachable · waiting for heartbeat';
    connEl.className = 'status';
  }
}

toggleBtn?.addEventListener('click', async () => {
  const res = await chrome.runtime.sendMessage({ type: 'getStatus' });
  await chrome.runtime.sendMessage({ type: 'setTracking', enabled: !res.trackingEnabled });
  await refresh();
});

document.getElementById('syncCreds')?.addEventListener('click', async () => {
  if (deviceEl) {
    deviceEl.textContent = 'Device: refreshing credentials…';
    deviceEl.className = 'status';
  }
  const result = await chrome.runtime.sendMessage({ type: 'syncCreds' });
  if (deviceEl && result && result.ok === false) {
    deviceEl.textContent = `Device: refresh failed${result.reason ? ` (${result.reason})` : ''}`;
    deviceEl.className = 'status bad';
  }
  await refresh();
});

document.getElementById('syncPaca')?.addEventListener('click', async () => {
  if (pacaEl) {
    pacaEl.textContent = 'Paca: syncing…';
    pacaEl.className = 'status';
  }
  await chrome.runtime.sendMessage({ type: 'syncPacaSession' });
  await refresh();
});

document.getElementById('openPaca')?.addEventListener('click', () => {
  chrome.tabs.create({ url: 'https://paca.goai.solutions/' });
});

document.getElementById('openDash')?.addEventListener('click', () => {
  chrome.tabs.create({ url: 'http://127.0.0.1:8787/' });
});

refresh();
