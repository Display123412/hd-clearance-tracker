#!/usr/bin/env node
// One-off recovery tool: pulls datasets from Apify actor runs that ALREADY
// completed successfully (no new scraping, no new cost) within a time
// window, and merges them into data/clearance.json + data/watchlist.json
// -- for when a GitHub Actions run's own "Commit updated data" step failed
// AFTER a real, paid-for scan already finished on Apify's side (the
// `data-writer` concurrency group + push-retry loop added to all 3
// workflows alongside this script should make that rare going forward,
// but this stays as a manual-recovery option if it ever happens again).
//
// Deliberately conservative: never prunes (same reasoning as
// watchlist-check.mjs -- a recovered window can't be proven to be an
// exhaustive, full-coverage scan the way a live run's own attemptedStoreIds
// can, so "missing here" must never be read as "gone").
//
// Per-row department/isBigTicket is recovered from each Apify run's own
// INPUT (the categoryUrls it was given), matched back against
// categories.mjs, so a row recovered from a Big Ticket category run still
// gets the right (lower) discount bar applied, not the main scan's 60%.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { SITEWIDE_CLEARANCE_URL, CLEARANCE_CATEGORIES, getBigTicketCategories } from './categories.mjs';
import { backfillDepartments } from './classify-department.mjs';
import { unitPricingFor } from './unit-pricing.mjs';
import { loadWatchlist, saveWatchlist, recordSeen, pruneStale } from './watchlist.mjs';
import { loadJson, rowKey, computeDiscountPercent, markdownFlag, mergeClearance } from './clearance-store.mjs';
import { formatUsd } from './pricing.mjs';
import { pullLatestData } from './git-sync.mjs';

const ACTOR = 's_actors~home-depot-scraper';
const API = 'https://api.apify.com/v2';
const TOKEN = process.env.APIFY_TOKEN;
const SINCE = process.env.RECOVER_SINCE; // ISO timestamp, inclusive
const UNTIL = process.env.RECOVER_UNTIL; // ISO timestamp, inclusive
const MIN_DISCOUNT_PERCENT = Number(process.env.MIN_DISCOUNT_PERCENT || 60);
const MIN_DISCOUNT_PERCENT_BIG_TICKET = Number(process.env.MIN_DISCOUNT_PERCENT_BIG_TICKET || 30);

const DATA_DIR = path.join(import.meta.dirname, '..', 'data');
const STORES_FILE = path.join(DATA_DIR, 'stores.json');

