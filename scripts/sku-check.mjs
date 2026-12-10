#!/usr/bin/env node
// Rolling per-item stock_check (the "Scavenger-style" approach -- see
// docs/scale-plan.md Method B and the 2026-12-08 benchmark decisive
// test).
//
// REDESIGNED 2026-12-10, twice the same day:
//   1st redesign split this into HIGH + MEDIUM tiers after the original
//   3-tier version's budget math didn't hold up (Medium/Low pools in the
//   hundreds of thousands can't be meaningfully cycled at $0.60/night).
//   2nd redesign (this version) drops MEDIUM too: at 6+ years/cycle it
//   wasn't worth its share of the budget, and Big Ticket coverage already
//   comes from the weekly sunday-big-ticket search-mode scan instead. The
//   ENTIRE nightly budget now goes to one tier:
//
//   HIGH -- every SKU ever seen on clearance ANYWHERE (watchlist.json,
//           fed by the 8-local daily scan, the 24-store Sunday scans,
//           and the sian.agency fallback -- see
//           scripts/fallback-scan-store.mjs). Checked at
//           STORE_COUNT_MIN stores (Greenfield + 2 closest) on a real
//           day-based cadence, but when the due list is small enough
//           that there's budget to spare at STORE_COUNT_MIN, the SAME
//           due items are instead checked at a wider store count (up to
//           STORE_COUNT_MAX, the full local 8) -- broader geographic
//           coverage of the same SKUs rather than checking more SKUs at
//           only 3 stores. One stock_check call per night either way
//           (same maxStores for the whole batch -- the actor can't mix
//           per item), so this is an all-or-nothing choice made once
//           per run, not a per-item decision.
//
// MEDIUM and LOW are still built/cached by build-sku-list.mjs (free --
// it's not an Apify call) for whenever there's budget or a reason to use
// them again; this script just never reads past the HIGH tier now.
//
// COST_CAP_USD is the single nightly setting -- default $0.25 (fits
// under the $19/month Apify Starter plan alongside the existing scans,
// which already run ~$11/mo: $0.25 x ~30.44 nights/mo ≈ $7.61/mo,
// $11 + $7.61 ≈ $18.6, under $19). Raise it (and the Apify plan limit)
// together once this is proven -- see the dashboard's "Projected this
// month" line (assets/app.js) for the live monthly projection.
//
// SAFETY GATE, enforced here too (not just at the workflow level via
// scripts/check-sku-checker-enabled.mjs): refuses to run at all unless
// data/benchmark-result.json shows passed:true. A manual dispatch or a
// future workflow edit that skips the workflow-level check still can't
// accidentally spend against this until the benchmark is on file as a
// pass.
//
// Feeds qualifying hits (>=30% off for Big Ticket SKUs, >=60% for
// everything else -- same bar scan-clearance.mjs uses) into
// data/clearance.json via the shared mergeClearance helper, tagged
// source: "sku-check". Never prunes -- a budget-capped nightly subset
// of the full SKU list can't safely judge "missing = gone".
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { runActor } from './apify-client.mjs';
import { backfillDepartments } from './classify-department.mjs';
import { ensureSkuList } from './build-sku-list.mjs';
import { loadJson, rowKey, computeDiscountPercent, markdownFlag, mergeClearance } from './clearance-store.mjs';
import { loadExcludeMatcher } from './exclude-filter.mjs';
import { unitPricingFor } from './unit-pricing.mjs';
import { PRICE, formatUsd } from './pricing.mjs';
import { appendCost } from './cost-log.mjs';
import { setScanStatus } from './scan-status.mjs';
import { pullLatestData } from './git-sync.mjs';

const DATA_DIR = path.join(import.meta.dirname, '..', 'data');
const STATE_FILE = path.join(DATA_DIR, 'sku-check-state.json');
const STORES_FILE = path.join(DATA_DIR, 'stores.json');
const BENCHMARK_RESULT_FILE = path.join(DATA_DIR, 'benchmark-result.json');

const ZIP_CODE = process.env.ZIP_CODE || '46140'; // Greenfield, IN
// data/stores.json has 35 entries total (all of Indiana), not just the
// 8 local ones -- this bounds storeMeta so a row from a distant store
// can't wrongly pass the "is this local" filter.
const MAX_STORES_LOCAL = Number(process.env.MAX_STORES_LOCAL || 8);
const STORE_COUNT_MIN = Number(process.env.STORE_COUNT_MIN || 3); // Greenfield + 2 closest
const STORE_COUNT_MAX = Number(process.env.STORE_COUNT_MAX || MAX_STORES_LOCAL);

