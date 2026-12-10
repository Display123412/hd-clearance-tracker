#!/usr/bin/env node
// Rolling per-item stock_check (the "Scavenger-style" approach -- see
// docs/scale-plan.md Method B and the 2026-12-08 benchmark decisive
// test).
//
// REDESIGNED 2026-12-10 after the budget math didn't hold up: $0.60/night
// is ~599 store-SKU checks (at $0.001/check + a $0.001 flat run fee), and
// neither the 93k-item Medium pool nor the 444k-item Low pool from the
// first design could ever be meaningfully cycled at that rate -- Medium
// alone would take years. New design, two tiers only (LOW is still
// built/cached by build-sku-list.mjs, just never checked here):
//
//   HIGH   -- every SKU ever seen on clearance ANYWHERE (watchlist.json,
//             fed by the 8-local daily scan, the 24-store Sunday scans,
//             and now the sian.agency fallback too -- see
//             scripts/fallback-scan-store.mjs). Checked at only
//             STORE_COUNT_HIGH stores (Greenfield + 2 closest, not all
//             8) on a real day-based cadence -- cheap enough per item
//             that 3 stores x ~88/night (262 items / 3-day cadence)
//             comfortably fits its own budget slice with room for
//             backlog.
//   MEDIUM -- Big Ticket categories only now (Flooring, Tile, Lawn
//             Mowers, Water Heaters -- Power Tools and Outdoor Power
//             Equipment dropped, see build-sku-list.mjs). Checked at the
//             full STORE_COUNT_MEDIUM (8) local stores since these are
//             worth a wider net, but with a pool this size (~80k) there
//             is no real "cadence" to promise -- it's a least-recently-
//             checked-first SAMPLE each night, whatever the remaining
//             budget covers. Full-cycle coverage is realistically YEARS,
//             not days; see docs/scale-plan.md's coverage math. Stated
//             plainly rather than implying a fake weekly cadence.
//
// Two separate stock_check calls (different maxStores per tier), each
// under its own dollar sub-cap so one tier's actual spend can't silently
// crowd out the other's -- HIGH_BUDGET_CAP_USD + MEDIUM_BUDGET_CAP_USD +
// 2 flat run fees stays under COST_CAP_USD by design (see the consts
// below). If HIGH hits the Home Depot block, MEDIUM is skipped too
// rather than hammering a blocked site twice in one run.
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
// Max stores PER TIER, not a shared pool -- HIGH checks a narrow 3,
// MEDIUM checks the full local 8. Both still read from the same
// data/stores.json list; HIGH just takes the 3 closest of it.
// MAX_STORES_LOCAL bounds storeMeta itself (data/stores.json has 35
// entries total, not just the 8 local ones -- without this cap a row
// from a distant store would wrongly pass the "is this local" filter).
const MAX_STORES_LOCAL = Number(process.env.MAX_STORES_LOCAL || 8);
const STORE_COUNT_HIGH = Number(process.env.STORE_COUNT_HIGH || 3);
const STORE_COUNT_MEDIUM = Number(process.env.STORE_COUNT_MEDIUM || MAX_STORES_LOCAL);

// Two independent dollar ceilings, not a shared pool split dynamically --
// predictable worst-case per tier. HIGH_BUDGET_CAP_USD (0.30) covers up
// to 100 items at 3 stores (0.30 / (0.001*3)), comfortably above the
// ~88/night a 3-day cadence over 262 HIGH items implies, with headroom
// for catch-up after a skipped/blocked night. Whatever HIGH doesn't
// spend is NOT handed to MEDIUM (see why in the header comment) -- it's
// simply unspent that night, keeping the math easy to reason about.
const HIGH_BUDGET_CAP_USD = Number(process.env.HIGH_BUDGET_CAP_USD || 0.3);
const MEDIUM_BUDGET_CAP_USD = Number(process.env.MEDIUM_BUDGET_CAP_USD || 0.29);
// 0.30 + 0.29 + (2 x $0.001 flat run fee) = $0.592, under the original
// $0.60/night cap (COST_CAP_USD kept only as a sanity-check ceiling below).
const COST_CAP_USD = Number(process.env.COST_CAP_USD || 0.6);

const MIN_DISCOUNT_PERCENT = Number(process.env.MIN_DISCOUNT_PERCENT || 60);
const MIN_DISCOUNT_PERCENT_BIG_TICKET = Number(process.env.MIN_DISCOUNT_PERCENT_BIG_TICKET || 30);

const HIGH_CADENCE_DAYS = 3; // see header comment -- 2 is also affordable, trades Medium's share for faster High coverage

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

