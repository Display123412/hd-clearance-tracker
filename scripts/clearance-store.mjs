// Shared data/clearance.json helpers -- the merge/staleness/diff logic
// used to live only in scan-clearance.mjs, but the watchlist cross-store
// check (scripts/watchlist-check.mjs) needs to write into the exact same
// file the same way, so both funnel through here instead of keeping two
// copies of merge logic in sync by hand.
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const DATA_DIR = path.join(import.meta.dirname, '..', 'data');
export const CLEARANCE_FILE = path.join(DATA_DIR, 'clearance.json');
// The customer-facing file -- a trimmed copy of CLEARANCE_FILE with every
// internal/operational field stripped (raw actor passthrough, source
// trust tags not meant for display, staleness bookkeeping). Written
// automatically alongside CLEARANCE_FILE every time mergeClearance() runs,
// so it can never drift out of sync with it. The dashboard (assets/app.js)
// fetches THIS file, never CLEARANCE_FILE directly -- see _config.yml,
// which excludes CLEARANCE_FILE itself from GitHub Pages.
export const PUBLIC_FILE = path.join(DATA_DIR, 'public.json');

// Fields a customer-facing card/detail panel ever needs. Deliberately
// excludes: type/query/queryType (raw Apify actor artifacts), foundVia
// (internal discovery-source attribution), missedScans (staleness
// bookkeeping). `source` is kept -- isLowTrust()/isConfirmedAvailable() in
// assets/app.js need it client-side to gate availability (there is no
// backend to pre-filter rows before they reach the browser) -- but the UI
// itself never renders it as text (no more "Backup data" badge).
const PUBLIC_ROW_FIELDS = [
  'itemId', 'title', 'brand', 'model', 'storeSku', 'upc', 'department',
  'price', 'regularPrice', 'discountPercent', 'clearancePrice', 'isClearance', 'hiddenPrice',
  'storeQuantity', 'inStockAtStore', 'qtyCheckedAt',
  'storeId', 'storeName', 'storeCity', 'storeState', 'storeZip', 'storeDistanceMiles',
  'image', 'url', 'checkedAt', 'firstSeenClearance',
  'markdownFlag', 'dollarSaved', 'priceDropped', 'previousClearancePrice', 'isNewThisWeek',
  'isBigTicket', 'caseCoverageSqFt', 'pricePerSqFt', 'pricePerCase',
  'aisle', 'bay', 'source',
];

function toPublicRow(row) {
  const out = {};
  for (const field of PUBLIC_ROW_FIELDS) {
    if (row[field] !== undefined) out[field] = row[field];
  }
  return out;
}

async function writePublicData(items, lastUpdated) {
  // A confirmed qty-0 row stays in clearance.json itself (internal
  // tracking, staleness pruning, history) but never reaches the public
  // file -- per the owner's 2026-12-14 request for the 24-state full scan
  // ("exclude qty 0 from public.json"), the only filter the public file
  // applies now, alongside keeping hidden-price rows regardless of
  // discount (see scan-clearance.mjs).
  const publicItems = items.filter((row) => row.storeQuantity !== 0);
  await writeFile(
    PUBLIC_FILE,
    JSON.stringify({ lastUpdated, itemCount: publicItems.length, items: publicItems.map(toPublicRow) }, null, 2)
  );
}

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

// Computed ourselves rather than trusting the actor's own discountPercent
// or isClearance fields -- see scan-clearance.mjs for why.
export function computeDiscountPercent(row) {
  const regular = row.regularPrice;
  const current = row.clearancePrice ?? row.price;
  if (regular == null || current == null || regular <= 0) return null;
  return ((regular - current) / regular) * 100;
}

// Markdown-cycle flags Home Depot's clearance pricing follows: a price
// ending in .03 is the last markdown before it drops to a penny, .06 is
// the first markdown, and $0.01 is the penny stage itself.
export function markdownFlag(price) {
  if (price == null) return null;
  if (price <= 0.01) return 'PENNY';
  const cents = Math.round(price * 100) % 100;
  if (cents === 3) return 'FINAL MARKDOWN, may go to penny';
  if (cents === 6) return 'first markdown';
  return null;
}

// Merges `newRows` into data/clearance.json.
//
// `coverageUpdates`: per-store coverage entries to upsert (see
// scan-clearance.mjs) -- pass [] if this call doesn't track coverage.
//
// `prune`: { coveredStoreIds: Set<string>, staleMissThreshold: number } to
// drop/age out previously-tracked rows at stores this run actually
// covered but didn't re-find -- or null to skip staleness entirely. Only
// a run that exhaustively covers a store's full clearance listing (the
// local search-mode scan) can safely judge "missing = gone"; a partial
// stock_check sweep (the watchlist cross-store check) never prunes --
// it only adds or refreshes rows it positively reconfirms.
//
// `meta`: extra fields merged into the written payload's top level (e.g.
// { testMode, statesScanned }) -- optional, dashboard doesn't read them.
//
// foundVia precedence: a row's existing (previous) foundVia wins if one
// is already on file -- it records how a SKU was FIRST discovered, and a
// later pass (e.g. the local scan finally surfacing an item the facet
// had been missing) shouldn't overwrite that history.
//
// Sources considered lower-trust than the primary s_actors actor -- a row
// tagged with one of these is a stand-in, not a confirmation.
const LOW_TRUST_SOURCES = new Set(['fallback', 'monthly-full-pull']);

