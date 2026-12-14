#!/usr/bin/env node
// Full In-Store Clearance pull: unlike scan-clearance.mjs (60%+ off
// "worth driving for" deals only), this pulls EVERY item currently on the
// In-Store Clearance facet (N-5yc1vZ7Zbwo6v) at a fixed store set, no
// discount floor -- the whole local clearance catalog, for the
// Penny/Ghost-score catalog browser (catalog.html), not the main deals
// dashboard. Writes data/full-clearance.json (current state) plus a dated
// snapshot in data/full-history/ for price/stock history charts.
//
// Runs twice a week (Mon/Thu), not nightly -- a full, unfiltered per-store
// pull is far more expensive than the deal-filtered scan (every item
// counts, not just 60%+ ones), so it has its own schedule and its own
// cost cap, entirely separate from scan.yml's existing jobs (never
// touches those).
//
// Paginates per store: a single sitewide call almost always covers a
// store's whole clearance listing, but if it ever comes back AT Home
// Depot's own 744-per-search ceiling, this falls back to per-department
// category URLs for that store only, so a deep store doesn't silently
// lose items past 744.
//
// Investigated 2026-12-12 after a count mismatch against an outside
// source (~1,440 items claimed across these 8 stores vs. 692 from this
// pull). Tried splitting every store by department UNCONDITIONALLY (not
// just as a 744-cap fallback) to test whether the sitewide call's "top
// sellers first" relevance ranking (per the actor's own listing page)
// was burying items a narrower per-department query would surface. On a
// real 2-store test (Greenfield, Castleton) it recovered exactly ZERO
// new items -- every department-call row was already in the sitewide
// result (confirmed: dedupedAway == the department rows' own total, both
// stores). Checked Home Depot's own live site directly at both stores as
// a second, independent check: Greenfield showed 73 results, Castleton
// 96 -- both close to this pull's own 66/86, nowhere near the ~144/~248
// the outside source claimed for the same two stores. That outside
// source is very likely counting something else entirely (a different
// definition of "clearance," a wider radius, or no dedup across
// categories) rather than this pull actually missing rows, so the
// unconditional split was reverted back to being a 744-cap fallback only
// -- it was costing roughly 2x per pull for zero measured benefit.
//
// 2026-12-14: per a second, explicit owner request naming a specific
// 16-department list (see FULL_PULL_SPLIT_DEPARTMENTS in categories.mjs),
// this now ALSO always runs that exact split on every store, every pull
// -- unlike the 744-cap fallback above, this one is unconditional by
// design so its new-row yield gets measured and logged every run, not
// just when a cap is hit. Counted as "new" per department per store: a
// row whose itemId wasn't already present from the sitewide call or an
// earlier department in the same store's split.
import { writeFile, readFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { runActor } from './apify-client.mjs';
import { SITEWIDE_CLEARANCE_URL, CLEARANCE_CATEGORIES, FULL_PULL_SPLIT_DEPARTMENTS, getBigTicketCategories } from './categories.mjs';
import { backfillDepartments } from './classify-department.mjs';
import { loadExcludeMatcher } from './exclude-filter.mjs';
import { estimateCost, formatUsd } from './pricing.mjs';
import { appendCost } from './cost-log.mjs';
import { mergeFullCatalog } from './full-catalog-store.mjs';
import { setScanStatus } from './scan-status.mjs';
import { pullLatestData } from './git-sync.mjs';

const DATA_DIR = path.join(import.meta.dirname, '..', 'data');
const STORES_FILE = path.join(DATA_DIR, 'stores.json');
const HISTORY_DIR = path.join(DATA_DIR, 'full-history');
const ROLLUP_DIR = path.join(HISTORY_DIR, 'rollup');

// The same 8 "local" stores scan.yml's daily-scan/sunday-big-ticket jobs
// use (see .github/workflows/scan.yml) -- kept as the default so the
// scheduled Mon/Thu run needs no input, but overridable (space or
// comma-separated) for a manual dispatch against a different store set
// (e.g. from the Reports page's "nearest 8 to this zip" picker).
const DEFAULT_STORE_IDS = ['2026', '2011', '2018', '2012', '2037', '2017', '2019', '2014'];
const STORE_IDS = (process.env.STORE_IDS || '')
  .split(/[,\s]+/)
  .map((s) => s.trim())
  .filter(Boolean);

// 744 is a HARD ceiling enforced by the actor's own input validation, not
// just a documented-but-adjustable figure -- confirmed directly 2026-12-12:
// sending 1000 got "Field input.maxProductsPerSearch must be <= 744" (400
// Bad Request) from Apify before the run even started, failing the whole
// store. So this can't be raised; 744 is both the request ceiling and
// (per the actor's own docs) Home Depot's real per-search limit.
const MAX_PRODUCTS_PER_SEARCH = Number(process.env.MAX_PRODUCTS_PER_SEARCH || 744);
const HOMEDEPOT_DOCUMENTED_CAP = 744;

// Each store in the always-on split costs ~17 sequential actor calls (1
// sitewide + 16 departments), and each call's own cold-start/poll
// overhead -- not just scrape time -- measured at ~50-90s apiece in a
// real run (2026-12-14), so ~15-17 minutes PER STORE. Fine for the 8-store
// Mon/Thu run (~2.3hr, well under GitHub Actions' 360-min hard per-job
// ceiling once full-pull.yml's timeout-minutes was raised to match) but
// the 24-store Sunday ALL_IN sweep would need ~6-7hr -- past that hard
// ceiling, and since mergeFullCatalog/the data write only happens ONCE
// after the whole store loop finishes, a timeout kill there would lose
// EVERY store's results (and their already-spent Apify cost) for nothing.
// So the split only runs when the store count is small enough to finish
// safely; ALL_IN-sized runs keep the original sitewide-call-only (plus
// 744-cap fallback) behavior.
const MAX_STORES_FOR_SPLIT = 10;
const ACTOR_TIMEOUT_SECS = Number(process.env.ACTOR_TIMEOUT_SECS || 900);
const COST_CAP_USD = Number(process.env.COST_CAP_USD || 2.0);
const HISTORY_KEEP_DAYS = 365;

// Every department facet call this pull makes, beyond the sitewide one --
// CLEARANCE_CATEGORIES (general-purpose departments) plus whatever Big
// Ticket categories are active (getBigTicketCategories() turns more on
// automatically past BIG_TICKET_EXPANSION_DATE, see categories.mjs) --
// reusing scan-clearance.mjs's already hand-verified facet URLs rather
// than guessing new ones (a guessed /b/ URL 403s unreliably even for a
// correct department code, per categories.mjs's own header comment).
// Deduped by URL since Flooring/Tile and similar pairs can overlap.
const DEPARTMENT_CATEGORIES = [...CLEARANCE_CATEGORIES, ...getBigTicketCategories()].filter(
  (cat, i, arr) => arr.findIndex((c) => c.url === cat.url) === i
);

async function loadJson(file, fallback) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return fallback;
  }
}