// One stock_check call for one tier's chosen batch -- shared between the
// HIGH and MEDIUM passes below (same mapping/merge logic, different
// input lists and store counts).
async function runTierCheck(tierLabel, toCheck, storeMeta, storeCount) {
  if (!toCheck.length) {
    console.log(`[${tierLabel}] Nothing to check tonight.`);
    return { newRows: [], costUsd: null, blocked: false, checkedIds: [] };
  }

  const monitorName = `hd-sku-check-${tierLabel}-${Date.now()}`;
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
      console.error(`[${tierLabel}] BLOCKED: ${err.message} -- stopping, nothing checked this tier.`);
      return { newRows: [], costUsd: null, blocked: true, checkedIds: [] };
    }
    throw err;
  }

  const rawRows = Array.isArray(result.items) ? result.items : [];
  const rows = [...new Map(rawRows.map((r) => [rowKey(r), r])).values()];
  console.log(`[${tierLabel}] ${rawRows.length} row(s) returned (${rows.length} after dedup)`);

  const skuMeta = new Map(toCheck.map((it) => [String(it.itemId), it]));
  const localRows = rows.filter((r) => storeMeta.has(String(r.storeId)));
  const qualifying = localRows.filter((r) => {
    const d = computeDiscountPercent(r);
    if (d == null) return false;
    const meta = skuMeta.get(String(r.itemId));
    const threshold = meta?.isBigTicket ? MIN_DISCOUNT_PERCENT_BIG_TICKET : MIN_DISCOUNT_PERCENT;
    return d >= threshold;
  });
  console.log(
    `[${tierLabel}] ${qualifying.length} row(s) qualify (>=${MIN_DISCOUNT_PERCENT_BIG_TICKET}% Big Ticket / >=${MIN_DISCOUNT_PERCENT}% everything else).`
  );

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

  const costUsd = typeof result.usageTotalUsd === 'number' ? result.usageTotalUsd : null;
  return { newRows, costUsd, blocked: false, checkedIds: toCheck.map((it) => it.itemId) };
}

