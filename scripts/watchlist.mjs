// data/watchlist.json: every itemId ever seen on clearance ANYWHERE (not
// just our 8 local stores) -- fed by the local scan, the multi-state
// discovery scan, the watchlist cross-store check, and (optionally) deal
// posts. This is deliberately separate from data/clearance.json: the
// watchlist tracks *candidate SKUs worth checking at our local stores*,
// not confirmed local prices -- an itemId can sit on the watchlist for
// weeks via Ohio/Illinois/Kentucky/Michigan sightings before (or without
// ever) showing up as a real local hit.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

const DATA_DIR = path.join(import.meta.dirname, '..', 'data');
export const WATCHLIST_FILE = path.join(DATA_DIR, 'watchlist.json');

export const STALE_DAYS = 30;

// Returns a Map<itemId, { firstSeen, lastSeen, sources: string[],
// storeIdsSeen: string[], bestDiscountPercent: number|null }>.
export async function loadWatchlist() {
  try {
    const payload = JSON.parse(await readFile(WATCHLIST_FILE, 'utf8'));
    return new Map(
      (payload.items || []).map((it) => [
        String(it.itemId),
        { storeIdsSeen: [], bestDiscountPercent: null, ...it },
      ])
    );
  } catch {
    return new Map();
  }
}

// Upserts one sighting. `source` is one of 'local scan' |
// 'discovery-midwest' | 'discovery-national' | 'cross-store' | 'deal
// post'. Safe to call repeatedly for the same itemId -- firstSeen is set
// once, lastSeen always advances, sources/storeIdsSeen accumulate (never
// shrink), bestDiscountPercent only ever increases.
//
// `storeId`/`discountPercent` are optional, passed whenever the sighting
// has them (a search-mode or stock_check row does; a manual deal-post add
// usually doesn't). They feed the "seen at 3+ stores AND 60%+ off
// somewhere" eligibility bar national-sample-only SKUs have to clear
// before the watchlist cross-store check will spend money confirming them
// locally -- see watchlist-check.mjs.
export function recordSeen(watchlist, itemId, source, nowIso, { storeId, discountPercent } = {}) {
  const id = String(itemId);
  if (!id || id === 'undefined' || id === 'null') return;
  let existing = watchlist.get(id);
  if (!existing) {
    existing = { itemId: id, firstSeen: nowIso, lastSeen: nowIso, sources: [], storeIdsSeen: [], bestDiscountPercent: null };
    watchlist.set(id, existing);
  }
  existing.lastSeen = nowIso;
  if (!existing.sources.includes(source)) existing.sources.push(source);
  if (storeId != null) {
    const sid = String(storeId);
    if (!existing.storeIdsSeen.includes(sid)) existing.storeIdsSeen.push(sid);
  }
  if (discountPercent != null) {
    const rounded = Math.round(discountPercent);
    if (existing.bestDiscountPercent == null || rounded > existing.bestDiscountPercent) {
      existing.bestDiscountPercent = rounded;
    }
  }
}

// Drops entries not seen anywhere in `staleDays`. Returns the number
// dropped.
export function pruneStale(watchlist, nowIso, staleDays = STALE_DAYS) {
  const now = new Date(nowIso).getTime();
  const cutoffMs = staleDays * 24 * 60 * 60 * 1000;
  let dropped = 0;
  for (const [id, entry] of watchlist) {
    const lastSeenMs = new Date(entry.lastSeen).getTime();
    if (Number.isFinite(lastSeenMs) && now - lastSeenMs > cutoffMs) {
      watchlist.delete(id);
      dropped += 1;
    }
  }
  return dropped;
}

// Sources that make an itemId worth checking at our local stores
// unconditionally -- it was found by a scan that already covers our
// region (Indiana directly, or Ohio/Illinois/Kentucky/Michigan
// exhaustively), was already confirmed locally before, or was a specific
// human tip (Slickdeals). A 'discovery-national' sighting alone is just
// one sampled store out of ~150 nationwide -- not reliable enough by
// itself to spend stock_check money on every local store for.
// 'discovery' (no suffix) is a legacy alias: the Kentucky test run used
// this label before the midwest/national split existed.
const ALWAYS_ELIGIBLE_SOURCES = ['local scan', 'discovery-midwest', 'discovery', 'cross-store', 'deal post'];
const NATIONAL_MIN_STORES_SEEN = 3;
const NATIONAL_MIN_DISCOUNT_PERCENT = 60;

// Whether an itemId is worth spending a watchlist-check stock_check call
// on: always-eligible-sourced, OR seen at 3+ distinct stores nationally
// AND 60%+ off at at least one of them.
export function isEligibleForLocalCheck(entry) {
  if (entry.sources.some((s) => ALWAYS_ELIGIBLE_SOURCES.includes(s))) return true;
  return (
    (entry.storeIdsSeen?.length || 0) >= NATIONAL_MIN_STORES_SEEN &&
    (entry.bestDiscountPercent ?? -Infinity) >= NATIONAL_MIN_DISCOUNT_PERCENT
  );
}

// Lower = checked first when a run's cost cap can't cover every eligible
// SKU. Local/Midwest-exhaustive sources are the core coverage this
// project exists for and should never be the ones silently dropped for
// budget reasons; national-sample-only candidates (already gated by
// isEligibleForLocalCheck) are the "nice to have" tier.
export function priorityRank(entry) {
  if (entry.sources.includes('local scan')) return 0;
  if (entry.sources.includes('discovery-midwest') || entry.sources.includes('discovery')) return 1;
  if (entry.sources.includes('cross-store') || entry.sources.includes('deal post')) return 2;
  return 3; // discovery-national only
}

export function isNationalOnly(entry) {
  return (
    entry.sources.includes('discovery-national') &&
    !entry.sources.includes('discovery-midwest') &&
    !entry.sources.includes('local scan')
  );
}

export async function saveWatchlist(watchlist) {
  await mkdir(DATA_DIR, { recursive: true });
  const items = [...watchlist.values()].sort((a, b) => a.itemId.localeCompare(b.itemId));
  await writeFile(
    WATCHLIST_FILE,
    JSON.stringify(
      {
        lastUpdated: new Date().toISOString(),
        skuCount: items.length,
        items,
      },
      null,
      2
    )
  );
}
