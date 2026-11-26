/**
 * Step B — Pure story-point time allocator for weekly Paca reporting.
 *
 * Inputs are assumed to be measured active time that is already:
 *   - idle-excluded
 *   - exclusive (no double-counted overlaps)
 * This module does not read the database, call Paca, or invent time.
 *
 * Cards without valid story points are Needs attention and excluded from the
 * allocation denominator. Ambiguous/unassigned time stays in a review bucket.
 */

import { validateStoryPoints } from './pacaStoryPoints.js';

/** Report categories (Testing/QA stored as `testing`). */
export const ALLOCATOR_CATEGORY_KEYS = Object.freeze([
  'planning',
  'development',
  'debugging',
  'testing',
  'documentation',
  'research',
  'miscellaneous',
]);

export const ALLOCATOR_CATEGORY_LABELS = Object.freeze({
  planning: 'Planning',
  development: 'Development',
  debugging: 'Debugging',
  testing: 'QA/Testing',
  documentation: 'Documentation',
  research: 'Research',
  miscellaneous: 'Miscellaneous',
});

function asNonNegFinite(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v < 0) return 0;
  return v;
}

/**
 * Largest-remainder allocation of an integer total across weights.
 * Preserves Σ result === total when total and weights are valid.
 * @param {number} total - non-negative integer units
 * @param {number[]} weights - positive weights (same length as result)
 * @returns {number[]}
 */
export function allocateByWeights(total, weights) {
  const T = Math.round(asNonNegFinite(total));
  const n = weights.length;
  if (n === 0) return [];
  if (T <= 0) return weights.map(() => 0);

  const safe = weights.map((w) => {
    const x = Number(w);
    return Number.isFinite(x) && x > 0 ? x : 0;
  });
  const sumW = safe.reduce((a, b) => a + b, 0);
  if (sumW <= 0) return safe.map(() => 0);

  const exact = safe.map((w) => (T * w) / sumW);
  const floors = exact.map((x) => Math.floor(x));
  let used = floors.reduce((a, b) => a + b, 0);
  let remain = T - used;

  const order = exact
    .map((x, i) => ({ i, frac: x - floors[i] }))
    .sort((a, b) => b.frac - a.frac || a.i - b.i);

  const out = floors.slice();
  for (let k = 0; k < order.length && remain > 0; k += 1) {
    out[order[k].i] += 1;
    remain -= 1;
  }
  return out;
}

/**
 * Allocate a category total across cards by story-point weights (integer units).
 */
export function allocateCategoryByStoryPoints(categoryTotal, cards) {
  const total = Math.round(asNonNegFinite(categoryTotal));
  const weights = cards.map((c) => c.storyPoints);
  const parts = allocateByWeights(total, weights);
  return cards.map((c, i) => ({
    pacaTaskId: c.pacaTaskId,
    cardKey: c.cardKey || null,
    seconds: parts[i] || 0,
  }));
}

function emptyCategories() {
  return Object.fromEntries(ALLOCATOR_CATEGORY_KEYS.map((k) => [k, 0]));
}

function sumCategories(cat) {
  return ALLOCATOR_CATEGORY_KEYS.reduce((s, k) => s + asNonNegFinite(cat[k]), 0);
}

/**
 * Decide whether a card may enter the SP allocation pool.
 * Requires: (inProgress || reliableAttribution) AND valid story points.
 */
