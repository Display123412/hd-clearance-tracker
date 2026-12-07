#!/usr/bin/env node
// Manual/ad hoc watchlist add -- used for Slickdeals finds (source 'deal
// post') and any other one-off itemId you want the twice-weekly
// watchlist-check.mjs to start pricing at the 8 local stores. Slickdeals
// has no public API and its pages are hostile to unattended scraping, so
// this isn't wired into a scheduled workflow -- it's meant to be run by
// hand after a quick look at Slickdeals (or any other source).
//
// Usage: ITEM_IDS=323015158,336708817 SOURCE="deal post" node scripts/add-to-watchlist.mjs
import { loadWatchlist, saveWatchlist, recordSeen, pruneStale } from './watchlist.mjs';

const itemIds = (process.env.ITEM_IDS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const source = process.env.SOURCE || 'deal post';

async function main() {
  if (!itemIds.length) {
    throw new Error('No item IDs given (set ITEM_IDS, comma-separated Home Depot item IDs).');
  }
  const watchlist = await loadWatchlist();
  const before = watchlist.size;
  const nowIso = new Date().toISOString();
  for (const id of itemIds) recordSeen(watchlist, id, source, nowIso);
  const staleDropped = pruneStale(watchlist, nowIso);
  await saveWatchlist(watchlist);
  console.log(
    `Added/refreshed ${itemIds.length} itemId(s) (source: "${source}"). ` +
      `Watchlist: ${before} -> ${watchlist.size} (${staleDropped} dropped for 30+ days unseen).`
  );
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
