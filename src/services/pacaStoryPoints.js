/**
 * Step A — Story-point extraction and validation for weekly Paca reporting.
 *
 * Never invents story points. Never treats importance / priority / unrelated
 * custom fields as story points. Manual values come from local overrides.
 */

/** Genuine top-level keys accepted as Paca story points (whitelist). */
const PACA_STORY_POINT_KEYS = Object.freeze([
  'story_points',
  'storyPoints',
  'story_point',
  'storyPoint',
]);

/** custom_fields name/key patterns that mean story points. */
const CUSTOM_FIELD_NAME_RE = /^story[_\s-]*points?$/i;

/** Keys that must never be treated as story points. */
const NEVER_STORY_POINT_KEYS = Object.freeze([
  'importance',
  'priority',
  'priority_id',
  'urgency',
  'weight',
  'score',
  'complexity',
  'estimate',
  'estimated_hours',
  'time_estimate',
  'customer',
  'dev_completion_date',
]);

/**
 * Validate a story-point candidate.
 * Accepts only finite numbers strictly greater than 0.
 * @returns {{ ok: boolean, value: number|null, reason: string|null }}
 */
export function validateStoryPoints(raw) {
  if (raw == null || raw === '') {
    return { ok: false, value: null, reason: 'missing' };
  }
  if (typeof raw === 'boolean') {
    return { ok: false, value: null, reason: 'invalid_type' };
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return { ok: false, value: null, reason: 'missing' };
    if (!/^[+]?\d+(\.\d+)?$/.test(trimmed)) {
      return { ok: false, value: null, reason: 'invalid_format' };
    }
    const n = Number(trimmed);
    if (!Number.isFinite(n) || n <= 0) {
      return { ok: false, value: null, reason: 'not_positive' };
    }
    return { ok: true, value: n, reason: null };
  }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) {
      return { ok: false, value: null, reason: 'not_positive' };
    }
    return { ok: true, value: raw, reason: null };
  }
  return { ok: false, value: null, reason: 'invalid_type' };
}

function readCustomFieldValue(entry) {
  if (entry == null || typeof entry !== 'object') return undefined;
  if ('number_value' in entry && entry.number_value != null) return entry.number_value;
  if ('value' in entry) return entry.value;
  if ('field_value' in entry) return entry.field_value;
  return undefined;
}

function customFieldName(entry) {
  if (entry == null || typeof entry !== 'object') return '';
  return String(entry.name || entry.label || entry.key || entry.field_name || entry.field_key || '');
}

/**
 * Extract a genuine story-point value from a raw Paca task payload.
 * @returns {{ value: number|null, field: string|null, found: boolean, invalid: boolean }}
 */
export function extractStoryPointsFromPacaTask(task = {}) {
  if (!task || typeof task !== 'object') {
    return { value: null, field: null, found: false, invalid: false };
  }

  for (const key of PACA_STORY_POINT_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(task, key)) continue;
    const checked = validateStoryPoints(task[key]);
    return {
      value: checked.ok ? checked.value : null,
      field: key,
      found: true,
      invalid: !checked.ok,
    };
  }

  const cf = task.custom_fields;
  if (cf && typeof cf === 'object' && !Array.isArray(cf)) {
    for (const [key, raw] of Object.entries(cf)) {
      if (NEVER_STORY_POINT_KEYS.includes(key)) continue;
      if (!CUSTOM_FIELD_NAME_RE.test(key)) continue;
      const checked = validateStoryPoints(raw);
      return {
        value: checked.ok ? checked.value : null,
        field: `custom_fields.${key}`,
        found: true,
        invalid: !checked.ok,
      };
    }
  }

  if (Array.isArray(cf)) {
    for (const entry of cf) {
      const name = customFieldName(entry);
      if (!name || !CUSTOM_FIELD_NAME_RE.test(name)) continue;
      const checked = validateStoryPoints(readCustomFieldValue(entry));
      return {
        value: checked.ok ? checked.value : null,
        field: `custom_fields[${name}]`,
        found: true,
        invalid: !checked.ok,
      };
    }
  }

  return { value: null, field: null, found: false, invalid: false };
}

/**
 * Resolve effective story points: valid Paca wins, else valid manual, else needs attention.
 * Never invents a value when both are missing/invalid.
 */
export function resolveStoryPoints({
  pacaExtract = { value: null, field: null, found: false, invalid: false },
  manualValue = null,
} = {}) {
  const manualChecked = validateStoryPoints(manualValue);
  const manualOk = manualChecked.ok ? manualChecked.value : null;

  if (pacaExtract.found && pacaExtract.value != null) {
    return {
      storyPoints: pacaExtract.value,
      storyPointsSource: 'paca',
      pacaStoryPoints: pacaExtract.value,
      manualStoryPoints: manualOk,
      pacaStoryPointsField: pacaExtract.field,
      needsAttention: false,
      allocatable: true,
      attentionReason: null,
      attentionLabel: null,
    };
  }

  if (manualOk != null) {
    return {
      storyPoints: manualOk,
      storyPointsSource: 'manual',
      pacaStoryPoints: null,
      manualStoryPoints: manualOk,
      pacaStoryPointsField: pacaExtract.field || null,
      needsAttention: false,
      allocatable: true,
      attentionReason: null,
      attentionLabel: null,
    };
  }

  let attentionReason = 'story_points_missing';
  if (pacaExtract.found && pacaExtract.invalid) attentionReason = 'paca_story_points_invalid';
  else if (manualValue != null && manualValue !== '' && !manualChecked.ok) {
    attentionReason = 'manual_story_points_invalid';
  }

  return {
    storyPoints: null,
    storyPointsSource: null,
    pacaStoryPoints: null,
    manualStoryPoints: null,
    pacaStoryPointsField: pacaExtract.field || null,
    needsAttention: true,
    allocatable: false,
    attentionReason,
    attentionLabel: 'Needs attention',
  };
}

/**
 * Attach story-point fields to a normalized Paca card.
 * Stable id remains card.pacaTaskId (original Paca task UUID).
 */
export function attachStoryPointsToCard(card, { rawTask = null, manualStoryPoints = null } = {}) {
  const extracted = extractStoryPointsFromPacaTask(rawTask || {});
  const resolved = resolveStoryPoints({
    pacaExtract: extracted,
    manualValue: manualStoryPoints,
  });
  return {
    ...card,
    ...resolved,
  };
}

/** Cards that may receive allocated time (valid positive story points only). */
export function isAllocatableCard(card) {
  return !!(card && card.allocatable === true && validateStoryPoints(card.storyPoints).ok);
}