async function main() {
  await assertEnabled();

  const FLAT_RUN_FEES_USD = PRICE.runStart * 2; // two separate stock_check calls tonight (HIGH, MEDIUM)
  const worstCaseSpend = HIGH_BUDGET_CAP_USD + MEDIUM_BUDGET_CAP_USD + FLAT_RUN_FEES_USD;
  if (worstCaseSpend > COST_CAP_USD) {
    throw new Error(
      `Budget misconfigured: HIGH_BUDGET_CAP_USD (${formatUsd(HIGH_BUDGET_CAP_USD)}) + MEDIUM_BUDGET_CAP_USD ` +
        `(${formatUsd(MEDIUM_BUDGET_CAP_USD)}) + ${formatUsd(FLAT_RUN_FEES_USD)} flat fees = ${formatUsd(worstCaseSpend)}, ` +
        `over the ${formatUsd(COST_CAP_USD)}/night ceiling. Lower one of the two tier caps.`
    );
  }

  const skuList = await ensureSkuList(); // cheap no-op refresh of HIGH tier; recrawls sitemap only if 30+ days stale
  const state = await loadState();

  const storesPayload = await loadJson(STORES_FILE, { stores: [] });
  const localStores = storesPayload.stores
    .filter((s) => s.distanceFromGreenfieldMiles != null)
    .sort((a, b) => a.distanceFromGreenfieldMiles - b.distanceFromGreenfieldMiles)
    .slice(0, MAX_STORES_LOCAL);
  const storeMeta = new Map(localStores.map((s) => [String(s.storeId), s]));

  console.log(
    `SKU list: ${skuList.items.length} total (${skuList.counts.high} high, ${skuList.counts.medium} medium, ` +
      `${skuList.counts.low} low -- LOW is cached but never checked here, see header comment).`
  );

  const withDays = skuList.items.map((it) => ({ ...it, daysSinceChecked: daysSince(state[it.itemId]?.lastChecked) }));
  const withDaysById = new Map(withDays.map((it) => [it.itemId, it]));

  // HIGH: real day-based cadence, most-overdue-first.
  const dueHigh = withDays
    .filter((it) => it.priority === 'high' && it.daysSinceChecked / HIGH_CADENCE_DAYS >= 1)
    .sort((a, b) => b.daysSinceChecked - a.daysSinceChecked);
  const estCostPerItemHigh = PRICE.productInStore * STORE_COUNT_HIGH;
  const maxHighItems = Math.max(0, Math.floor(HIGH_BUDGET_CAP_USD / estCostPerItemHigh));
  const toCheckHigh = dueHigh.slice(0, maxHighItems);
  console.log(
    `[high] cadence ${HIGH_CADENCE_DAYS}d, ${dueHigh.length} due, budget $${HIGH_BUDGET_CAP_USD.toFixed(2)} at ` +
      `${formatUsd(estCostPerItemHigh)}/item x ${STORE_COUNT_HIGH} store(s) = up to ${maxHighItems}/night: checking ${toCheckHigh.length}.`
  );

  // MEDIUM: no cadence gate (the pool is too large for one to mean
  // anything -- see header comment) -- just least-recently-checked-first,
  // whatever the budget covers.
  const dueMedium = withDays
    .filter((it) => it.priority === 'medium')
    .sort((a, b) => b.daysSinceChecked - a.daysSinceChecked);
  const estCostPerItemMedium = PRICE.productInStore * STORE_COUNT_MEDIUM;
  const maxMediumItems = Math.max(0, Math.floor(MEDIUM_BUDGET_CAP_USD / estCostPerItemMedium));
  const toCheckMedium = dueMedium.slice(0, maxMediumItems);
  console.log(
    `[medium] ${dueMedium.length} in pool, budget $${MEDIUM_BUDGET_CAP_USD.toFixed(2)} at ` +
      `${formatUsd(estCostPerItemMedium)}/item x ${STORE_COUNT_MEDIUM} store(s) = up to ${maxMediumItems}/night: sampling ${toCheckMedium.length} ` +
      `(full-pool cycle at this rate: ~${Math.ceil(dueMedium.length / Math.max(1, maxMediumItems))} nights).`
  );

  if (!toCheckHigh.length && !toCheckMedium.length) {
    console.log('Nothing to check tonight.');
    return;
  }

  const highResult = await runTierCheck('high', toCheckHigh, storeMeta, STORE_COUNT_HIGH);
  if (highResult.blocked) {
    await setScanStatus('sku-check', { blocked: true, message: 'Home Depot block during HIGH tier -- skipping MEDIUM too this run.' });
    await appendCost('sku-check', null, { blocked: true, tier: 'high' });
    return;
  }

  // Only runs MEDIUM if HIGH didn't just hit the block -- no point
  // hammering a blocked site twice in one run.
  const mediumResult = toCheckMedium.length
    ? await runTierCheck('medium', toCheckMedium, storeMeta, STORE_COUNT_MEDIUM)
    : { newRows: [], costUsd: null, blocked: false, checkedIds: [] };
  if (mediumResult.blocked) {
    await setScanStatus('sku-check', { blocked: true, message: 'Home Depot block during MEDIUM tier.' });
    await appendCost('sku-check', highResult.costUsd, { blocked: true, tier: 'medium', itemsChecked: highResult.checkedIds.length });
    // Still merge/save whatever HIGH found before the block.
  } else {
    await setScanStatus('sku-check', { blocked: false });
  }

  const newRows = [...highResult.newRows, ...mediumResult.newRows];
  if (newRows.length) {
    pullLatestData();
    const { items, priceDroppedCount, newThisWeekCount } = await mergeClearance({ newRows, prune: null });
    console.log(`Merged ${newRows.length} qualifying row(s) into data/clearance.json (now ${items.length} total active item(s)).`);
    console.log(`  ${newThisWeekCount} new since last seen, ${priceDroppedCount} price drop(s).`);
  }

  // "Checked" (lastChecked advances) means we looked, hit or miss --
  // this is what keeps the cadence clock honest even for SKUs that
  // turned out not to qualify tonight.
  const nowIso = new Date().toISOString();
  for (const id of [...highResult.checkedIds, ...mediumResult.checkedIds]) {
    const meta = withDaysById.get(id);
    state[id] = { lastChecked: nowIso, priority: meta?.priority || 'high' };
  }
  await saveState(state);

  if (!mediumResult.blocked) {
    const totalCost = (highResult.costUsd || 0) + (mediumResult.costUsd || 0);
    if (highResult.costUsd != null || mediumResult.costUsd != null) {
      console.log(`\nActual Apify cost tonight: high ${formatUsd(highResult.costUsd || 0)} + medium ${formatUsd(mediumResult.costUsd || 0)} = ${formatUsd(totalCost)}`);
    }
    await appendCost('sku-check', highResult.costUsd != null || mediumResult.costUsd != null ? totalCost : null, {
      itemsCheckedHigh: highResult.checkedIds.length,
      itemsCheckedMedium: mediumResult.checkedIds.length,
      itemsQualifying: newRows.length,
    });
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
