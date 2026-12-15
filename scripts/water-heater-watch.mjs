#!/usr/bin/env node
// Big Ticket category watch, added 2026-12-15 per owner's explicit
// request: watches Home Depot's own "Heat Pump Water Heaters" category
// (https://www.homedepot.com/b/Plumbing-Water-Heaters-Hybrid-Water-Heaters/N-5yc1vZckra
// -- found via the live site's own category page, "Water Heaters" ->
// "Heat Pump Water Heaters" link, 33 results, all brands, confirmed
// 2026-12-14; NOT a guessed URL) at all 24 IN stores, weekly (cut from
// daily 2026-12-15 as part of the Apify budget fix) -- a CATEGORY
// watch, not a brand or itemId watch: whatever Home Depot lists there
// (currently all Rheem, but any brand that appears is watched the same
// way) is in scope. This is a different mechanism from clearance.json's
// In-Store-Clearance facet scans -- this category page shows every item
// regardless of clearance status, which is exactly what's needed to spot
// a price drop or clearance flag BEFORE an item would otherwise surface.
//
// Seed items (for reference only -- discovered automatically by the
// category search like everything else, nothing special-cased about
// them): 330317276, 330317195, 330317291, 330317225, 330317316, 330317248
// (Rheem Platinum/ProTerra 50/65/80 gal).
//
// Also checks a small, separate list of out-of-state stores (IL/OH/KY),
// added 2026-12-15 per owner's request -- the ProTerra line isn't stocked
// at any IN store (confirmed: only 2 of 6 seed items showed up at all in
// the first real run, both Performance Platinum), so these were added to
// see if ProTerra turns up elsewhere. data/water-heater-extra-stores.json
// is used ONLY here -- never merged into data/stores.json, so it has no
// effect on scan.yml/full-scan-24.yml/watchlist-check.mjs (all of which
// filter to state === 'IN').
//
// Commits and pushes after EVERY store, not just once at the end --
// added 2026-12-15 after this job hit Home Depot's documented
// intermittent anti-bot block ("comes in waves of a few hours") twice in
// a row, each time inflating total run time past the job's timeout and
// losing every store's results (nothing had been saved yet). Same fix as
// full-scan-24.yml's redesign the same day (scripts/run-store-loop.sh) --
// a mid-run failure now only loses the one store in flight.
import { readFile, writeFile } from 'node:fs/promises';
import { execSync } from 'node:child_process';
import path from 'node:path';
import { runActor } from './apify-client.mjs';
import { appendCost } from './cost-log.mjs';
import { setScanStatus } from './scan-status.mjs';
import { pullLatestData } from './git-sync.mjs';
import { formatUsd } from './pricing.mjs';

const DATA_DIR = path.join(import.meta.dirname, '..', 'data');
const STORES_FILE = path.join(DATA_DIR, 'stores.json');
const EXTRA_STORES_FILE = path.join(DATA_DIR, 'water-heater-extra-stores.json');
const WATCH_FILE = path.join(DATA_DIR, 'water-heater-watch.json');

const CATEGORY_URL = 'https://www.homedepot.com/b/Plumbing-Water-Heaters-Hybrid-Water-Heaters/N-5yc1vZckra';
const SEED_ITEM_IDS = ['330317276', '330317195', '330317291', '330317225', '330317316', '330317248'];

const DISCORD_WEBHOOK_URL = (process.env.DISCORD_WEBHOOK_URL || '').trim();
const DRY_RUN = String(process.env.DRY_RUN ?? 'false').toLowerCase() === 'true';
// "Drops 40%+ below its 30-day price" -- the baseline is the highest
// price observed for that itemId+storeId in the last 30 days (not just
// yesterday's), so a genuine decline is caught even if price wobbled
// day to day. Fires once per transition (see alertState below), not
// every day it stays low.
const PRICE_DROP_PERCENT = Number(process.env.PRICE_DROP_PERCENT || 40);
const PRICE_HISTORY_DAYS = 30;
const PRICE_HISTORY_KEEP = 35; // a few days of slack past the 30-day window

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function loadJson(file, fallback) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return fallback;
  }
}