export function classifyCardForAllocation(card = {}) {
  const id = card.pacaTaskId || card.id || null;
  const inProgress = !!(card.inProgress || card.wasInProgress);
  const reliable = !!(card.reliableAttribution || card.hasReliableAttribution);
  const eligibleContext = inProgress || reliable;
  const sp = validateStoryPoints(card.storyPoints ?? card.manualStoryPoints);

  if (!id) {
    return {
      pacaTaskId: null,
      cardKey: card.cardKey || null,
      eligibleContext: false,
      storyPoints: null,
      allocatable: false,
      needsAttention: true,
      attentionReason: 'missing_paca_task_id',
      attentionLabel: 'Needs attention',
    };
  }

  if (!eligibleContext) {
    return {
      pacaTaskId: id,
      cardKey: card.cardKey || null,
      title: card.title || null,
      eligibleContext: false,
      storyPoints: sp.ok ? sp.value : null,
      allocatable: false,
      needsAttention: false,
      attentionReason: 'not_in_progress_or_attributed',
      attentionLabel: null,
    };
  }

  if (!sp.ok) {
    return {
      pacaTaskId: id,
      cardKey: card.cardKey || null,
      title: card.title || null,
      eligibleContext: true,
      storyPoints: null,
      allocatable: false,
      needsAttention: true,
      attentionReason: sp.reason === 'missing' ? 'story_points_missing' : 'story_points_invalid',
      attentionLabel: 'Needs attention',
    };
  }

  return {
    pacaTaskId: id,
    cardKey: card.cardKey || null,
    title: card.title || null,
    eligibleContext: true,
    storyPoints: sp.value,
    allocatable: true,
    needsAttention: false,
    attentionReason: null,
    attentionLabel: null,
  };
}

/**
 * Pure story-point allocator.
 *
 * @param {object} input
 * @param {Array<object>} input.cards - cards with pacaTaskId, storyPoints, inProgress|reliableAttribution
 * @param {object} [input.categorySeconds] - planning…research (+ optional miscellaneous)
 * @param {number} [input.uncertainSeconds] - classified uncertain; mapped to misc only if allowed
 * @param {boolean} [input.mapUncertainToMiscellaneous=false] - set true only when evidence supports Misc
 * @param {number} [input.ambiguousSeconds=0] - multi-card / low-confidence → review
 * @param {number} [input.unassignedSeconds=0] - no task context → review
 * @param {number} [input.eligibleTotalSeconds] - optional check; defaults to sum of allocable categories
 * @returns {object} allocation result (seconds; display hours later)
 */
