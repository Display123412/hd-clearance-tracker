#!/usr/bin/env node
// STAGED, NOT YET RUN (as of 2026-12-08) -- see docs/scale-plan.md Step 1.
//
// Method A: broad category search, no clearance facet. Searches every
// Flooring subcategory directly (not the sitewide In-Store-Clearance
// facet this project's regular scan relies on), trusting the actor's own
// onlyClearance flag this one time specifically to test whether it
// disagrees with our own discount-based filter, at Greenfield only.
//
// Gate before running: data/scan-status.json must show
// { "daily-scan": { "blocked": false } } from tomorrow's scheduled run.
// Running this while Home Depot is actively soft-blocking just spends
// money re-confirming the same block.
//
// Flooring subcategory URLs below were hand-verified live via the browser
// (same method used to confirm Riding Lawn Mowers vs. Lawn Mowers earlier
// this session, not assumed or auto-crawled -- a plain Node fetch() against
// homedepot.com risks the same anti-bot wall the Apify actor itself hit
// this week) on 2026-12-08, from https://www.homedepot.com/b/Flooring/N-5yc1vZaq7r.
// "Flooring Supplies" is the one most likely to matter: it's a *separate*
// top-level Flooring subcategory (not shown in the main swatch panel, only
// lower on the page) that nests Grout -- exactly the department the
// Polyblend grout SKU from this session's Scavenger benchmark (storeSku
// 1005399877) lives under, and it is NOT one of the two Flooring-related
// entries (Flooring, Tile) scan-clearance.mjs's CLEARANCE_CATEGORIES
// fallback list already covers.
import { runActor } from './apify-client.mjs';
import { backfillDepartments } from './classify-department.mjs';
import { unitPricingFor } from './unit-pricing.mjs';
import { loadWatchlist, saveWatchlist, recordSeen, pruneStale } from './watchlist.mjs';
import { loadJson, rowKey, computeDiscountPercent, markdownFlag, mergeClearance, CLEARANCE_FILE } from './clearance-store.mjs';
import { formatUsd } from './pricing.mjs';
import { pullLatestData } from './git-sync.mjs';

const GREENFIELD_STORE_ID = '2026';
const MIN_DISCOUNT_PERCENT = Number(process.env.MIN_DISCOUNT_PERCENT || 30);
const MAX_PRODUCTS_PER_SEARCH = 744; // actor's hard per-call cap

// Hand-verified 2026-12-08 (see header comment) -- NOT the
// "/In-Store-Clearance/Special-Values/..." facet URL the regular scan
// uses, deliberately: this is the whole subcategory, letting the actor's
// own onlyClearance flag (passed below) do the narrowing instead of us
// pre-filtering by facet URL.
const FLOORING_SUBCATEGORIES = [
  { name: 'Vinyl Flooring', url: 'https://www.homedepot.com/b/Flooring-Vinyl-Flooring/N-5yc1vZapwr' },
  { name: 'Tile', url: 'https://www.homedepot.com/b/Flooring-Tile/N-5yc1vZar0y' },
  { name: 'Laminate Flooring', url: 'https://www.homedepot.com/b/Flooring-Laminate-Flooring/N-5yc1vZare1' },
  { name: 'Hardwood Flooring', url: 'https://www.homedepot.com/b/Flooring-Hardwood-Flooring/N-5yc1vZaq8x' },
  { name: 'Hybrid Resilient Flooring', url: 'https://www.homedepot.com/b/Flooring-Hybrid-Resilient-Flooring/N-5yc1vZ2fkpdm6' },
  { name: 'Carpet', url: 'https://www.homedepot.com/b/Flooring-Carpet/N-5yc1vZarl0' },
  { name: 'Gym Flooring', url: 'https://www.homedepot.com/b/Flooring-Gym-Flooring/N-5yc1vZb97i' },
  { name: 'Garage Flooring', url: 'https://www.homedepot.com/b/Flooring-Garage-Flooring/N-5yc1vZb97t' },
  { name: 'Flooring Supplies', url: 'https://www.homedepot.com/b/Flooring-Flooring-Supplies/N-5yc1vZcdu0' },
];