async function sendDiscord(title, description, color) {
  if (DRY_RUN || !DISCORD_WEBHOOK_URL) {
    console.log(`  [DRY RUN${DISCORD_WEBHOOK_URL ? '' : ', no DISCORD_WEBHOOK_URL set'}] would post: ${title} -- ${description}`);
    return;
  }
  try {
    const res = await fetch(DISCORD_WEBHOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ embeds: [{ title, description, color, timestamp: new Date().toISOString() }] }),
    });
    if (!res.ok) console.error(`  Discord webhook failed: HTTP ${res.status}`);
  } catch (err) {
    console.error(`  Discord webhook error: ${err.message}`);
  }
}

// Commits and pushes data/ right now (if anything changed) -- called
// after every store so a later failure only loses the store in flight.
async function commitAndPush(label) {
  try {
    execSync('git add data/', { stdio: 'inherit' });
  } catch (err) {
    console.error(`  git add failed for ${label}: ${err.message}`);
    return;
  }
  let staged = '';
  try {
    staged = execSync('git diff --cached --name-only').toString().trim();
  } catch {
    // treat as nothing staged
  }
  if (!staged) {
    console.log(`  No data changes to commit for ${label}.`);
    return;
  }
  try {
    execSync(`git commit -m "water-heater-watch: update (${label}) [skip ci]"`, { stdio: 'inherit' });
  } catch (err) {
    console.error(`  git commit failed for ${label}: ${err.message}`);
    return;
  }
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      execSync('git pull --rebase --no-edit -q', { stdio: 'inherit' });
      execSync('git push', { stdio: 'inherit' });
      return;
    } catch (err) {
      console.error(`  Push attempt ${attempt}/3 failed for ${label}: ${String(err.message || err).slice(0, 200)}`);
      try {
        execSync('git rebase --abort', { stdio: 'ignore' });
      } catch {
        // nothing to abort
      }
      if (attempt < 3) await sleep(5000);
    }
  }
  console.error(`::error::Failed to push water-heater-watch data for ${label} after 3 attempts.`);
}

// Every model seen so far has ended in "U" + a digit (XE50T10H45U1,
// XE50T10HS45U1, ...) -- base model is everything up to and including
// the "U", the suffix is the trailing digit(s). A model with no such
// suffix is tracked as its own base (no changeover detection possible
// for it, but still watched normally).
function splitModelVersion(model) {
  const m = /^(.*U)(\d+)$/.exec(String(model || ''));
  if (!m) return { base: String(model || ''), suffix: null };
  return { base: m[1], suffix: Number(m[2]) };
}

function rowKey(itemId, storeId) {
  return `${itemId}_${storeId}`;
}

