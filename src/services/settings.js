/**
 * Local privacy / tracking settings (JSON file under Application Support).
 * AI conversation capture consents are off by default and independent of summary consent.
 *
 * Path resolution: TRACKER_SETTINGS_PATH → supportDir()/settings.json
 * (Docker uses TRACKER_SUPPORT_DIR=/data so consents live with other runtime state).
 */
import fs from 'node:fs';
import path from 'node:path';
import { supportDir } from '../config.js';

export function defaultSettingsPath() {
  return path.join(supportDir(), 'settings.json');
}

export function settingsPath() {
  return process.env.TRACKER_SETTINGS_PATH || defaultSettingsPath();
}

export function defaultSettings() {
  return {
    pauseTracking: false,
    excludedBundleIdentifiers: [],
    excludedDomains: [],
    aiSummariesEnabled: false,
    aiConsent: false,
    // Phase A — AI activity capture (off by default; separate from summary consent)
    cursorCaptureConsent: false,
    chatgptLiveCaptureConsent: false,
    chatgptExportImportConsent: false,
    prPilotCaptureConsent: false,
    pauseAiCapture: false,
  };
}

export function loadSettings() {
  try {
    return { ...defaultSettings(), ...JSON.parse(fs.readFileSync(settingsPath(), 'utf8')) };
  } catch {
    return defaultSettings();
  }
}

function asBool(v) {
  return v === true || v === 1 || v === '1' || v === 'true';
}

/** Merge patch; coerce AI capture flags; summaries stay off without summary consent. */
export function saveSettings(patch = {}) {
  const prev = loadSettings();
  const next = { ...prev, ...patch, updatedAt: new Date().toISOString() };

  if ('aiConsent' in patch) next.aiConsent = asBool(patch.aiConsent);
  if ('aiSummariesEnabled' in patch) next.aiSummariesEnabled = asBool(patch.aiSummariesEnabled);
  if ('pauseTracking' in patch) next.pauseTracking = asBool(patch.pauseTracking);
  if ('cursorCaptureConsent' in patch) next.cursorCaptureConsent = asBool(patch.cursorCaptureConsent);
  if ('chatgptLiveCaptureConsent' in patch) {
    next.chatgptLiveCaptureConsent = asBool(patch.chatgptLiveCaptureConsent);
  }
  if ('chatgptExportImportConsent' in patch) {
    next.chatgptExportImportConsent = asBool(patch.chatgptExportImportConsent);
  }
  if ('prPilotCaptureConsent' in patch) {
    next.prPilotCaptureConsent = asBool(patch.prPilotCaptureConsent);
  }
  if ('pauseAiCapture' in patch) next.pauseAiCapture = asBool(patch.pauseAiCapture);

  if (!next.aiConsent) next.aiSummariesEnabled = false;

  const file = settingsPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(next, null, 2));

  const exclusions = {
    bundleIdentifiers: next.excludedBundleIdentifiers || [],
    appNames: [],
  };
  fs.writeFileSync(
    path.join(path.dirname(file), 'exclusions.json'),
    JSON.stringify(exclusions, null, 2)
  );
  return next;
}