export function allocateTimeByStoryPoints(input = {}) {
  const cardsIn = Array.isArray(input.cards) ? input.cards : [];
  const classified = cardsIn.map((c) => classifyCardForAllocation(c));
  const allocatableCards = classified.filter((c) => c.allocatable);
  const needsAttentionCards = classified.filter((c) => c.needsAttention);
  const excludedContextCards = classified.filter(
    (c) => !c.allocatable && !c.needsAttention && c.attentionReason === 'not_in_progress_or_attributed',
  );

  const catIn = input.categorySeconds && typeof input.categorySeconds === 'object'
    ? input.categorySeconds
    : {};
  const categories = emptyCategories();
  for (const key of ALLOCATOR_CATEGORY_KEYS) {
    if (key === 'miscellaneous') continue;
    categories[key] = Math.round(asNonNegFinite(catIn[key]));
  }
  categories.miscellaneous = Math.round(asNonNegFinite(catIn.miscellaneous));

  const uncertain = Math.round(asNonNegFinite(input.uncertainSeconds));
  const mapUncertain = input.mapUncertainToMiscellaneous === true;
  const reviewParts = [];

  let ambiguous = Math.round(asNonNegFinite(input.ambiguousSeconds));
  let unassigned = Math.round(asNonNegFinite(input.unassignedSeconds));

  if (ambiguous > 0) {
    reviewParts.push({ reason: 'ambiguous', seconds: ambiguous });
  }
  if (unassigned > 0) {
    reviewParts.push({ reason: 'unassigned', seconds: unassigned });
  }

  if (uncertain > 0) {
    if (mapUncertain) {
      categories.miscellaneous += uncertain;
    } else {
      reviewParts.push({ reason: 'uncertain_needs_review', seconds: uncertain });
    }
  }

  const categoryPoolTotal = sumCategories(categories);
  const declaredEligible = input.eligibleTotalSeconds != null
    ? Math.round(asNonNegFinite(input.eligibleTotalSeconds))
    : null;

  // If caller declared an eligible total larger than category sum, leftover is review
  // (never invent category splits). If smaller, trust category sum as allocatable pool.
  if (declaredEligible != null && declaredEligible > categoryPoolTotal) {
    const leftover = declaredEligible - categoryPoolTotal;
    reviewParts.push({ reason: 'eligible_without_category', seconds: leftover });
  }

  const sumSp = allocatableCards.reduce((s, c) => s + c.storyPoints, 0);
  const unit = input.unit === 'minutes' ? 'minutes' : 'seconds';
  const amountKey = unit === 'minutes' ? 'minutes' : 'seconds';

  /** @type {Record<string, object>} */
  const byCard = {};
  for (const c of allocatableCards) {
    byCard[c.pacaTaskId] = {
      pacaTaskId: c.pacaTaskId,
      cardKey: c.cardKey,
      title: c.title || null,
      storyPoints: c.storyPoints,
      totalSeconds: 0,
      totalMinutes: 0,
      categories: emptyCategories(),
    };
  }

  const categoryAllocations = {};
  let allocatedTotal = 0;

  if (allocatableCards.length === 0 || sumSp <= 0) {
    // Cannot allocate — move all eligible category time to review (do not assign to cards)
    if (categoryPoolTotal > 0) {
      reviewParts.push({
        reason: 'no_allocatable_cards',
        seconds: categoryPoolTotal,
      });
    }
    for (const key of ALLOCATOR_CATEGORY_KEYS) {
      categoryAllocations[key] = {
        label: ALLOCATOR_CATEGORY_LABELS[key],
        totalSeconds: categories[key],
        byCard: [],
      };
    }
    allocatedTotal = 0;
  } else {
    for (const key of ALLOCATOR_CATEGORY_KEYS) {
      const total = categories[key];
      const parts = allocateCategoryByStoryPoints(total, allocatableCards);
      categoryAllocations[key] = {
        label: ALLOCATOR_CATEGORY_LABELS[key],
        totalSeconds: total,
        byCard: parts.map((p) => ({
          ...p,
          minutes: unit === 'minutes' ? p.seconds : undefined,
        })),
      };
      for (const part of parts) {
        byCard[part.pacaTaskId].categories[key] = part.seconds;
        byCard[part.pacaTaskId].totalSeconds += part.seconds;
        if (unit === 'minutes') {
          byCard[part.pacaTaskId].totalMinutes += part.seconds;
        }
      }
    }
    allocatedTotal = Object.values(byCard).reduce((s, c) => s + c.totalSeconds, 0);
  }

  const cardRows = Object.values(byCard);
  const finalReviewSeconds = reviewParts.reduce((s, p) => s + p.seconds, 0);
  const categorySum = allocatableCards.length
    ? Object.values(categoryAllocations).reduce((s, row) => s + row.totalSeconds, 0)
    : 0;

  return {
    unit,
    amountKey,
    estimate: true,
    addsWorkingTime: false,
    storyPointSum: sumSp,
    allocatableCardCount: allocatableCards.length,
    eligibleTotalSeconds: categoryPoolTotal,
    allocatedTotalSeconds: allocatedTotal,
    review: {
      totalSeconds: finalReviewSeconds,
      parts: reviewParts,
      note: 'Ambiguous, unassigned, and non-allocatable time is kept for review and never silently assigned to a card.',
    },
    categories: categoryAllocations,
    cards: cardRows,
    needsAttention: needsAttentionCards,
    excludedContext: excludedContextCards,
    reconciliation: {
      categorySumSeconds: categorySum,
      allocatedTotalSeconds: allocatedTotal,
      matches: allocatedTotal === categorySum,
      reviewSeconds: finalReviewSeconds,
    },
    notes: [
      'Inputs must be idle-excluded exclusive measured active time (caller responsibility).',
      'Cards need In Progress or reliable attribution plus valid story points to receive allocation.',
      'Uncertain maps to Miscellaneous only when mapUncertainToMiscellaneous is true.',
    ],
  };
}

/** Convenience: convert integer seconds → decimal hours (display helper; not used for allocation). */
export function secondsToDecimalHours(seconds, digits = 2) {
  const s = asNonNegFinite(seconds);
  const factor = 10 ** digits;
  return Math.round((s / 3600) * factor) / factor;
}