// `protectConfirmedRows`: true for callers backed by a non-primary actor
// (fallback-scan-store.mjs, monthly-full-pull.mjs). When the existing row
// for a key is already s_actors-confirmed (its source is not in
// LOW_TRUST_SOURCES), that row wins outright -- the new (lower-trust) row
// is dropped rather than overwriting it, even if they disagree. A
// low-trust row may still overwrite a missing key (gap-filling) or
// another low-trust row (refreshing its own kind of data).
export async function mergeClearance({ newRows, coverageUpdates = [], prune = null, meta = {}, protectConfirmedRows = false }) {
  const existing = await loadJson(CLEARANCE_FILE, { items: [], storeCoverage: [] });
  const byKey = new Map(existing.items.map((row) => [rowKey(row), row]));
  const coverageByStoreId = new Map((existing.storeCoverage || []).map((c) => [String(c.storeId), c]));
  for (const c of coverageUpdates) coverageByStoreId.set(String(c.storeId), c);
  const storeCoverage = [...coverageByStoreId.values()];

  let priceDroppedCount = 0;
  let newThisWeekCount = 0;
  let skippedConfirmed = 0;
  let qtyRegressionsGuarded = 0;
  const touchedKeys = new Set();
  for (const row of newRows) {
    const key = rowKey(row);
    const previous = byKey.get(key);
    if (protectConfirmedRows && previous && !LOW_TRUST_SOURCES.has(previous.source)) {
      skippedConfirmed += 1;
      continue;
    }
    touchedKeys.add(key);
    const prevPrice = previous ? previous.clearancePrice ?? previous.price : null;
    const curPrice = row.clearancePrice ?? row.price;
    row.priceDropped = prevPrice != null && curPrice != null && curPrice < prevPrice;
    row.previousClearancePrice = prevPrice;
    row.isNewThisWeek = !previous;
    row.missedScans = 0;
    row.foundVia = previous?.foundVia || row.foundVia || 'local scan';
    // A sitewide/search-mode pass often can't resolve a per-store quantity
    // (storeQuantity comes back null) even for an item a prior stock_check
    // call pinned down precisely (a real number, including 0). Overwriting
    // that known number with null every time a broader scan re-touches the
    // row threw away real information and could flip a confirmed-OOS item
    // back to "unconfirmed" for no reason -- confirmed directly 2026-12-14
    // on itemId 301278214 at Southport (#2012), whose stock_check-verified
    // storeQuantity: 0 reverted to null after the next sitewide scan. Carry
    // the prior quantity trio forward in that case, and track its OWN
    // qtyCheckedAt separately from the row's general checkedAt -- so the
    // 72h availability gate (assets/app.js) reflects when the quantity
    // itself was last actually confirmed, not just when the row was last
    // touched for price/title/etc. Same principle as the image-backfill
    // rule: a field that wasn't really re-checked must not look freshly
    // verified.
    if (row.storeQuantity == null && previous && previous.storeQuantity != null) {
      row.storeQuantity = previous.storeQuantity;
      row.inStockAtStore = previous.inStockAtStore;
      row.limitedStockAtStore = previous.limitedStockAtStore;
      row.qtyCheckedAt = previous.qtyCheckedAt || previous.checkedAt || null;
      qtyRegressionsGuarded += 1;
    } else if (row.storeQuantity != null) {
      // A real number came back this time -- genuinely confirmed now.
      row.qtyCheckedAt = row.checkedAt || new Date().toISOString();
    } else {
      // Still null and nothing to carry forward (never confirmed, or the
      // prior row was also null) -- qty was NOT actually checked just
      // because this row was touched, so qtyCheckedAt must not advance.
      row.qtyCheckedAt = previous?.qtyCheckedAt ?? null;
    }
    // First time this exact itemId+storeId was ever seen on clearance, for
    // "days on clearance" -- carried forward once set. A row that already
    // existed before this field was introduced has no real history to
    // recover, so it's backfilled from its own prior checkedAt rather than
    // "today" (which would wrongly show 0 days for long-tracked items).
    row.firstSeenClearance = previous?.firstSeenClearance || previous?.checkedAt || row.checkedAt || new Date().toISOString();
    if (row.priceDropped) priceDroppedCount += 1;
    if (row.isNewThisWeek) newThisWeekCount += 1;
    byKey.set(key, row);
  }

  let staleDropped = 0;
  let staleWarned = 0;
  if (prune) {
    for (const [key, row] of byKey) {
      if (!touchedKeys.has(key) && prune.coveredStoreIds.has(String(row.storeId))) {
        const misses = (row.missedScans || 0) + 1;
        if (misses >= prune.staleMissThreshold) {
          byKey.delete(key);
          staleDropped += 1;
        } else {
          row.missedScans = misses;
          staleWarned += 1;
        }
      }
    }
  }

  const items = [...byKey.values()];
  const lastUpdated = new Date().toISOString();
  await writeFile(
    CLEARANCE_FILE,
    JSON.stringify(
      {
        lastUpdated,
        itemCount: items.length,
        storeCoverage,
        ...meta,
        items,
      },
      null,
      2
    )
  );
  await writePublicData(items, lastUpdated);

  return {
    items,
    storeCoverage,
    priceDroppedCount,
    newThisWeekCount,
    staleDropped,
    staleWarned,
    touchedKeys,
    skippedConfirmed,
    qtyRegressionsGuarded,
  };
}