async function apiCall(p) {
  const url = `${API}${p}${p.includes('?') ? '&' : '?'}token=${encodeURIComponent(TOKEN)}`;
  const res = await fetch(url);
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Apify API ${p} failed: ${res.status} ${res.statusText} — ${text.slice(0, 300)}`);
  }
  return res.json();
}

const BIG_TICKET_CATEGORIES = getBigTicketCategories();

function categoryForUrl(url) {
  if (!url || url === SITEWIDE_CLEARANCE_URL) return { department: null, isBigTicket: false };
  const bt = BIG_TICKET_CATEGORIES.find((c) => c.url === url);
  if (bt) return { department: bt.department, isBigTicket: true };
  const fb = CLEARANCE_CATEGORIES.find((c) => c.url === url);
  if (fb) return { department: fb.department, isBigTicket: false };
  return { department: null, isBigTicket: false };
}

async function main() {
  if (!TOKEN) throw new Error('Missing APIFY_TOKEN.');
  if (!SINCE || !UNTIL) throw new Error('Set RECOVER_SINCE and RECOVER_UNTIL (ISO timestamps) to bound the recovery window.');

  console.log(`Listing actor runs in [${SINCE}, ${UNTIL}]...`);
  const allRuns = [];
  let offset = 0;
  for (;;) {
    const page = await apiCall(`/acts/${ACTOR}/runs?desc=true&limit=100&offset=${offset}`);
    const items = page.data?.items || [];
    if (!items.length) break;
    allRuns.push(...items);
    offset += items.length;
    const oldestSoFar = items[items.length - 1]?.startedAt;
    if (oldestSoFar && oldestSoFar < SINCE) break; // desc order -- past the window, stop paging
    if (page.data?.total != null && offset >= page.data.total) break;
  }
  const inWindow = allRuns.filter((r) => r.startedAt >= SINCE && r.startedAt <= UNTIL && r.status === 'SUCCEEDED');
  console.log(`Found ${inWindow.length} SUCCEEDED run(s) in window (${allRuns.length} listed total).`);
  if (!inWindow.length) {
    console.log('Nothing to recover.');
    return;
  }

  const storesPayload = await loadJson(STORES_FILE, null);
  const storeMeta = new Map((storesPayload?.stores || []).map((s) => [String(s.storeId), s]));

  const allRows = [];
  let totalCost = 0;
  for (const r of inWindow) {
    let url;
    try {
      const input = await apiCall(`/key-value-stores/${r.defaultKeyValueStoreId}/records/INPUT`);
      url = input?.categoryUrls?.[0];
    } catch (err) {
      console.warn(`  Run ${r.id}: couldn't fetch INPUT (${err.message.slice(0, 150)}) -- treating as sitewide`);
    }
    const { department, isBigTicket } = categoryForUrl(url);
    let items;
    try {
      items = await apiCall(`/datasets/${r.defaultDatasetId}/items?clean=true`);
    } catch (err) {
      console.warn(`  Run ${r.id}: couldn't fetch dataset (${err.message.slice(0, 150)}) -- skipping`);
      continue;
    }
    totalCost += r.usageTotalUsd || 0;
    console.log(
      `  Run ${r.id} (${url ? url.slice(0, 70) : 'unknown url'}${isBigTicket ? ', Big Ticket' : ''}): ` +
        `${items.length} row(s), ${formatUsd(r.usageTotalUsd || 0)}`
    );
    for (const row of items) {
      allRows.push({ ...row, department: row.department || department || undefined, isBigTicket });
    }
  }

  const dedupedRows = [...new Map(allRows.map((row) => [rowKey(row), row])).values()];
  const bucketedRows = backfillDepartments(dedupedRows);

  const qualifying = bucketedRows
    .map((row) => ({ row, discount: computeDiscountPercent(row) }))
    .filter(({ row, discount }) => {
      const threshold = row.isBigTicket ? MIN_DISCOUNT_PERCENT_BIG_TICKET : MIN_DISCOUNT_PERCENT;
      return discount != null && discount >= threshold;
    });

  const enriched = qualifying.map(({ row }) => {
    const store = storeMeta.get(String(row.storeId));
    const clearancePrice = row.clearancePrice ?? row.price;
    const dollarSaved =
      row.regularPrice != null && clearancePrice != null
        ? Math.round((row.regularPrice - clearancePrice) * 100) / 100
        : null;
    return {
      ...row,
      discountPercent: Math.round(computeDiscountPercent(row) ?? 0),
      storeDistanceMiles: store?.distanceFromGreenfieldMiles ?? null,
      markdownFlag: markdownFlag(clearancePrice),
      foundVia: 'local scan',
      dollarSaved,
      ...(unitPricingFor(row) || {}),
    };
  });

  // Refresh data/*.json from origin right before merging -- see
  // git-sync.mjs.
  pullLatestData();

  const watchlist = await loadWatchlist();
  const nowIso = new Date().toISOString();
  for (const row of bucketedRows) {
    recordSeen(watchlist, row.itemId, row.isBigTicket ? 'big ticket scan' : 'local scan', nowIso, {
      storeId: row.storeId,
      discountPercent: computeDiscountPercent(row),
      isBigTicket: row.isBigTicket === true,
    });
  }
  pruneStale(watchlist, nowIso);
  await saveWatchlist(watchlist);

  // Never prunes -- see header comment. Recovered data only adds/refreshes.
  const { items, newThisWeekCount } = await mergeClearance({
    newRows: enriched,
    prune: null,
    meta: { recoveredAt: nowIso },
  });

  console.log(`\nSUMMARY: recovered ${enriched.length} qualifying row(s) from ${inWindow.length} already-paid-for run(s).`);
  console.log(`SUMMARY: ${newThisWeekCount} were new (not already in clearance.json).`);
  console.log(`SUMMARY: Apify cost represented (already spent earlier -- NOT re-spent now): ${formatUsd(totalCost)}`);
  console.log(`SUMMARY: clearance.json now has ${items.length} active item(s).`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