// Processes one row into `watch` + `knownBases` in place, sends any
// Discord alerts it triggers, and returns which alert types fired.
async function processRow(row, watch, knownBases, storeCount, today, nowIso) {
  const itemId = String(row.itemId);
  const storeId = String(row.storeId);
  const key = rowKey(itemId, storeId);
  const { base, suffix } = splitModelVersion(row.model);
  const price = row.clearancePrice ?? row.price ?? null;
  const fired = { clearance: false, priceDrop: false, newVersion: false };

  let item = watch.items[itemId];
  if (!item) {
    item = {
      model: row.model || null,
      base,
      suffix,
      brand: row.brand || null,
      title: row.title || null,
      status: 'active',
      firstSeen: nowIso,
      priceHistory: [],
    };
    watch.items[itemId] = item;

    // New model version: a NEW itemId whose base model matches one we
    // already know, with a higher suffix than any we've seen for that
    // base -- e.g. base already has U1, this one is U2. Mark every
    // OTHER known item sharing this base with a lower suffix as
    // "changeover watch".
    if (base && suffix != null && knownBases.has(base) && [...knownBases.get(base)].some((s) => s < suffix)) {
      const oldSuffixes = [...knownBases.get(base)].filter((s) => s < suffix);
      const oldModels = [];
      for (const [oldId, oldItem] of Object.entries(watch.items)) {
        if (oldId !== itemId && oldItem.base === base && oldSuffixes.includes(oldItem.suffix)) {
          oldItem.status = 'changeover watch';
          oldModels.push(oldItem.model);
        }
      }
      fired.newVersion = true;
      console.log(`  NEW VERSION: ${row.model} (base ${base}, suffix ${suffix}) supersedes ${oldModels.join(', ') || '(unknown)'}.`);
      await sendDiscord(
        'New Model Version',
        `${row.title || row.model} -- new model ${row.model} appeared, superseding ${oldModels.join(', ') || 'an earlier version'}. ` +
          `Old model(s) marked "changeover watch".`,
        0x3498db
      );
    }
    if (base) {
      if (!knownBases.has(base)) knownBases.set(base, new Set());
      if (suffix != null) knownBases.get(base).add(suffix);
    }
  } else {
    item.lastSeen = nowIso;
    item.model = row.model || item.model;
    item.brand = row.brand || item.brand;
    item.title = row.title || item.title;
  }

  if (price != null) {
    // Baseline computed from history BEFORE today's own entry is added
    // -- comparing today against the past, not against itself.
    const cutoff = Date.now() - PRICE_HISTORY_DAYS * 24 * 60 * 60 * 1000;
    const relevantBefore = item.priceHistory.filter((h) => h.storeId === storeId);
    const within30d = relevantBefore.filter((h) => new Date(h.date).getTime() >= cutoff);
    const baseline = within30d.length ? Math.max(...within30d.map((h) => h.price)) : null;

    item.priceHistory.push({ date: today, price, storeId });
    item.priceHistory = item.priceHistory.slice(-PRICE_HISTORY_KEEP * storeCount);

    const prevState = watch.alertState[key] || {};
    const belowThreshold = baseline != null && price <= baseline * (1 - PRICE_DROP_PERCENT / 100);
    if (belowThreshold && !prevState.wasBelowThreshold) {
      fired.priceDrop = true;
      await sendDiscord(
        'Water Heater Price Drop',
        `${row.title || row.model} @ ${row.storeName || storeId}: $${baseline.toFixed(2)} (30d high) -> $${price.toFixed(2)} ` +
          `(${Math.round((1 - price / baseline) * 100)}% off), qty ${row.storeQuantity ?? 'unknown'}, model ${row.model || 'unknown'}.`,
        0x2ecc71
      );
    }
    watch.alertState[key] = { ...prevState, wasBelowThreshold: belowThreshold };
  }

  const isClearance = row.isClearance === true;
  const prevState = watch.alertState[key] || {};
  if (isClearance && !prevState.wasClearance) {
    fired.clearance = true;
    await sendDiscord(
      'Water Heater On Clearance',
      `${row.title || row.model} @ ${row.storeName || storeId}: on in-store clearance, $${price ?? 'price in store'}, ` +
        `qty ${row.storeQuantity ?? 'unknown'}, model ${row.model || 'unknown'}.`,
      0xe67e22
    );
  }
  watch.alertState[key] = { ...prevState, wasClearance: isClearance };
  return fired;
}

