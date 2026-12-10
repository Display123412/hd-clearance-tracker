#!/usr/bin/env node
// Rolling per-item stock_check (the "Scavenger-style" approach -- see
// docs/scale-plan.md Method B and the 2026-12-08 benchmark decisive
// test). Each night, checks a budget-capped batch of SKUs from
// data/sku-list.json (see scripts/build-sku-list.mjs) against the 8
// local stores via a single stock_check call, on a per-tier cadence:
// HIGH every 2 days, MEDIUM every 7, LOW every 21.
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
const MAX_STORES = Number(process.env.MAX_STORES || 8);
const COST_CAP_USD = Number(process.env.COST_CAP_USD || 0.6);
const MIN_DISCOUNT_PERCENT = Number(process.env.MIN_DISCOUNT_PERCENT || 60);
const MIN_DISCOUNT_PERCENT_BIG_TICKET = Number(process.env.MIN_DISCOUNT_PERCENT_BIG_TICKET || 30);

const CADENCE_DAYS = { high: 2, medium: 7, low: 21 };
const TIER_ORDER = { high: 0, medium: 1, low: 2 };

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

async function main() {
  await assertEnabled();

  const skuList = await ensureSkuList(); // cheap no-op refresh of HIGH tier; recrawls sitemap only if 30+ days stale
  const state = await loadState();

  const storesPayload = await loadJson(STORES_FILE, { stores: [] });
  const localStores = storesPayload.stores
    .filter((s) => s.distanceFromGreenfieldMiles != null)
    .sort((a, b) => a.distanceFromGreenfieldMiles - b.distanceFromGreenfieldMiles)
    .slice(0, MAX_STORES);
  const storeMeta = new Map(localStores.map((s) => [String(s.storeId), s]));

  const due = skuList.items
    .map((it) => ({ ...it, daysSinceChecked: daysSince(state[it.itemId]?.lastChecked) }))
    .filter((it) => it.daysSinceChecked / CADENCE_DAYS[it.priority] >= 1)
    .sort((a, b) => {
      const tierDiff = TIER_ORDER[a.priority] - TIER_ORDER[b.priority];
      if (tierDiff !== 0) return tierDiff;
      return b.daysSinceChecked / CADENCE_DAYS[b.priority] - a.daysSinceChecked / CADENCE_DAYS[a.priority];
    });

  console.log(
    `SKU list: ${skuList.items.length} total (${skuList.counts.high} high, ${skuList.counts.medium} medium, ${skuList.counts.low} low).`
  );
  console.log(`Due tonight (cadence: high/${CADENCE_DAYS.high}d, medium/${CADENCE_DAYS.medium}d, low/${CADENCE_DAYS.low}d): ${due.length}`);

  // Same sizing approach as watchlist-check.mjs: PRICE.productInStore per
  // item per store, a rough cap applied before the call is made, not a
  // guarantee against the real Apify bill.
  const estCostPerItem = PRICE.productInStore * localStores.length;
  const maxItems = Math.max(1, Math.floor(COST_CAP_USD / estCostPerItem));
  const toCheck = due.slice(0, maxItems);
  const skipped = due.slice(maxItems);

  console.log(
    `Cost cap $${COST_CAP_USD.toFixed(2)} (~${maxItems} item(s) at ~${formatUsd(estCostPerItem)}/item x ` +
      `${localStores.length} store(s)): checking ${toCheck.length}, leaving ${skipped.length} due item(s) for a later run.`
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
        maxStores: localStores.length,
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

  pullLatestData();
  const { items, priceDroppedCount, newThisWeekCount } = await mergeClearance({ newRows, prune: null });
  console.log(`Merged ${newRows.length} qualifying row(s) into data/clearance.json (now ${items.length} total active item(s)).`);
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
  await appendCost('sku-check', costUsd, { itemsChecked: toCheck.length, itemsQualifying: newRows.length });
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