async function main() {
  console.log(`Method A: ${FLOORING_SUBCATEGORIES.length} Flooring subcategor(ies), Greenfield only, onlyClearance:true, minDiscountPercent:${MIN_DISCOUNT_PERCENT}`);

  const before = await loadJson(CLEARANCE_FILE, { items: [] });
  const beforeKeys = new Set(before.items.map(rowKey));

  const allRows = [];
  let actualCostUsd = 0;
  let actualCostKnown = true;
  const startedAt = Date.now();

  for (const cat of FLOORING_SUBCATEGORIES) {
    console.log(`  -- ${cat.name} --`);
    const result = await runActor(
      {
        mode: 'search',
        categoryUrls: [cat.url],
        storeIds: [GREENFIELD_STORE_ID],
        maxProductsPerSearch: MAX_PRODUCTS_PER_SEARCH,
        onlyClearance: true,
        minDiscountPercent: MIN_DISCOUNT_PERCENT,
        onlyChanges: false,
        maxConcurrency: 5,
        timeoutSecs: 900,
      },
      { retries: 2 }
    );
    const rows = Array.isArray(result.items) ? result.items : [];
    if (typeof result.usageTotalUsd === 'number') actualCostUsd += result.usageTotalUsd;
    else actualCostKnown = false;
    console.log(`    ${rows.length} row(s)${typeof result.usageTotalUsd === 'number' ? `, ${formatUsd(result.usageTotalUsd)}` : ''}`);
    if (rows.length >= MAX_PRODUCTS_PER_SEARCH) {
      console.warn(`    ** hit the ${MAX_PRODUCTS_PER_SEARCH} cap -- ${cat.name} needs splitting further, result below is a floor, not the true count. **`);
    }
    allRows.push(...rows.map((row) => ({ ...row, department: row.department || 'Flooring' })));
  }

  const wallSeconds = Math.round((Date.now() - startedAt) / 1000);
  const dedupedRows = [...new Map(allRows.map((row) => [rowKey(row), row])).values()];
  const bucketedRows = backfillDepartments(dedupedRows);

  const qualifying = bucketedRows
    .map((row) => ({ row, discount: computeDiscountPercent(row) }))
    .filter(({ discount }) => discount != null && discount >= MIN_DISCOUNT_PERCENT);

  const enriched = qualifying.map(({ row }) => {
    const clearancePrice = row.clearancePrice ?? row.price;
    const dollarSaved =
      row.regularPrice != null && clearancePrice != null
        ? Math.round((row.regularPrice - clearancePrice) * 100) / 100
        : null;
    return {
      ...row,
      discountPercent: Math.round(computeDiscountPercent(row) ?? 0),
      markdownFlag: markdownFlag(clearancePrice),
      foundVia: 'local scan',
      dollarSaved,
      ...(unitPricingFor(row) || {}),
    };
  });

  const newKeys = enriched.filter((row) => !beforeKeys.has(rowKey(row)));

  pullLatestData();

  const watchlist = await loadWatchlist();
  const nowIso = new Date().toISOString();
  for (const row of bucketedRows) {
    recordSeen(watchlist, row.itemId, 'local scan', nowIso, { storeId: row.storeId, discountPercent: computeDiscountPercent(row), isBigTicket: false });
  }
  pruneStale(watchlist, nowIso);
  await saveWatchlist(watchlist);

  // Never prunes: a single-store, single-department test run must not mark
  // anything elsewhere stale.
  const { items } = await mergeClearance({ newRows: enriched, prune: null, meta: { methodTest: 'A' } });

  console.log(`\nMETHOD A SUMMARY: ${dedupedRows.length} raw row(s) across ${FLOORING_SUBCATEGORIES.length} subcategor(ies), ${enriched.length} qualifying at ${MIN_DISCOUNT_PERCENT}%+ off.`);
  console.log(`METHOD A SUMMARY: ${newKeys.length} genuinely new (not already in clearance.json before this run).`);
  console.log(`METHOD A SUMMARY: wall time ${wallSeconds}s.`);
  console.log(
    actualCostKnown
      ? `METHOD A SUMMARY: actual Apify cost ${formatUsd(actualCostUsd)}.`
      : `METHOD A SUMMARY: cost unknown (at least one run didn't report usageTotalUsd).`
  );
  console.log(`METHOD A SUMMARY: clearance.json now has ${items.length} active item(s).`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
