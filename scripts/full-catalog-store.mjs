// data/full-clearance.json: the FULL In-Store Clearance listing at a fixed
// set of stores (no discount-percent filter -- every item currently on
// clearance there, confirmed qty or not), separate from data/clearance.json
// (which only keeps 60%+-off "worth driving for" deals). Rows are keyed by
// itemId+storeId, same convention as clearance-store.mjs.
//
// This file also carries the two scoring signals (Penny Score, Ghost
// Score) computed here at merge time, since both need the PREVIOUS row to
// compute a delta (days on clearance, markdown stages seen, a
// quantity-unchanged streak) -- recomputing them client-side on every page
// load would mean shipping full per-item history to the browser just to
// get a single number.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

const DATA_DIR = path.join(import.meta.dirname, '..', 'data');
export const FULL_CLEARANCE_FILE = path.join(DATA_DIR, 'full-clearance.json');

// A row counts "new" for this many days after its firstSeenClearance.
export const NEW_WITHIN_DAYS = 3;
// Ghost Score fires once quantity has read the SAME value across this many
// consecutive full pulls (twice a week -- 6 pulls is ~3 weeks).
export const GHOST_STREAK_PULLS = 6;
// Penny Score: days-on-clearance caps out its share of the score at this
// many days -- past this, more time waiting doesn't make a penny-trip more
// likely, it just saturates.
const PENNY_DAYS_CAP = 60;

export async function loadJson(file, fallback) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return fallback;
  }
}

export function rowKey(row) {
  return `${row.itemId}_${row.storeId}`;
}

export function markdownFlag(price) {
  if (price == null) return null;
  if (price <= 0.01) return 'PENNY';
  const cents = Math.round(price * 100) % 100;
  if (cents === 3) return 'FINAL MARKDOWN, may go to penny';
  if (cents === 6) return 'first markdown';
  return null;
}

export function computeDiscountPercent(row) {
  const regular = row.regularPrice;
  const current = row.clearancePrice ?? row.price;
  if (regular == null || current == null || regular <= 0) return null;
  return ((regular - current) / regular) * 100;
}

function daysBetween(fromIso, toIso) {
  const from = new Date(fromIso).getTime();
  const to = new Date(toIso).getTime();
  if (!Number.isFinite(from) || !Number.isFinite(to)) return 0;
  return Math.max(0, (to - from) / (24 * 60 * 60 * 1000));
}

// Penny Score (0-100): higher when an item has sat on clearance a long
// time, has already been marked down through 2+ stages (first markdown,
// final markdown, or penny itself), and is currently at the lowest price
// this item+store has ever shown -- the three signals Home Depot's own
// markdown cycle actually depends on. Weighted 40/30/30; each component
// saturates rather than growing unbounded, so one extreme signal can't
// single-handedly peg the score at 100.
function computePennyScore({ daysOnClearance, markdownStagesSeen, isAtLowestPrice, alreadyPenny }) {
  if (alreadyPenny) return 100;
  const daysScore = Math.min(daysOnClearance / PENNY_DAYS_CAP, 1) * 40;
  const stageCount = markdownStagesSeen.length;
  const markdownScore = stageCount >= 2 ? 30 : stageCount === 1 ? 15 : 0;
  const tierScore = isAtLowestPrice ? 30 : 15;
  return Math.round(daysScore + markdownScore + tierScore);
}

// Merges `newRows` (this pull's full result set for the stores it covered)
// into data/full-clearance.json. Unlike clearance-store.mjs's
// mergeClearance, there is no separate discount-threshold filter here --
// every row the facet returned for a covered store is kept (or dropped via
// `prune` if a previously-known row at a covered store wasn't returned
// this time, meaning it's no longer on clearance there).
export async function mergeFullCatalog({ newRows, coveredStoreIds, nowIso = new Date().toISOString() }) {
  const existing = await loadJson(FULL_CLEARANCE_FILE, { items: [] });
  const byKey = new Map(existing.items.map((row) => [rowKey(row), row]));

  let newCount = 0;
  let ghostCount = 0;
  let pennyReadyCount = 0;
  const touchedKeys = new Set();

  for (const row of newRows) {
    const key = rowKey(row);
    const previous = byKey.get(key);
    touchedKeys.add(key);

    const firstSeenClearance = previous?.firstSeenClearance || nowIso;
    const isNew = daysBetween(firstSeenClearance, nowIso) <= NEW_WITHIN_DAYS;

    const flag = markdownFlag(row.clearancePrice ?? row.price);
    const markdownStagesSeen = [...new Set([...(previous?.markdownStagesSeen || []), ...(flag ? [flag] : [])])];

    const curPrice = row.clearancePrice ?? row.price ?? null;
    const lowestPriceSeen =
      curPrice != null ? Math.min(previous?.lowestPriceSeen ?? curPrice, curPrice) : previous?.lowestPriceSeen ?? null;
    const isAtLowestPrice = curPrice != null && lowestPriceSeen != null && curPrice <= lowestPriceSeen;

    const prevQty = previous?.storeQuantity;
    const curQty = row.storeQuantity;
    const qtyUnchangedStreak =
      curQty != null && prevQty != null && curQty === prevQty ? (previous?.qtyUnchangedStreak || 1) + 1 : 1;
    const isGhost = qtyUnchangedStreak >= GHOST_STREAK_PULLS;
    if (isGhost) ghostCount += 1;

    const pennyScore = computePennyScore({
      daysOnClearance: daysBetween(firstSeenClearance, nowIso),
      markdownStagesSeen,
      isAtLowestPrice,
      alreadyPenny: flag === 'PENNY',
    });
    if (pennyScore >= 70) pennyReadyCount += 1;
    if (isNew && !previous) newCount += 1;

    const merged = {
      ...row,
      discountPercent: Math.round(computeDiscountPercent(row) ?? row.discountPercent ?? 0),
      markdownFlag: flag,
      firstSeenClearance,
      isNew,
      markdownStagesSeen,
      lowestPriceSeen,
      qtyUnchangedStreak,
      isGhost,
      pennyScore,
      checkedAt: nowIso,
      // A manual "Flag as ghost" override lives client-side (localStorage)
      // on the dashboard, not here -- this field only ever reflects the
      // computed signal.
    };
    byKey.set(key, merged);
  }

  let prunedCount = 0;
  if (coveredStoreIds) {
    for (const [key, row] of byKey) {
      if (!touchedKeys.has(key) && coveredStoreIds.has(String(row.storeId))) {
        byKey.delete(key);
        prunedCount += 1;
      }
    }
  }

  const items = [...byKey.values()];
  await mkdir(DATA_DIR, { recursive: true });
  await writeFile(
    FULL_CLEARANCE_FILE,
    JSON.stringify({ lastUpdated: nowIso, itemCount: items.length, items }, null, 2)
  );

  return { items, newCount, ghostCount, pennyReadyCount, prunedCount };
}