async function main() {
  pullLatestData();
  const inStores = (await loadJson(STORES_FILE, { stores: [] })).stores.filter((s) => s.state === 'IN');
  if (!inStores.length) throw new Error('No IN stores found in data/stores.json.');
  const extraStores = (await loadJson(EXTRA_STORES_FILE, { stores: [] })).stores;
  const stores = [...inStores, ...extraStores];

  const watch = await loadJson(WATCH_FILE, {
    seedItemIds: SEED_ITEM_IDS,
    items: {}, // itemId -> { model, base, suffix, brand, title, status, firstSeen, lastSeen, priceHistory: [{date, price, storeId}] }
    alertState: {}, // "itemId_storeId" -> { wasClearance, wasBelowThreshold }
  });
  watch.seedItemIds = SEED_ITEM_IDS;
  watch.items ||= {};
  watch.alertState ||= {};

  console.log(
    `Watching category "Heat Pump Water Heaters" at ${inStores.length} IN store(s) + ` +
      `${extraStores.length} extra store(s) (IL/OH/KY): ${CATEGORY_URL}`
  );

  const today = new Date().toISOString().slice(0, 10);
  const nowIso = new Date().toISOString();
  const knownBases = new Map(); // base -> Set of suffixes already known (from before this run)
  for (const item of Object.values(watch.items)) {
    if (item.base == null) continue;
    if (!knownBases.has(item.base)) knownBases.set(item.base, new Set());
    if (item.suffix != null) knownBases.get(item.base).add(item.suffix);
  }

  let totalRows = 0;
  let runs = 0;
  let actualCostUsd = 0;
  let actualCostKnown = true;
  let homeDepotBlocked = false;
  let homeDepotBlockMessage = null;
  let clearanceAlerts = 0;
  let priceDropAlerts = 0;
  let newVersionAlerts = 0;

  for (const store of stores) {
    console.log(`\n[${store.storeId}] ${store.storeName}...`);
    let result;
    try {
      result = await runActor(
        {
          mode: 'search',
          categoryUrls: [CATEGORY_URL],
          storeIds: [String(store.storeId)],
          maxProductsPerSearch: 100,
          onlyClearance: false,
          onlyChanges: false,
          maxConcurrency: 1,
        },
        { retries: 2 }
      );
    } catch (err) {
      if (err.isHomeDepotBlock) {
        homeDepotBlocked = true;
        homeDepotBlockMessage = err.message;
        console.error(`  BLOCKED: ${err.message.slice(0, 300)} -- stopping this run now.`);
        await setScanStatus('water-heater-watch', { blocked: true, message: homeDepotBlockMessage });
        break;
      }
      console.error(`  FAILED: ${err.message.slice(0, 300)} -- skipping this store`);
      continue;
    }
    runs += 1;
    if (typeof result.usageTotalUsd === 'number') actualCostUsd += result.usageTotalUsd;
    else actualCostKnown = false;
    const rows = Array.isArray(result.items) ? result.items : [];
    console.log(`  ${rows.length} row(s) returned.`);
    totalRows += rows.length;

    for (const row of rows) {
      const fired = await processRow(
        { ...row, storeId: String(row.storeId || store.storeId), storeName: store.storeName },
        watch,
        knownBases,
        stores.length,
        today,
        nowIso
      );
      if (fired.clearance) clearanceAlerts += 1;
      if (fired.priceDrop) priceDropAlerts += 1;
      if (fired.newVersion) newVersionAlerts += 1;
    }

    await writeFile(WATCH_FILE, JSON.stringify(watch, null, 2));
    await commitAndPush(`store ${store.storeId}`);
  }
  if (!homeDepotBlocked) {
    await setScanStatus('water-heater-watch', { blocked: false, message: null });
  }

  console.log(
    `\nSUMMARY: ${totalRows} row(s) across ${runs} store(s) checked, ${Object.keys(watch.items).length} item(s) tracked total.`
  );
  console.log(`SUMMARY: ${clearanceAlerts} clearance alert(s), ${priceDropAlerts} price-drop alert(s), ${newVersionAlerts} new-version alert(s) this run.`);
  if (actualCostKnown) {
    console.log(`SUMMARY: Actual Apify cost for this run: ${formatUsd(actualCostUsd)} (${runs} run(s)).`);
  }
  await appendCost('water-heater-watch', actualCostKnown ? actualCostUsd : null, { storesChecked: runs, blocked: homeDepotBlocked });

  const summaryFile = process.env.GITHUB_STEP_SUMMARY;
  if (summaryFile) {
    const { appendFile } = await import('node:fs/promises');
    const lines = [
      '## Water Heater Watch (Heat Pump / Hybrid category)',
      '',
      `Checked ${runs}/${stores.length} store(s) (${inStores.length} IN + ${extraStores.length} IL/OH/KY), ${totalRows} row(s) total, ${Object.keys(watch.items).length} item(s) tracked.`,
      `Alerts this run: ${clearanceAlerts} clearance, ${priceDropAlerts} price-drop, ${newVersionAlerts} new-version.`,
      `Cost: ${actualCostKnown ? formatUsd(actualCostUsd) : 'unknown'}.`,
      '',
    ];
    await appendFile(summaryFile, lines.join('\n') + '\n');
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