// The ONE nightly setting (see header comment for the monthly math
// behind the $0.25 default). Everything else derives from this.
const COST_CAP_USD = Number(process.env.COST_CAP_USD || 0.25);

const MIN_DISCOUNT_PERCENT = Number(process.env.MIN_DISCOUNT_PERCENT || 60);
const MIN_DISCOUNT_PERCENT_BIG_TICKET = Number(process.env.MIN_DISCOUNT_PERCENT_BIG_TICKET || 30);

const HIGH_CADENCE_DAYS = 3; // see header comment -- 2 is also affordable at a higher COST_CAP_USD

async function loadState() {
  try {
    return JSON.parse(await readFile(STATE_FILE, 'utf8'));
  } catch {
    return {};
  }
}

async function saveState(state) {
  await mkdir(DATA_DIR, { recursive: true });
  await writeFile(STATE_FILE, JSON.stringify(state, null, 2));
}

function daysSince(isoDate) {
  if (!isoDate) return Infinity;
  const diffMs = Date.now() - new Date(isoDate).getTime();
  if (!Number.isFinite(diffMs)) return Infinity;
  return diffMs / (24 * 60 * 60 * 1000);
}

async function assertEnabled() {
  const benchmark = await loadJson(BENCHMARK_RESULT_FILE, null);
  if (!benchmark || benchmark.passed !== true) {
    throw new Error(
      'sku-check refused to run: data/benchmark-result.json is missing or not passed. ' +
        'Run scripts/stock-check-benchmark.mjs first (see scripts/check-sku-checker-enabled.mjs).'
    );
  }
}

// Picks tonight's (itemsToCheck, storeCount) from the due list and the
// budget: guarantee STORE_COUNT_MIN coverage of the due list first
// (trimming item count, most-overdue-first, if even that overflows the
// budget); if the due list is small enough that there's room to spare at
// STORE_COUNT_MIN, widen to the largest store count (up to
// STORE_COUNT_MAX) that still covers every due item within budget.
function pickBatch(due) {
  const costAtMin = due.length * STORE_COUNT_MIN * PRICE.productInStore;
  if (costAtMin > COST_CAP_USD) {
    const maxItems = Math.max(0, Math.floor(COST_CAP_USD / (STORE_COUNT_MIN * PRICE.productInStore)));
    return { toCheck: due.slice(0, maxItems), storeCount: STORE_COUNT_MIN, widened: false };
  }
  let storeCount = STORE_COUNT_MIN;
  for (let n = STORE_COUNT_MAX; n > STORE_COUNT_MIN; n -= 1) {
    if (due.length * n * PRICE.productInStore <= COST_CAP_USD) {
      storeCount = n;
      break;
    }
  }
  return { toCheck: due, storeCount, widened: storeCount > STORE_COUNT_MIN };
}