async function runOneCall(url, storeId) {
  const result = await runActor(
    {
      mode: 'search',
      categoryUrls: [url],
      storeIds: [storeId],
      maxProductsPerSearch: MAX_PRODUCTS_PER_SEARCH,
      onlyClearance: false,
      onlyChanges: false,
      maxConcurrency: 1,
      timeoutSecs: ACTOR_TIMEOUT_SECS,
    },
    { retries: 2 }
  );
  const rows = Array.isArray(result.items) ? result.items : [];
  return { rows, usageTotalUsd: result.usageTotalUsd ?? null };
}

async function main() {
  const storesPayload = await loadJson(STORES_FILE, null);
  if (!storesPayload?.stores?.length) {
    throw new Error('data/stores.json is missing or empty -- run build-stores.mjs first.');
  }
  // STORE_IDS=ALL_IN (used by the Sunday wide pull) means every IN store in
  // data/stores.json, not a hardcoded id list -- so it stays correct if
  // stores.json's IN store set ever changes, with no workflow-file edit.
  let stores;
  if (STORE_IDS.length === 1 && STORE_IDS[0].toUpperCase() === 'ALL_IN') {
    stores = storesPayload.stores.filter((s) => s.state === 'IN');
  } else {
    const targetIds = STORE_IDS.length ? STORE_IDS : DEFAULT_STORE_IDS;
    stores = targetIds
      .map((id) => storesPayload.stores.find((s) => String(s.storeId) === String(id)))
      .filter(Boolean);
  }
  if (!stores.length) {
    throw new Error(`None of the requested store IDs (${STORE_IDS.join(', ') || 'default'}) were found in data/stores.json.`);
  }

  console.log(`Full catalog pull: ${stores.length} store(s): ${stores.map((s) => `${s.storeName} (${s.storeId})`).join(', ')}`);
  console.log(`Cost cap: ${formatUsd(COST_CAP_USD)}`);

  const isExcludedRow = await loadExcludeMatcher();
  const allRows = [];
  const coveredStoreIds = new Set();
  let runs = 0;
  let productRows = 0;
  let actualCostUsd = 0;
  let actualCostKnown = true;
  let homeDepotBlocked = false;
  let homeDepotBlockMessage = null;
  const perStoreCounts = [];
  // department -> total genuinely-new rows found across all stores, for
  // the final per-department summary the owner asked for.
  const splitNewByDept = new Map(FULL_PULL_SPLIT_DEPARTMENTS.map((d) => [d.department, 0]));

  outer: for (const store of stores) {
    if (actualCostUsd >= COST_CAP_USD) {
      console.warn(`\n** Cost cap ${formatUsd(COST_CAP_USD)} reached -- stopping before ${store.storeName}. **`);
      break;
    }
    console.log(`\n== ${store.storeName} (${store.storeId}) ==`);
    let primary;
    try {
      primary = await runOneCall(SITEWIDE_CLEARANCE_URL, store.storeId);
    } catch (err) {
      if (err.isHomeDepotBlock) {
        homeDepotBlocked = true;
        homeDepotBlockMessage = err.message;
        console.error(`  BLOCKED: ${err.message.slice(0, 300)} -- stopping this run now.`);
        break outer;
      }
      console.error(`  FAILED: ${err.message.slice(0, 300)} -- skipping this store`);
      continue;
    }
    runs += 1;
    productRows += primary.rows.length;
    if (primary.usageTotalUsd != null) actualCostUsd += primary.usageTotalUsd;
    else actualCostKnown = false;
    coveredStoreIds.add(String(store.storeId));
    let storeRows = [...primary.rows];
    const atCap = (n) => (n >= HOMEDEPOT_DOCUMENTED_CAP ? ' -- AT Home Depot\'s documented 744 cap' : '');
    console.log(
      `  sitewide: ${primary.rows.length} row(s)${atCap(primary.rows.length)}` +
        `${primary.usageTotalUsd != null ? `, ${formatUsd(primary.usageTotalUsd)}` : ''}`
    );

    // Always-on department split (owner's explicit 2026-12-14 request, a
    // specific 16-department list -- separate from, and in addition to,
    // the 744-cap-only fallback below). Tracks genuinely-new rows per
    // department per store so the yield is measured and logged every run.
    // Skipped for large store counts -- see MAX_STORES_FOR_SPLIT above.
    const seenKeys = new Set(storeRows.map((r) => `${r.itemId}_${r.storeId}`));
    if (stores.length > MAX_STORES_FOR_SPLIT) {
      if (store === stores[0]) {
        console.log(
          `  (skipping the ${FULL_PULL_SPLIT_DEPARTMENTS.length}-department split for this run -- ` +
            `${stores.length} stores is over MAX_STORES_FOR_SPLIT=${MAX_STORES_FOR_SPLIT}; ` +
            `at ~15-17 min/store it would risk missing GitHub Actions' timeout with zero data saved.)`
        );
      }
    } else {
    for (const category of FULL_PULL_SPLIT_DEPARTMENTS) {
      if (actualCostUsd >= COST_CAP_USD) {
        console.warn(`  ** Cost cap reached mid-split -- stopping before "${category.department}". **`);
        break;
      }
      let dep;
      try {
        dep = await runOneCall(category.url, store.storeId);
      } catch (err) {
        if (err.isHomeDepotBlock) {
          homeDepotBlocked = true;
          homeDepotBlockMessage = err.message;
          console.error(`    BLOCKED: ${err.message.slice(0, 300)} -- stopping this run now.`);
          break outer;
        }
        console.error(`    FAILED (split: ${category.department}): ${err.message.slice(0, 200)} -- skipping`);
        continue;
      }
      runs += 1;
      productRows += dep.rows.length;
      if (dep.usageTotalUsd != null) actualCostUsd += dep.usageTotalUsd;
      else actualCostKnown = false;
      const newRows = dep.rows.filter((r) => !seenKeys.has(`${r.itemId}_${r.storeId}`));
      for (const r of newRows) seenKeys.add(`${r.itemId}_${r.storeId}`);
      splitNewByDept.set(category.department, (splitNewByDept.get(category.department) || 0) + newRows.length);
      console.log(
        `    split/${category.department}: ${dep.rows.length} row(s), ${newRows.length} new` +
          `${dep.usageTotalUsd != null ? `, ${formatUsd(dep.usageTotalUsd)}` : ''}`
      );
      storeRows.push(...newRows.map((r) => ({ ...r, department: r.department || category.department })));
    }
    }

    // Department split only runs as a fallback when the sitewide call
    // actually hits Home Depot's 744 ceiling -- confirmed via a real test
    // (see header comment) that running it unconditionally recovers zero
    // extra items when the sitewide call isn't capped, so doing it every
    // time would just double the cost for nothing.
    if (primary.rows.length >= MAX_PRODUCTS_PER_SEARCH) {
      console.warn(`  ** Hit the ${MAX_PRODUCTS_PER_SEARCH} cap -- falling back to per-department pulls for this store. **`);
      for (const category of DEPARTMENT_CATEGORIES) {
        if (actualCostUsd >= COST_CAP_USD) {
          console.warn(`  ** Cost cap reached mid-fallback -- stopping before "${category.department}". **`);
          break;
        }
        let dep;
        try {
          dep = await runOneCall(category.url, store.storeId);
        } catch (err) {
          if (err.isHomeDepotBlock) {
            homeDepotBlocked = true;
            homeDepotBlockMessage = err.message;
            console.error(`    BLOCKED: ${err.message.slice(0, 300)} -- stopping this run now.`);
            break outer;
          }
          console.error(`    FAILED (${category.department}): ${err.message.slice(0, 200)} -- skipping`);
          continue;
        }
        runs += 1;
        productRows += dep.rows.length;
        if (dep.usageTotalUsd != null) actualCostUsd += dep.usageTotalUsd;
        else actualCostKnown = false;
        console.log(`    ${category.department}: ${dep.rows.length} row(s)${atCap(dep.rows.length)}`);
        storeRows.push(...dep.rows.map((r) => ({ ...r, department: r.department || category.department })));
      }
    }

    const rawTotal = storeRows.length;
    storeRows = [...new Map(storeRows.map((r) => [`${r.itemId}_${r.storeId}`, r])).values()];
    const dedupedAway = rawTotal - storeRows.length;
    const beforeExclude = storeRows.length;
    storeRows = storeRows.filter((r) => !isExcludedRow(r));
    const excluded = beforeExclude - storeRows.length;
    perStoreCounts.push({
      storeId: store.storeId,
      storeName: store.storeName,
      rawTotal,
      dedupedAway,
      excluded,
      count: storeRows.length,
    });
    console.log(
      `  TOTAL for ${store.storeName}: ${rawTotal} raw row(s) -> ${dedupedAway} deduped away -> ` +
        `${excluded} excluded (fasteners) -> ${storeRows.length} final item(s). ` +
        `Nothing dropped here for qty, price, or discount -- the full catalog keeps every row the facets returned.`
    );
    allRows.push(...storeRows);
  }

  const bucketed = backfillDepartments(allRows).map((row) => {
    // type/query/queryType are raw Apify actor passthrough fields -- just
    // scraping artifacts, never meant for a customer-facing data file.
    const { type, query, queryType, ...clean } = row;
    const store = stores.find((s) => String(s.storeId) === String(row.storeId));
    return {
      ...clean,
      storeDistanceMiles: store?.distanceFromGreenfieldMiles ?? row.storeDistanceMiles ?? null,
      categoryPath: row.category || row.breadcrumb || row.department || null,
      aisle: row.aisle ?? null,
      bay: row.bay ?? null,
    };
  });

  pullLatestData();

  const nowIso = new Date().toISOString();
  const { items, newCount, ghostCount, pennyReadyCount, prunedCount } = await mergeFullCatalog({
    newRows: bucketed,
    coveredStoreIds: homeDepotBlocked ? null : coveredStoreIds, // a blocked run can't tell "gone" from "never checked"
    nowIso,
  });

  await mkdir(HISTORY_DIR, { recursive: true });
  await mkdir(ROLLUP_DIR, { recursive: true });
  const today = nowIso.slice(0, 10);
  await writeFile(path.join(HISTORY_DIR, `${today}.json`), JSON.stringify(items, null, 2));

  const indexFile = path.join(HISTORY_DIR, 'index.json');
  const existingDates = await loadJson(indexFile, []);
  const dates = [...new Set([...(Array.isArray(existingDates) ? existingDates : []), today])].sort();
  await writeFile(indexFile, JSON.stringify(dates, null, 2));

  // Per-store rollup: itemId -> [{date, price, qty}], for fast client-side
  // charting (a 1-year chart would otherwise mean fetching ~104 full
  // snapshot files just to pull out one item's numbers). Bounded to 1 year
  // same as the snapshot files themselves.
  const cutoffMs = Date.now() - HISTORY_KEEP_DAYS * 24 * 60 * 60 * 1000;
  for (const store of stores) {
    const rollupFile = path.join(ROLLUP_DIR, `${store.storeId}.json`);
    const rollup = await loadJson(rollupFile, {});
    const storeItems = items.filter((r) => String(r.storeId) === String(store.storeId));
    for (const row of storeItems) {
      const series = rollup[row.itemId] || [];
      series.push({ date: today, price: row.clearancePrice ?? row.price ?? null, qty: row.storeQuantity ?? null });
      rollup[row.itemId] = series.filter((pt) => new Date(pt.date).getTime() >= cutoffMs);
    }
    // Drop itemIds this store no longer carries (empty series) so the
    // rollup doesn't grow forever as items rotate off clearance.
    for (const id of Object.keys(rollup)) {
      if (!rollup[id].length) delete rollup[id];
    }
    await writeFile(rollupFile, JSON.stringify(rollup));
  }

  console.log(`\nSUMMARY: ${items.length} total active item(s) across ${stores.length} store(s).`);
  console.log('SUMMARY: by store (raw rows -> deduped away -> fastener-excluded -> final):');
  for (const c of perStoreCounts) {
    console.log(`SUMMARY:   ${c.storeName}: ${c.rawTotal} -> -${c.dedupedAway} -> -${c.excluded} -> ${c.count}`);
  }
  const totalRaw = perStoreCounts.reduce((sum, c) => sum + c.rawTotal, 0);
  const totalDeduped = perStoreCounts.reduce((sum, c) => sum + c.dedupedAway, 0);
  const totalExcluded = perStoreCounts.reduce((sum, c) => sum + c.excluded, 0);
  console.log(
    `SUMMARY: totals: ${totalRaw} raw -> ${totalDeduped} deduped away -> ${totalExcluded} fastener-excluded -> ` +
      `${items.length} final. (Nothing is ever dropped for qty 0/null, hidden price, or a discount floor in this pull.)`
  );
  const totalSplitNew = [...splitNewByDept.values()].reduce((sum, n) => sum + n, 0);
  console.log(`SUMMARY: department split: ${totalSplitNew} genuinely-new row(s) across all stores, by department:`);
  for (const [dept, n] of splitNewByDept) {
    console.log(`SUMMARY:   ${dept}: ${n} new`);
  }
  console.log(`SUMMARY: ${newCount} new (first seen in the last ${3} days).`);
  console.log(`SUMMARY: ${ghostCount} flagged Ghost (qty unchanged 6+ pulls).`);
  console.log(`SUMMARY: ${pennyReadyCount} with Penny Score >= 70.`);
  if (prunedCount) console.log(`SUMMARY: ${prunedCount} row(s) pruned (no longer on clearance at a covered store).`);
  if (homeDepotBlocked) console.log(`\nSUMMARY: BLOCKED by Home Depot -- ${homeDepotBlockMessage}`);

  if (actualCostKnown) {
    console.log(`\nSUMMARY: Actual Apify cost: ${formatUsd(actualCostUsd)} (${runs} run(s), ${productRows} product rows)`);
  } else {
    console.log(`\nSUMMARY: usageTotalUsd missing for at least one run; estimate: ${formatUsd(estimateCost({ runs, productRows }))}`);
  }

  await appendCost('full-pull', actualCostKnown ? actualCostUsd : null, { storesCovered: coveredStoreIds.size, blocked: homeDepotBlocked });
  await setScanStatus('full-pull', { blocked: homeDepotBlocked, message: homeDepotBlockMessage });
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
