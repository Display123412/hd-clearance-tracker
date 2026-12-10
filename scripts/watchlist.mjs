// data/watchlist.json: every itemId ever seen on clearance ANYWHERE (not
// just our 8 local stores) -- fed by the local scan, the Ohio/Illinois/
// Kentucky/Michigan discovery scan, the watchlist cross-store check, and
// (optionally) deal posts. This is deliberately separate from
// data/clearance.json: the watchlist tracks *candidate SKUs worth
// checking at our local stores*, not confirmed local prices -- an itemId
// can sit on the watchlist for weeks via Ohio/Illinois/Kentucky/Michigan
// sightings before (or without ever) showing up as a real local hit.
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
        { storeIdsSeen: [], bestDiscountPercent: null, isBigTicket: false, ...it },
      ])
    );
  } catch {
    return new Map();
  }
}

// Upserts one sighting. `source` is one of 'local scan' | 'big ticket
// scan' | 'discovery-midwest' | 'cross-store' | 'deal post' | 'fallback
// scan'. Safe to call
// repeatedly for the same itemId -- firstSeen is set once, lastSeen always
// advances, sources/storeIdsSeen accumulate (never shrink),
// bestDiscountPercent only ever increases.
//
// `storeId`/`discountPercent` are optional, passed whenever the sighting
// has them (a search-mode or stock_check row does; a manual deal-post add
// usually doesn't) -- kept mainly as useful metadata (how many stores,
// how good a price) even though nothing gates eligibility on them now.
//
// `isBigTicket` is sticky once true: an itemId first seen via the Big
// Ticket scan stays flagged even if a later sighting omits it, so the
// watchlist cross-store check (watchlist-check.mjs) keeps applying the
// lower 30% bar to it instead of falling back to 60%.
export function recordSeen(watchlist, itemId, source, nowIso, { storeId, discountPercent, isBigTicket } = {}) {
  const id = String(itemId);
  if (!id || id === 'undefined' || id === 'null') return;
  let existing = watchlist.get(id);
  if (!existing) {
    existing = { itemId: id, firstSeen: nowIso, lastSeen: nowIso, sources: [], storeIdsSeen: [], bestDiscountPercent: null, isBigTicket: false };
    watchlist.set(id, existing);
  }
  existing.lastSeen = nowIso;
  if (!existing.sources.includes(source)) existing.sources.push(source);
  if (isBigTicket) existing.isBigTicket = true;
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

// National-sample discovery was dropped (Dec 2026: the real per-store
// Apify cost made a weekly ~150-store sweep incompatible with the $29/mo
// budget) -- every remaining source (local scan, Midwest-exhaustive
// discovery, cross-store, deal post) already covers our own region
// directly, so there's no more "sampled elsewhere, needs corroboration"
// tier to gate on. Every watchlist entry is a candidate for the local
// check; watchlist-check.mjs's COST_CAP_USD is what keeps one run's spend
// bounded, not an eligibility filter.
//
// Lower = checked first when a run's cost cap can't cover everything.
// 'discovery' (no suffix) is a legacy alias: the Kentucky test run used
// this label before 'discovery-midwest' existed.
export function priorityRank(entry) {
  if (entry.sources.includes('local scan') || entry.sources.includes('big ticket scan')) return 0;
  if (entry.sources.includes('discovery-midwest') || entry.sources.includes('discovery')) return 1;
  return 2; // cross-store / deal post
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