async function main() {
  await assertEnabled();

  const skuList = await ensureSkuList(); // cheap no-op refresh of HIGH tier; recrawls sitemap only if 30+ days stale
  const state = await loadState();

  const storesPayload = await loadJson(STORES_FILE, { stores: [] });
  const localStores = storesPayload.stores
    .filter((s) => s.distanceFromGreenfieldMiles != null)
    .sort((a, b) => a.distanceFromGreenfieldMiles - b.distanceFromGreenfieldMiles)
    .slice(0, MAX_STORES_LOCAL);
  const storeMeta = new Map(localStores.map((s) => [String(s.storeId), s]));

  console.log(
    `SKU list: ${skuList.items.length} total (${skuList.counts.high} high). Medium (${skuList.counts.medium}) and ` +
      `low (${skuList.counts.low}) are cached but never checked here -- see header comment.`
  );

  const due = skuList.items
    .filter((it) => it.priority === 'high')
    .map((it) => ({ ...it, daysSinceChecked: daysSince(state[it.itemId]?.lastChecked) }))
    .filter((it) => it.daysSinceChecked / HIGH_CADENCE_DAYS >= 1)
    .sort((a, b) => b.daysSinceChecked - a.daysSinceChecked);

  const { toCheck, storeCount, widened } = pickBatch(due);
  console.log(
    `cadence ${HIGH_CADENCE_DAYS}d, ${due.length} due, budget $${COST_CAP_USD.toFixed(2)} at ` +
      `${formatUsd(PRICE.productInStore)}/item/store: checking ${toCheck.length} item(s) at ${storeCount} store(s)` +
      `${widened ? ` (widened from ${STORE_COUNT_MIN} -- budget had room to spare)` : ''}.`
  );

  if (!toCheck.length) {
    console.log('Nothing due tonight.');
    return;
  }

  const monitorName = `hd-sku-check-${Date.now()}`;
  let result;
  try {
    result = await runActor(
      {
        mode: 'stock_check',
        productIds: toCheck.map((it) => it.itemId),
        zipCode: ZIP_CODE,
        maxStores: storeCount,
        onlyChanges: false,
        maxConcurrency: 1,
        monitorName,
      },
      { retries: 2 }
    );
  } catch (err) {
    if (err.isHomeDepotBlock) {
      console.error(`BLOCKED: ${err.message} -- stopping this run now, nothing checked.`);
      await setScanStatus('sku-check', { blocked: true, message: err.message });
      await appendCost('sku-check', null, { blocked: true });
      return;
    }
    throw err;
  }
  await setScanStatus('sku-check', { blocked: false });

  const rawRows = Array.isArray(result.items) ? result.items : [];
  const rows = [...new Map(rawRows.map((r) => [rowKey(r), r])).values()];
  console.log(`${rawRows.length} row(s) returned (${rows.length} after dedup)`);

  const skuMeta = new Map(toCheck.map((it) => [String(it.itemId), it]));
  const localRows = rows.filter((r) => storeMeta.has(String(r.storeId)));
  const qualifying = localRows.filter((r) => {
    const d = computeDiscountPercent(r);
    if (d == null) return false;
    const meta = skuMeta.get(String(r.itemId));
    const threshold = meta?.isBigTicket ? MIN_DISCOUNT_PERCENT_BIG_TICKET : MIN_DISCOUNT_PERCENT;
    return d >= threshold;
  });
  console.log(`${qualifying.length} row(s) qualify (>=${MIN_DISCOUNT_PERCENT_BIG_TICKET}% Big Ticket / >=${MIN_DISCOUNT_PERCENT}% everything else).`);

  const bucketed = backfillDepartments(qualifying);
  const newRows = bucketed.map((row) => {
    const store = storeMeta.get(String(row.storeId));
    const meta = skuMeta.get(String(row.itemId));
    const clearancePrice = row.clearancePrice ?? row.price;
    const dollarSaved =
      row.regularPrice != null && clearancePrice != null ? Math.round((row.regularPrice - clearancePrice) * 100) / 100 : null;
    return {
      ...row,
      discountPercent: Math.round(computeDiscountPercent(row) ?? 0),
      storeDistanceMiles: store?.distanceFromGreenfieldMiles ?? null,
      markdownFlag: markdownFlag(clearancePrice),
      foundVia: 'sku-check',
      source: 'sku-check',
      isBigTicket: meta?.isBigTicket === true,
      checkedAt: new Date().toISOString(),
      dollarSaved,
      ...(unitPricingFor(row) || {}),
    };
  });

  // Defense in depth: due list itemIds are already filtered via
  // build-sku-list.mjs's buildHighTier(), but a stock_check row carries
  // its own real title, so this also catches the rare itemId that
  // couldn't be pre-filtered (no clearance.json row to check against at
  // selection time).
  const isExcludedRow = await loadExcludeMatcher();
  const newRowsFiltered = newRows.filter((row) => !isExcludedRow(row));
  const excludedAfterCheck = newRows.length - newRowsFiltered.length;
  if (excludedAfterCheck > 0) {
    console.log(`Excluded ${excludedAfterCheck} row(s) matching data/exclude.json (fasteners etc.), post-check.`);
  }

  pullLatestData();
  const { items, priceDroppedCount, newThisWeekCount } = await mergeClearance({ newRows: newRowsFiltered, prune: null });
  console.log(`Merged ${newRowsFiltered.length} qualifying row(s) into data/clearance.json (now ${items.length} total active item(s)).`);
  console.log(`  ${newThisWeekCount} new since last seen, ${priceDroppedCount} price drop(s).`);

  // "Checked" (lastChecked advances) means we looked, hit or miss --
  // this is what keeps the cadence clock honest even for SKUs that
  // turned out not to qualify tonight.
  const nowIso = new Date().toISOString();
  for (const it of toCheck) {
    state[it.itemId] = { lastChecked: nowIso, priority: it.priority };
  }
  await saveState(state);

  let costUsd = null;
  if (typeof result.usageTotalUsd === 'number') {
    costUsd = result.usageTotalUsd;
    console.log(`\nActual Apify cost for this check: ${formatUsd(costUsd)}`);
  }
  await appendCost('sku-check', costUsd, { itemsChecked: toCheck.length, storeCount, itemsQualifying: newRows.length });
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
