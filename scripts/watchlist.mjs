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

// Returns a Map<itemId, { firstSeen, lastSeen, sources: string[] }>.
export async function loadWatchlist() {
  try {
    const payload = JSON.parse(await readFile(WATCHLIST_FILE, 'utf8'));
    return new Map((payload.items || []).map((it) => [String(it.itemId), it]));
  } catch {
    return new Map();
  }
}

// Upserts one sighting. `source` is one of 'local scan' | 'discovery' |
// 'cross-store' | 'deal post'. Safe to call repeatedly for the same
// itemId -- firstSeen is set once, lastSeen always advances, sources
// accumulate (never shrink).
export function recordSeen(watchlist, itemId, source, nowIso) {
  const id = String(itemId);
  if (!id || id === 'undefined' || id === 'null') return;
  const existing = watchlist.get(id);
  if (!existing) {
    watchlist.set(id, { itemId: id, firstSeen: nowIso, lastSeen: nowIso, sources: [source] });
    return;
  }
  existing.lastSeen = nowIso;
  if (!existing.sources.includes(source)) existing.sources.push(source);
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
