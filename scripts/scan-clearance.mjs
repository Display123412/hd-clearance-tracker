#!/usr/bin/env node
// STEP 2: clearance scan — searches the clearance category pages across the
// store list and merges results into data/clearance.json, plus a dated
// snapshot in data/history/.
import { writeFile, mkdir, appendFile } from 'node:fs/promises';
import path from 'node:path';
import { runActor } from './apify-client.mjs';
import { SITEWIDE_CLEARANCE_URL, TOP_DEPARTMENTS, getBigTicketCategories } from './categories.mjs';
import { backfillDepartments } from './classify-department.mjs';
import { unitPricingFor } from './unit-pricing.mjs';
import { STATE_SEEDS, parseStatesArg } from './states.mjs';
import { estimateCost, formatUsd } from './pricing.mjs';
import { loadWatchlist, saveWatchlist, recordSeen, pruneStale } from './watchlist.mjs';
import { loadExcludeMatcher } from './exclude-filter.mjs';
import { appendCost } from './cost-log.mjs';
import { loadJson, rowKey, computeDiscountPercent, markdownFlag, mergeClearance } from './clearance-store.mjs';
import { setScanStatus } from './scan-status.mjs';
import { pullLatestData } from './git-sync.mjs';
import { loadTracker, saveTracker, shouldSkip, recordResult } from './empty-run-tracker.mjs';

const DATA_DIR = path.join(import.meta.dirname, '..', 'data');
const HISTORY_DIR = path.join(DATA_DIR, 'history');
const STORES_FILE = path.join(DATA_DIR, 'stores.json');

const TEST_MODE = String(process.env.TEST_MODE || '').toLowerCase() === 'true';
const MIN_DISCOUNT_PERCENT = Number(process.env.MIN_DISCOUNT_PERCENT || 60);

// Single-store mode (added 2026-12-09, after a block triggered by the
// full multi-store batched runs): the overnight schedule now fires one
// store at a time, spread across hours instead of one job hitting every
// store back to back. When set, this bypasses STATES/RADIUS_MILES
// entirely -- find exactly that one store in data/stores.json and scan
// nothing else, regardless of what those are set to.
const STORE_ID = (process.env.STORE_ID || '').trim();

// Explicit multi-store list (space/comma-separated), added 2026-12-14 for
// full-scan-24.yml's 3 parallel 8-store groups -- same spirit as STORE_ID
// above but for more than one store in a single invocation, so each
// parallel job can cover its exact 8-store group (the same groupings
// sunday-sitewide-1/2/3 already use) in one process instead of needing
// run-store-loop.sh's external bash looping. Takes priority over
// STATES/RADIUS_MILES, same as STORE_ID; STORE_ID itself still wins if
// both are somehow set.
const STORE_IDS = String(process.env.STORE_IDS || '')
  .split(/[,\s]+/)
  .map((s) => s.trim())
  .filter(Boolean);

// Per the owner's explicit "close the Zebra gap" request (2026-12-14):
// when true, every store's per-department split (TOP_DEPARTMENTS) runs
// unconditionally alongside the sitewide call, instead of only as a
// 744-cap fallback -- confirmed necessary, not just belt-and-suspenders:
// a real item (Scrub Daddy White Jack, itemId 342167010 at Post Road
// #2011) was isClearance:true with a real price/qty via stock_check, yet
// absent from Post Road's sitewide facet listing (97 rows, nowhere near
// the cap) AND absent from public.json until a direct per-store check
// found it -- the same facet-blind-spot phenomenon discovered earlier for
// the Vigoro Weed & Feed items, which the cap-only fallback can never
// catch since it's not a cap problem. Scoped to full-scan-24 only (its
// own env var there) -- the nightly/Sunday jobs keep the cheaper
// cap-only behavior, since running every department for every store on
// every schedule would multiply this project's Apify spend ~18x.
const ALWAYS_SPLIT_DEPARTMENTS = String(process.env.ALWAYS_SPLIT_DEPARTMENTS || 'false').toLowerCase() === 'true';

// Restricts the department fallback loop to just the named department(s)
// (comma-separated, matching TOP_DEPARTMENTS' `department` field) instead
// of either the full 18-department sweep (ALWAYS_SPLIT_DEPARTMENTS) or the
// cap-triggered subset. Added 2026-12-23 for a one-off Holiday Decorations
// check (owner's request, days before Christmas) -- pair with
// INCLUDE_SITEWIDE=false so only the named department(s) are ever called.
const ONLY_DEPARTMENTS = (process.env.ONLY_DEPARTMENTS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

// Explicit job name for scan-status.json/cost-log.mjs, set by the
// workflow based on which cron fired. Falls back to the old
// RADIUS_MILES-based inference below for an ad-hoc manual dispatch that
// doesn't set it.
const SCAN_JOB_NAME = (process.env.SCAN_JOB_NAME || '').trim() || null;

// "Big Ticket" pass: Lawn Mowers, Riding Lawn Mowers, Water Heaters,
// Flooring, Tile -- a separate, narrower set of category URLs, kept at a
// lower bar than the main scan since these are expensive-enough items
// that 30%+ off is still worth a trip for. Rows from this pass are
// tagged isBigTicket:true (see runOneCall callers below) so the discount
// filter applies this threshold instead of MIN_DISCOUNT_PERCENT,
// regardless of what department they land in.
const MIN_DISCOUNT_PERCENT_BIG_TICKET = Number(process.env.MIN_DISCOUNT_PERCENT_BIG_TICKET || 30);

// Added 2026-12-09: running the sitewide call AND all 5 Big Ticket
// category calls for every single store, every night, priced out to
// ~$30-45/month -- way over the $19/month Apify cap. Split them so each
// runs on its own cadence instead: sitewide every night (cheap, ~$0.015/
// store), Big Ticket once a week on Sunday for the local 8 stores only
// (set by the workflow's job_name, see scan.yml). Independent flags (not
// derived from one "mode" value) so a manual dispatch can still default
// to the old sitewide-only single-store test behavior.
const INCLUDE_SITEWIDE = String(process.env.INCLUDE_SITEWIDE ?? 'true').toLowerCase() !== 'false';
const INCLUDE_BIG_TICKET = String(process.env.INCLUDE_BIG_TICKET || 'false').toLowerCase() === 'true';

// Default scan radius is 40 miles from Greenfield, IN 46140. Scanning every
// store in a state is a deliberate manual choice, not the default: set
// radius_miles to "all" (or 0) to lift the limit.
const RADIUS_MILES_RAW = (process.env.RADIUS_MILES || '40').trim().toLowerCase();
const RADIUS_MILES = ['all', '0', ''].includes(RADIUS_MILES_RAW) ? null : Number(RADIUS_MILES_RAW);

const MAX_PRODUCTS_PER_SEARCH = Math.min(
  Number(process.env.MAX_PRODUCTS_PER_SEARCH || 200),
  744
);

// Each actor call covers one category and at most this many stores, run
// one after another rather than in parallel, so no single call has too
// much ground to cover and Home Depot's site doesn't see a burst of
// concurrent crawling (which looks like what caused a rate-limited
// failure in testing).
const STORE_BATCH_SIZE = Number(process.env.STORE_BATCH_SIZE || 10);

// Explicit per-batch Apify run timeout, in seconds, passed straight to the
// actor run instead of leaving it on the actor's own default (observed to
// be 60 minutes, which a too-large single call silently ran into).
const ACTOR_TIMEOUT_SECS = Number(process.env.ACTOR_TIMEOUT_SECS || 900);

// How many of the closest stores a TEST_MODE run covers. Default 5 (the
// original cheap test); pass 1 to test a single store (e.g. Greenfield
// only) before committing to a full run.
const TEST_STORE_COUNT = Number(process.env.TEST_STORE_COUNT || 5);

// Optional hard per-run ceiling. Unset (the Sunday all-Indiana cron
// doesn't set it) means uncapped, same as always. Set (the Mon-Sat daily
// local cron sets $0.50) means: once this run's cumulative cost reaches
// it, stop starting new calls -- including skipping the per-department
// fallback below, which is the real cost-spike risk (confirmed: a
// fallback-triggered 8-store run cost ~12x a clean one).
const SCAN_COST_CAP_USD = process.env.SCAN_COST_CAP_USD ? Number(process.env.SCAN_COST_CAP_USD) : Infinity;

// Operational anomaly alert for the full-scan-24 job only (owner's
// explicit 2026-12-14 request: ">$2 this run" or "any store <20 rows").
// Not used by the other jobs here, which call this script once PER STORE
// via run-store-loop.sh -- a single store's row count isn't a meaningful
// "did this run go wrong" signal the way it is for one job that pulls a
// whole 8-store group at once (full-scan-24.yml's 3 parallel jobs, via
// STORE_IDS above).
const DISCORD_WEBHOOK_URL = (process.env.DISCORD_WEBHOOK_URL || '').trim();
const RUN_ALERT_COST_USD = 2.0;
const RUN_ALERT_MIN_ROWS = 20;

async function sendRunAlert(title, description, color) {
  if (!DISCORD_WEBHOOK_URL) {
    console.log(`  [no DISCORD_WEBHOOK_URL set] would alert: ${title} -- ${description}`);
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

function chunk(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

async function main() {
  if (ONLY_DEPARTMENTS.length) {
    const known = new Set(TOP_DEPARTMENTS.map((c) => c.department));
    const unknown = ONLY_DEPARTMENTS.filter((d) => !known.has(d));
    if (unknown.length) {
      throw new Error(
        `ONLY_DEPARTMENTS has unknown department(s): ${unknown.join(', ')}. Known: ${[...known].join(', ')}.`
      );
    }
  }
  const storesPayload = await loadJson(STORES_FILE, null);
  if (!storesPayload || !storesPayload.stores?.length) {
    throw new Error('data/stores.json is missing or empty — run build-stores.mjs first.');
  }

  let stores;
  if (STORE_ID) {
    stores = storesPayload.stores.filter((s) => String(s.storeId) === STORE_ID);
    if (!stores.length) {
      throw new Error(`STORE_ID=${STORE_ID} not found in data/stores.json — nothing to scan.`);
    }
  } else if (STORE_IDS.length) {
    stores = storesPayload.stores.filter((s) => STORE_IDS.includes(String(s.storeId)));
    const missing = STORE_IDS.filter((id) => !stores.some((s) => String(s.storeId) === id));
    if (missing.length) console.warn(`STORE_IDS not found in data/stores.json, skipped: ${missing.join(', ')}`);
    if (!stores.length) {
      throw new Error(`None of STORE_IDS (${STORE_IDS.join(', ')}) were found in data/stores.json — nothing to scan.`);
    }
  } else {
    const { known: requestedStates } = parseStatesArg(process.env.STATES);
    stores = storesPayload.stores.filter((s) => requestedStates.includes(s.state));
    if (RADIUS_MILES != null) {
      stores = stores.filter(
        (s) => s.distanceFromGreenfieldMiles != null && s.distanceFromGreenfieldMiles <= RADIUS_MILES
      );
    }
    stores.sort((a, b) => (a.distanceFromGreenfieldMiles ?? Infinity) - (b.distanceFromGreenfieldMiles ?? Infinity));
    if (!stores.length) {
      throw new Error('No stores matched the requested states/radius — nothing to scan.');
    }
  }

  const testStores = TEST_MODE ? stores.slice(0, TEST_STORE_COUNT) : stores;
  const maxProductsPerSearch = TEST_MODE ? Math.min(MAX_PRODUCTS_PER_SEARCH, 744) : MAX_PRODUCTS_PER_SEARCH;
  const bigTicketCategories = getBigTicketCategories();

  console.log(
    `Mode: ${TEST_MODE ? 'TEST (cheap)' : 'FULL'}` +
      `${INCLUDE_SITEWIDE ? ' — sitewide In-Store Clearance URL (all departments at once), ' +
        `${TOP_DEPARTMENTS.length} fallback department URL(s) on standby` : ' — sitewide call SKIPPED (big-ticket-only run)'}, ` +
      `${INCLUDE_BIG_TICKET
        ? `${bigTicketCategories.length} Big Ticket category URL(s) (${MIN_DISCOUNT_PERCENT_BIG_TICKET}%+ off)`
        : 'Big Ticket categories SKIPPED'}, ` +
      `${testStores.length} store(s)${STORE_ID ? ` (STORE_ID=${STORE_ID})` : ''}${STORE_IDS.length ? ` (STORE_IDS=${STORE_IDS.join(',')})` : ''}, storeBatchSize=${STORE_BATCH_SIZE}, ` +
      `actorTimeoutSecs=${ACTOR_TIMEOUT_SECS}, maxProductsPerSearch=${maxProductsPerSearch}, ` +
      `minDiscountPercent=${MIN_DISCOUNT_PERCENT}, radiusMiles=${STORE_ID || STORE_IDS.length ? 'n/a' : RADIUS_MILES ?? 'all'}` +
      `${ALWAYS_SPLIT_DEPARTMENTS ? ', ALWAYS_SPLIT_DEPARTMENTS=true (every department, every store, not just cap fallback)' : ''}`
  );

  // Group stores by state so the console log / history file can label each
  // batch with its state.
  const storesByState = new Map();
  for (const s of testStores) {
    if (!storesByState.has(s.state)) storesByState.set(s.state, []);
    storesByState.get(s.state).push(s);
  }

  let runs = 0;
  let productRows = 0;
  let pagesScanned = 0;
  let actualCostUsd = 0;
  let actualCostKnown = true;
  let stoppedOnCostCap = false;
  const allRows = [];
  const batchCapHitStoreIds = new Set();
  // Per-store page/row counts for the sitewide call specifically (not the
  // department fallback or Big Ticket categories) -- investigated
  // 2026-12-14 after a report that Southport #2012 looked far short of its
  // real clearance count. Logged per store in the final SUMMARY so a
  // truncated-looking pull is visible without digging through raw job
  // logs.
  const sitewidePagesByStore = new Map();
  // Stores a batch was actually attempted for this run -- used for pruning
  // instead of the full target list, so a cost-cap-triggered early stop
  // doesn't make an un-scanned store's previously-listed items look like
  // they've genuinely disappeared (they were just never checked).
  const attemptedStoreIds = new Set();
  const runStarted = Date.now();
  // Set the instant a call's statusMessage matches Home Depot's own
  // anti-bot block (see apify-client.mjs) -- once true, every remaining
  // batch/category this run is skipped (hitting it again just spends more
  // money for the same result) and staleness pruning is skipped entirely
  // (an incomplete, blocked run can't tell "gone" from "never checked").
  let homeDepotBlocked = false;
  let homeDepotBlockMessage = null;
  // Departments (or subcategories of one) that hit maxProductsPerSearch
  // with no further subcategory URL to split into -- surfaced in the
  // SUMMARY and job summary so a real truncation is visible without
  // digging through raw logs. Added 2026-12-14 per owner's "close the
  // Zebra gap" request; see runCategoryWithSplit below.
  const cappedDepartments = [];

  // Per (storeId, department) empty-run tracker -- see empty-run-tracker.mjs.
  // Only consulted/updated under ALWAYS_SPLIT_DEPARTMENTS (full-scan-24's
  // routine weekly sweep, not a rare cap-hit emergency fallback, which
  // should always run in full).
  const emptyRunTracker = ALWAYS_SPLIT_DEPARTMENTS ? await loadTracker() : null;
  let emptyRunSkips = 0;

  // One actor call per store-batch, using the sitewide In-Store Clearance
  // URL (covers every department at once). Batches run one after another
  // (never in parallel) to keep each call's scope small and avoid bursts
  // of concurrent crawling.
  //
  // Deliberately NOT using onlyChanges/monitorName: that delta-tracking
  // feature returns only what changed since a monitor's last run, which
  // broke the staleness check below (a same-day repeat run under the same
  // monitor name correctly found "0 changes" -- but staleness then read
  // that as "everything is gone" and nearly wiped the whole clearance
  // list). Every run now asks for the FULL current clearance set, and
  // "new this week" / "price dropped" / staleness are computed ourselves
  // by diffing against the previously-stored data/clearance.json instead.
  // Deliberately NOT passing onlyClearance or minDiscountPercent to the
  // actor: onlyClearance requires its own isClearance flag, which comes
  // back false for some items that are genuinely 60%+ off (confirmed by
  // comparison -- see the SUMMARY line below). We pull every row the
  // In-Store Clearance facet returns and apply our own 60%+ discount
  // filter afterward instead of trusting the actor's.
  async function runOneCall(url, batchStores) {
    const result = await runActor(
      {
        mode: 'search',
        categoryUrls: [url],
        storeIds: batchStores.map((s) => String(s.storeId)),
        maxProductsPerSearch,
        onlyClearance: false,
        onlyChanges: false,
        maxConcurrency: 1,
        timeoutSecs: ACTOR_TIMEOUT_SECS,
      },
      { retries: 2 } // explicit per-batch timeout is intentional now, not a transient hiccup -- don't triple it
    );
    runs += 1;
    const rows = Array.isArray(result.items) ? result.items : [];
    productRows += rows.length;
    const pages = result.chargedEventCounts?.['page-scan'] ?? 0;
    pagesScanned += pages;
    if (typeof result.usageTotalUsd === 'number') actualCostUsd += result.usageTotalUsd;
    else actualCostKnown = false;
    console.log(
      `  ${rows.length} row(s) returned (unfiltered), ${pages} page(s) scanned` +
        (typeof result.usageTotalUsd === 'number' ? `, ${formatUsd(result.usageTotalUsd)}` : '')
    );
    return { rows, pages };
  }

  // Runs one department (or subcategory) call; if it hits the cap, splits
  // into category.subcategories (if any are hand-verified URLs -- see
  // TOP_DEPARTMENTS) and recurses, rather than just flagging it. A
  // category with no subcategories defined that still hits the cap is
  // recorded in cappedDepartments instead of silently losing rows.
  async function runCategoryWithSplit(category, batchStores, label) {
    let dep;
    try {
      dep = await runOneCall(category.url, batchStores);
    } catch (err) {
      if (err.isHomeDepotBlock) return { rows: [], blocked: true, blockMessage: err.message };
      console.error(`    FAILED: ${err.message.slice(0, 300)} — skipping ${label}`);
      return { rows: [], blocked: false };
    }
    const taggedRows = dep.rows.map((row) => ({ ...row, department: row.department || category.department }));
    if (dep.rows.length < maxProductsPerSearch) {
      return { rows: taggedRows, blocked: false };
    }
    if (Array.isArray(category.subcategories) && category.subcategories.length) {
      console.warn(
        `  ** ${label} hit the ${maxProductsPerSearch} cap -- splitting into its ${category.subcategories.length} ` +
          `known subcategor${category.subcategories.length === 1 ? 'y' : 'ies'}. **`
      );
      const subRows = [];
      for (const sub of category.subcategories) {
        if (actualCostUsd >= SCAN_COST_CAP_USD) {
          console.warn(`  ** Cost cap reached mid-subcategory-split for ${label} -- stopping. **`);
          return { rows: subRows, blocked: false, costCapHit: true };
        }
        const subResult = await runCategoryWithSplit(sub, batchStores, `${label} > ${sub.department}`);
        subRows.push(...subResult.rows);
        if (subResult.blocked) return { rows: subRows, blocked: true, blockMessage: subResult.blockMessage };
        if (subResult.costCapHit) return { rows: subRows, blocked: false, costCapHit: true };
      }
      return { rows: subRows, blocked: false };
    }
    console.warn(
      `  ** ${label} ALSO hit the ${maxProductsPerSearch} cap -- no subcategory URLs defined for it yet, so items ` +
        `beyond the cap here may still be missing. Flagging for manual follow-up. **`
    );
    cappedDepartments.push({ label, rows: dep.rows.length });
    return { rows: taggedRows, blocked: false };
  }

  outer: for (const [state, stateStores] of storesByState) {
    const storeChunks = chunk(stateStores, STORE_BATCH_SIZE);
    for (let b = 0; b < storeChunks.length; b += 1) {
      if (actualCostUsd >= SCAN_COST_CAP_USD) {
        stoppedOnCostCap = true;
        console.warn(
          `\n** Cost cap $${SCAN_COST_CAP_USD.toFixed(2)} reached (spent ${formatUsd(actualCostUsd)}) -- ` +
            `stopping before ${STATE_SEEDS[state]?.label || state} batch ${b + 1}/${storeChunks.length}. **`
        );
        break outer;
      }
      const batchStores = storeChunks[b];
      for (const s of batchStores) attemptedStoreIds.add(String(s.storeId));

      if (INCLUDE_SITEWIDE || ONLY_DEPARTMENTS.length) {
        let primary = { rows: [], pages: 0 };
        if (INCLUDE_SITEWIDE) {
          console.log(
            `\n== ${STATE_SEEDS[state]?.label || state} / sitewide (all departments) / batch ${b + 1}/${storeChunks.length} ` +
              `(${batchStores.length} store(s)) ==`
          );
          try {
            primary = await runOneCall(SITEWIDE_CLEARANCE_URL, batchStores);
          } catch (err) {
            if (err.isHomeDepotBlock) {
              homeDepotBlocked = true;
              homeDepotBlockMessage = err.message;
              console.error(`  BLOCKED: ${err.message.slice(0, 300)} — stopping this run now, not retrying further batches.`);
              break outer;
            }
            console.error(`  FAILED: ${err.message.slice(0, 300)} — skipping this batch`);
            continue;
          }
          // department is backfilled/bucketed after the whole scan (see
          // backfillDepartments below) -- there's no single category name to
          // fall back to here when the whole site was searched in one call.
          allRows.push(...primary.rows);
          if (batchStores.length === 1) {
            sitewidePagesByStore.set(String(batchStores[0].storeId), {
              storeName: batchStores[0].storeName,
              rows: primary.rows.length,
              pages: primary.pages,
            });
          }
        }

        // Safety net: if this batch's sitewide call came back at/near the
        // actor's per-call cap, some products for this store batch may have
        // been cut off. Re-scan the same stores department-by-department
        // (each department's own result count is far smaller) so nothing
        // gets silently dropped -- unless the cost cap is already exhausted,
        // in which case the 14-call fallback is exactly what it protects
        // against. ALSO runs unconditionally when ALWAYS_SPLIT_DEPARTMENTS
        // is set (full-scan-24 only -- see its definition above): the
        // sitewide facet listing can miss a genuinely-on-clearance item
        // even nowhere near the cap (confirmed 2026-12-14, Scrub Daddy
        // White Jack at Post Road), so for that job every department is
        // always checked, not just as a cap-triggered safety net.
        const capHit = primary.rows.length >= maxProductsPerSearch;
        if (capHit || ALWAYS_SPLIT_DEPARTMENTS || ONLY_DEPARTMENTS.length) {
          if (capHit) for (const s of batchStores) batchCapHitStoreIds.add(String(s.storeId));
          if (actualCostUsd >= SCAN_COST_CAP_USD) {
            stoppedOnCostCap = true;
            console.warn(
              `  ** ${capHit ? `Sitewide call hit the ${maxProductsPerSearch} cap` : 'ALWAYS_SPLIT_DEPARTMENTS/ONLY_DEPARTMENTS is set'}, but cost cap ` +
                `$${SCAN_COST_CAP_USD.toFixed(2)} is already reached -- skipping the per-department pass for this batch. **`
            );
            break outer;
          }
          console.warn(
            capHit
              ? `  ** Sitewide call returned ${primary.rows.length} row(s), at/over the ${maxProductsPerSearch} cap -- ` +
                  `falling back to a per-department scan for this store batch. **`
              : ONLY_DEPARTMENTS.length
                ? `  ** ONLY_DEPARTMENTS is set -- running only ${ONLY_DEPARTMENTS.join(', ')} for this store batch. **`
                : `  ** ALWAYS_SPLIT_DEPARTMENTS is set -- running every department for this store batch, not just as a cap fallback. **`
          );
          const departmentsThisBatch = ONLY_DEPARTMENTS.length
            ? TOP_DEPARTMENTS.filter((c) => ONLY_DEPARTMENTS.includes(c.department))
            : TOP_DEPARTMENTS;
          for (const category of departmentsThisBatch) {
            if (actualCostUsd >= SCAN_COST_CAP_USD) {
              stoppedOnCostCap = true;
              console.warn(
                `  ** Cost cap $${SCAN_COST_CAP_USD.toFixed(2)} reached mid-fallback (spent ${formatUsd(actualCostUsd)}) -- ` +
                  `stopping before department "${category.department}". **`
              );
              break outer;
            }
            // Skip this department for this batch if EVERY store in it has
            // come up empty here the last 2 checks (and it's been checked
            // within the last 30 days -- a monthly recheck always runs
            // regardless of streak, in case something new shows up).
            if (
              ALWAYS_SPLIT_DEPARTMENTS &&
              !capHit &&
              batchStores.every((s) => shouldSkip(emptyRunTracker, String(s.storeId), category.department))
            ) {
              emptyRunSkips += 1;
              console.log(`  -- fallback: ${category.department} -- SKIPPED (empty last 2 scans for every store in this batch)`);
              continue;
            }
            console.log(`  -- fallback: ${category.department} --`);
            const result = await runCategoryWithSplit(category, batchStores, category.department);
            allRows.push(...result.rows);
            if (ALWAYS_SPLIT_DEPARTMENTS && !capHit && !result.blocked) {
              for (const s of batchStores) {
                const storeRowCount = result.rows.filter((r) => String(r.storeId) === String(s.storeId)).length;
                recordResult(emptyRunTracker, String(s.storeId), category.department, storeRowCount);
              }
            }
            if (result.blocked) {
              homeDepotBlocked = true;
              homeDepotBlockMessage = result.blockMessage;
              console.error(`    BLOCKED: ${result.blockMessage?.slice(0, 300)} — stopping this run now, not retrying further categories.`);
              break outer;
            }
            if (result.costCapHit) {
              stoppedOnCostCap = true;
              break outer;
            }
          }
        }
      }

      // Big Ticket pass: independent of whether the sitewide call above hit
      // its cap, since these are separate, narrow category URLs, not a
      // fallback for it. Only runs when INCLUDE_BIG_TICKET is set (the
      // weekly Sunday big-ticket-scan job for the 8 local stores) -- see
      // its definition above for why this isn't bundled into every run
      // anymore.
      if (INCLUDE_BIG_TICKET) {
        for (const category of bigTicketCategories) {
          if (actualCostUsd >= SCAN_COST_CAP_USD) {
            stoppedOnCostCap = true;
            console.warn(
              `  ** Cost cap $${SCAN_COST_CAP_USD.toFixed(2)} reached (spent ${formatUsd(actualCostUsd)}) -- ` +
                `stopping before Big Ticket category "${category.department}". **`
            );
            break outer;
          }
          console.log(`  -- big ticket: ${category.department} --`);
          let bt;
          try {
            bt = await runOneCall(category.url, batchStores);
          } catch (err) {
            if (err.isHomeDepotBlock) {
              homeDepotBlocked = true;
              homeDepotBlockMessage = err.message;
              console.error(`    BLOCKED: ${err.message.slice(0, 300)} — stopping this run now, not retrying further categories.`);
              break outer;
            }
            console.error(`    FAILED: ${err.message.slice(0, 300)} — skipping this category`);
            continue;
          }
          allRows.push(
            ...bt.rows.map((row) => ({ ...row, department: row.department || category.department, isBigTicket: true }))
          );
        }
      }
    }
  }
  const runSeconds = Math.round((Date.now() - runStarted) / 1000);

  // Dedupe by itemId+storeId before anything downstream counts rows. The
  // per-department fallback (triggered when the sitewide call hits its cap)
  // rescans the SAME store batch with narrower URLs, so any item whose
  // department is one of the 14 fallback categories gets returned again --
  // already present in the sitewide call's results, since sitewide covers
  // every department. Without this, pulled/coverage counts and the
  // qualifying/by-store/by-category SUMMARY numbers below were inflated
  // (confirmed: a run with fallback triggered double-counted every
  // overlapping item exactly once per duplicate).
  const rawTotal = allRows.length;
  const dedupedBeforeExclude = [...new Map(allRows.map((row) => [rowKey(row), row])).values()];
  const dedupedAway = rawTotal - dedupedBeforeExclude.length;

  // Exclude list (data/exclude.json) -- fasteners etc. never reach
  // coverage stats, the watchlist, or merged clearance data, so we never
  // spend a per-item sku-check call on them either.
  const isExcludedRow = await loadExcludeMatcher();
  const dedupedRows = dedupedBeforeExclude.filter((row) => !isExcludedRow(row));
  const excludedCount = dedupedBeforeExclude.length - dedupedRows.length;
  console.log(
    `Filter funnel so far: ${rawTotal} raw row(s) -> -${dedupedAway} deduped away -> -${excludedCount} excluded ` +
      `(fasteners etc.) -> ${dedupedRows.length} remaining before the discount filter.`
  );

  // Coverage, per store: how many raw rows the facet search actually
  // pulled before any discount filtering, and whether that store's batch
  // hit the actor's per-call cap (a real truncation risk). We can't get
  // the website's own "X product results" count automatically -- its
  // store context is cookie/session-based, not settable via a URL param
  // or a stateless request (confirmed: appending &storeId= to the facet
  // URL is silently ignored), so there's no cheap way to fetch a live
  // per-store total outside of an interactive browser session. This is
  // the honest, automatable substitute: not "X of Y the site reports",
  // but "X pulled, cap was Y, did we hit it".
  const storeMeta = new Map(testStores.map((s) => [String(s.storeId), s]));
  const pulledByStore = new Map();
  for (const row of dedupedRows) {
    const id = String(row.storeId);
    pulledByStore.set(id, (pulledByStore.get(id) || 0) + 1);
  }
  const thisRunCoverage = testStores.map((s) => ({
    storeId: s.storeId,
    storeName: s.storeName,
    itemsPulled: pulledByStore.get(String(s.storeId)) || 0,
    cap: maxProductsPerSearch,
    possiblyTruncated: batchCapHitStoreIds.has(String(s.storeId)),
    checkedAt: new Date().toISOString(),
  }));

  // Bucket every row into one of a fixed, small set of broad departments,
  // BEFORE the discount filter below -- a department hint from a sibling
  // row (same itemId, different store) would otherwise be lost if that
  // particular sibling doesn't qualify on discount. The actor's own
  // department field is often blank, and when present is too granular and
  // inconsistent across stores for the same product to be useful as a
  // filter -- see classify-department.mjs.
  const bucketedRows = backfillDepartments(dedupedRows);

  // Our own 60%+ discount filter, applied instead of the actor's
  // onlyClearance/minDiscountPercent (see runOneCall above). Also counts,
  // for reporting, how many of the kept rows would have been dropped
  // under the old isClearance-required rule -- real clearance-priced
  // items the old filter was silently throwing away.
  //
  // Hidden-price rows (Home Depot shows "Price in store" and gives no
  // online price at all -- clearancePrice AND price both null) used to be
  // dropped here unconditionally: computeDiscountPercent can't evaluate a
  // discount with no current price, so discount came back null and the
  // filter below silently threw the row away before it ever reached
  // clearance.json/public.json, even for a genuinely deep in-store-only
  // deal. Investigated 2026-12-14 -- the front end (assets/app.js) already
  // has a whole "Price only shown in store" rendering path and filter for
  // these rows, built on the assumption some would exist in the data, but
  // the pipeline never actually let any through. Fixed: a hidden-price row
  // is kept regardless of the discount floor (there's no discount to
  // check), tagged hiddenPrice: true so the filter/UI can single it out.
  // A row with SOME price info but no computable discount (e.g. a current
  // price but no regularPrice) is a different, genuine data-quality gap --
  // that one still gets dropped, counted separately below.
  let hiddenPriceKept = 0;
  let noRegularPriceDropped = 0;
  let belowDiscountFloorDropped = 0;
  const qualifying = bucketedRows
    .map((row) => {
      const hiddenPrice = row.clearancePrice == null && row.price == null;
      return { row: { ...row, hiddenPrice }, discount: computeDiscountPercent(row), hiddenPrice };
    })
    .filter(({ row, discount, hiddenPrice }) => {
      if (hiddenPrice) {
        hiddenPriceKept += 1;
        return true;
      }
      if (discount == null) {
        noRegularPriceDropped += 1;
        return false;
      }
      const threshold = row.isBigTicket ? MIN_DISCOUNT_PERCENT_BIG_TICKET : MIN_DISCOUNT_PERCENT;
      const keep = discount >= threshold;
      if (!keep) belowDiscountFloorDropped += 1;
      return keep;
    });
  const extraFromDroppingIsClearance = qualifying.filter(({ row }) => row.isClearance !== true).length;
  const extraByStore = new Map();
  for (const { row } of qualifying) {
    if (row.isClearance !== true) {
      const label = `${row.storeName || row.storeId}`;
      extraByStore.set(label, (extraByStore.get(label) || 0) + 1);
    }
  }

  const enriched = qualifying.map(({ row }) => {
    const store = storeMeta.get(String(row.storeId));
    const clearancePrice = row.clearancePrice ?? row.price;
    const dollarSaved =
      row.regularPrice != null && clearancePrice != null
        ? Math.round((row.regularPrice - clearancePrice) * 100) / 100
        : null;
    return {
      ...row,
      discountPercent: Math.round(computeDiscountPercent(row) ?? row.discountPercent ?? 0),
      storeDistanceMiles: store?.distanceFromGreenfieldMiles ?? row.storeDistanceMiles ?? null,
      markdownFlag: markdownFlag(clearancePrice),
      foundVia: 'local scan',
      dollarSaved,
      ...(unitPricingFor(row) || {}),
    };
  });

  // Refresh data/*.json from origin right before merging -- see
  // git-sync.mjs. Working tree has no local changes to data/ yet at this
  // point (history snapshot below is untracked/new), so this pull is
  // conflict-free.
  pullLatestData();

  // Feed the watchlist: every itemId this scan actually saw on the
  // In-Store Clearance facet (not just the ones qualifying at 60%+ off
  // here -- the watchlist is a candidate list for the twice-weekly
  // cross-store check, which does its own discount filtering against
  // whatever price it finds at each local store).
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

  if (emptyRunTracker) await saveTracker(emptyRunTracker);

  await mkdir(HISTORY_DIR, { recursive: true });
  const today = new Date().toISOString().slice(0, 10);
  const historyFile = path.join(HISTORY_DIR, `${today}${TEST_MODE ? '-test' : ''}.json`);
  await writeFile(historyFile, JSON.stringify(enriched, null, 2));

  // Index of real (non-test) history dates, for the dashboard's per-item
  // price history -- a static GitHub Pages site can't list a directory,
  // so it needs this to know which data/history/*.json files exist.
  if (!TEST_MODE) {
    const indexFile = path.join(HISTORY_DIR, 'index.json');
    const existingDates = await loadJson(indexFile, []);
    const dates = [...new Set([...(Array.isArray(existingDates) ? existingDates : []), today])].sort();
    await writeFile(indexFile, JSON.stringify(dates, null, 2));
  }

  // Merge into the persisted clearance list via the shared helper (also
  // used by the watchlist cross-store check). Every run now asks the
  // actor for the FULL current clearance set (no onlyChanges deltas), so
  // "new this week" and "price dropped" are both computed by comparing
  // against what was already stored, not from an actor-reported change
  // field.
  //
  // Staleness: a full (non-test) run covers every department for every
  // scanned store, so a previously-tracked item at one of those stores
  // that didn't come back this run is presumably no longer on clearance.
  // But a single actor call can come back flaky (confirmed before: a
  // category that genuinely had real clearance items returned 0 in one
  // production run, 22 in an identical reproduction moments later) -- so
  // an item only gets dropped after missing STALE_MISS_THRESHOLD
  // consecutive full runs, not the first miss. Test runs only cover a
  // handful of stores and are for looking at current data, not pruning,
  // so this must not apply there.
  // Use attemptedStoreIds, not the full testStores list: if the cost cap
  // stopped this run early, some target stores were never actually
  // reached, and their previously-listed items must not look stale just
  // because they weren't checked.
  const STALE_MISS_THRESHOLD = Number(process.env.STALE_MISS_THRESHOLD || 2);
  // A blocked run never got a real look at any store it "attempted" --
  // don't let it count as a miss toward staleness. Same for a
  // Big-Ticket-only run (INCLUDE_SITEWIDE false): it only ever fetches 5
  // narrow categories, not a store's full clearance listing, so it must
  // never be allowed to age out that store's non-Big-Ticket items as
  // "missing" -- they were simply never checked by this run.
  const prune =
    TEST_MODE || homeDepotBlocked || !INCLUDE_SITEWIDE
      ? null
      : { coveredStoreIds: attemptedStoreIds, staleMissThreshold: STALE_MISS_THRESHOLD };

  // Investigated 2026-12-14: storeCoverage is one entry per store, last
  // writer wins -- a Big-Ticket-only run (INCLUDE_SITEWIDE false) was
  // overwriting that store's real sitewide "itemsPulled" number (e.g.
  // Southport's genuine 94/500 from the sitewide call) with its own much
  // smaller count (e.g. 3/500, just the 5 narrow Big Ticket categories),
  // making the dashboard's coverage figure look like a severe truncation
  // that was never real. Only a sitewide run's coverage reflects the
  // store's actual clearance-facet total, so only it should update this.
  const { items, priceDroppedCount, newThisWeekCount, staleDropped, staleWarned, qtyRegressionsGuarded } = await mergeClearance({
    newRows: enriched,
    coverageUpdates: INCLUDE_SITEWIDE ? thisRunCoverage : [],
    prune,
    meta: { testMode: TEST_MODE, statesScanned: [...storesByState.keys()] },
  });

  // Breakdown of this run's qualifying (post-filter) items by store and by
  // category/department, plus a count of items flagged .03 (final markdown).
  const activeEnriched = enriched;
  const byStore = new Map();
  const byCategory = new Map();
  let finalMarkdownCount = 0;
  let pennyCount = 0;
  for (const row of activeEnriched) {
    const storeLabel = `${row.storeName || row.storeId} (${row.storeCity || ''}, ${row.storeState || ''})`;
    byStore.set(storeLabel, (byStore.get(storeLabel) || 0) + 1);
    const catLabel = row.department || 'Unknown department';
    byCategory.set(catLabel, (byCategory.get(catLabel) || 0) + 1);
    if (row.markdownFlag === 'FINAL MARKDOWN, may go to penny') finalMarkdownCount += 1;
    if (row.markdownFlag === 'PENNY') pennyCount += 1;
  }

  console.log(
    `\nMerged clearance list: ${items.length} active item(s) (${staleDropped} removed as stale -- missed ` +
      `${STALE_MISS_THRESHOLD} consecutive full scan(s) at a covered store; ${staleWarned} missed once and were ` +
      `kept, in case it's a flaky run).`
  );
  console.log(`Snapshot saved to data/history/${path.basename(historyFile)}`);
  if (homeDepotBlocked) {
    console.log(`\nSUMMARY: BLOCKED by Home Depot -- ${homeDepotBlockMessage}`);
  }
  if (stoppedOnCostCap) {
    console.log(
      `\nSUMMARY: stopped early on the $${SCAN_COST_CAP_USD.toFixed(2)} cost cap -- ` +
        `${attemptedStoreIds.size} of ${testStores.length} store(s) actually scanned this run.`
    );
  }
  console.log(
    `\nSUMMARY: filter funnel: ${rawTotal} raw -> -${dedupedAway} deduped away -> -${excludedCount} fastener-excluded -> ` +
      `${dedupedRows.length} checked for discount -> -${noRegularPriceDropped} dropped (no regularPrice to compare) -> ` +
      `-${belowDiscountFloorDropped} dropped (below ${MIN_DISCOUNT_PERCENT}%/${MIN_DISCOUNT_PERCENT_BIG_TICKET}% floor) -> ` +
      `${qualifying.length} qualified (incl. ${hiddenPriceKept} hidden-price row(s), kept regardless of the floor).`
  );
  console.log(`SUMMARY: ${qtyRegressionsGuarded} row(s) had a known storeQuantity preserved against a null re-scan this merge.`);
  if (sitewidePagesByStore.size) {
    console.log('SUMMARY: sitewide call pages/rows by store (not department fallback or Big Ticket):');
    for (const [storeId, c] of sitewidePagesByStore) {
      console.log(`SUMMARY:   ${c.storeName} (${storeId}): ${c.rows} row(s), ${c.pages ?? '?'} page(s)`);
    }
  }
  console.log(`\nSUMMARY: ${activeEnriched.length} item(s) qualified at ${MIN_DISCOUNT_PERCENT}%+ off this run.`);
  const bigTicketCount = activeEnriched.filter((r) => r.isBigTicket).length;
  console.log(
    `SUMMARY: ${bigTicketCount} of those are Big Ticket item(s) (${bigTicketCategories.map((c) => c.department).join('/')}, ` +
      `${MIN_DISCOUNT_PERCENT_BIG_TICKET}%+ off bar).`
  );
  console.log(`SUMMARY: ${finalMarkdownCount} item(s) flagged .03 (FINAL MARKDOWN, may go to penny).`);
  console.log(`SUMMARY: ${pennyCount} item(s) flagged PENNY ($0.01).`);
  console.log(`SUMMARY: ${newThisWeekCount} item(s) are new since the last scan.`);
  console.log(`SUMMARY: ${priceDroppedCount} item(s) had a price drop since the last scan.`);
  console.log(
    `SUMMARY: ${extraFromDroppingIsClearance} item(s) kept that the old isClearance-required filter would have ` +
      `dropped (genuinely 60%+ off, but isClearance was false).`
  );
  if (extraByStore.size) {
    console.log('SUMMARY: extra items from dropping isClearance, by store:');
    for (const [store, count] of [...extraByStore.entries()].sort((a, b) => b[1] - a[1])) {
      console.log(`SUMMARY:   ${store}: +${count}`);
    }
  }
  console.log('SUMMARY: by store:');
  for (const [store, count] of [...byStore.entries()].sort((a, b) => b[1] - a[1])) {
    console.log(`SUMMARY:   ${store}: ${count}`);
  }
  console.log('SUMMARY: coverage (items pulled this run vs. the per-call cap -- NOT the website\'s own result count, see comment in code):');
  for (const c of thisRunCoverage.sort((a, b) => b.itemsPulled - a.itemsPulled)) {
    console.log(
      `SUMMARY:   ${c.storeName}: Coverage ${c.itemsPulled}/${c.cap}${c.possiblyTruncated ? ' -- POSSIBLY TRUNCATED' : ''}`
    );
  }
  console.log('SUMMARY: by category:');
  for (const [cat, count] of [...byCategory.entries()].sort((a, b) => b[1] - a[1])) {
    console.log(`SUMMARY:   ${cat}: ${count}`);
  }
  if (cappedDepartments.length) {
    console.log(`SUMMARY: ${cappedDepartments.length} department/subcategory call(s) STILL hit the ${maxProductsPerSearch} cap with no further subcategory URL to split into:`);
    for (const c of cappedDepartments) {
      console.log(`SUMMARY:   ${c.label}: ${c.rows} row(s) -- needs a hand-verified subcategory URL added to TOP_DEPARTMENTS.`);
    }
  }
  if (ALWAYS_SPLIT_DEPARTMENTS) {
    console.log(`SUMMARY: ${emptyRunSkips} department call(s) skipped (empty for every store in that batch the last 2 scans).`);
  }
  console.log(`SUMMARY: ${pagesScanned} page(s) scanned across ${runs} run(s).`);
  console.log(`SUMMARY: scan wall time (this script only, excludes store rebuild): ${runSeconds}s`);

  if (actualCostKnown) {
    console.log(
      `SUMMARY: Actual Apify cost for this scan: ${formatUsd(actualCostUsd)} ` +
        `(${runs} run(s), ${productRows} product rows scanned — summed from each run's usageTotalUsd)`
    );
  } else {
    const cost = estimateCost({ runs, productRows });
    console.log(
      `SUMMARY: Apify didn't report usageTotalUsd for at least one run; falling back to an estimate: ${formatUsd(cost)} ` +
        `(${runs} run(s), ${productRows} product rows, Free/Starter rates — actual cost depends on your plan)`
    );
  }

  // Logged even for TEST_MODE runs: a test dispatch still charges the real
  // Apify account, so it still counts against the real monthly budget the
  // dashboard's Budget card tracks.
  const jobName = SCAN_JOB_NAME || (RADIUS_MILES == null ? 'sunday-scan' : 'daily-scan');

  // Per-run rows-by-store + cost job summary, and an anomaly Discord
  // alert -- full-scan-24 only (see RUN_ALERT_COST_USD/RUN_ALERT_MIN_ROWS
  // above for why it's scoped to this one job).
  if (jobName === 'full-scan-24') {
    const costForAlert = actualCostKnown ? actualCostUsd : null;
    const lowRowStores = [...sitewidePagesByStore.values()].filter((c) => c.rows < RUN_ALERT_MIN_ROWS);

    const summaryFile = process.env.GITHUB_STEP_SUMMARY;
    if (summaryFile) {
      const lines = [
        '## Full 24-store scan (no discount floor) -- rows and cost by store',
        '',
        '| Store | Raw rows | Pages |',
        '|---|---|---|',
        ...[...sitewidePagesByStore.values()]
          .sort((a, b) => b.rows - a.rows)
          .map((c) => `| ${c.storeName} | ${c.rows}${c.rows < RUN_ALERT_MIN_ROWS ? ' ⚠️' : ''} | ${c.pages ?? '?'} |`),
        '',
        '### By department',
        '',
        '| Department | Qualified items |',
        '|---|---|',
        ...[...byCategory.entries()].sort((a, b) => b[1] - a[1]).map(([cat, count]) => `| ${cat} | ${count} |`),
        '',
        `**Total cost this run:** ${costForAlert != null ? formatUsd(costForAlert) : "unknown (Apify didn't report usageTotalUsd)"}` +
          `${costForAlert != null && costForAlert > RUN_ALERT_COST_USD ? ` ⚠️ OVER $${RUN_ALERT_COST_USD.toFixed(2)}` : ''}`,
        '',
      ];
      await appendFile(summaryFile, lines.join('\n') + '\n');
    }

    if ((costForAlert != null && costForAlert > RUN_ALERT_COST_USD) || lowRowStores.length) {
      const parts = [];
      if (costForAlert != null && costForAlert > RUN_ALERT_COST_USD) {
        parts.push(`Cost ${formatUsd(costForAlert)} exceeded the $${RUN_ALERT_COST_USD.toFixed(2)} alert threshold.`);
      }
      if (lowRowStores.length) {
        parts.push(
          `${lowRowStores.length} store(s) returned fewer than ${RUN_ALERT_MIN_ROWS} rows: ` +
            `${lowRowStores.map((c) => `${c.storeName} (${c.rows})`).join(', ')}.`
        );
      }
      await sendRunAlert('Full Scan Anomaly', parts.join(' '), 0xe67e22);
    }
  }

  await appendCost(jobName, actualCostKnown ? actualCostUsd : null, {
    testMode: TEST_MODE,
    storeBatchSize: STORE_BATCH_SIZE,
    stoppedOnCostCap,
    storesAttempted: attemptedStoreIds.size,
    storesTotal: testStores.length,
    blocked: homeDepotBlocked,
  });
  await setScanStatus(jobName, { blocked: homeDepotBlocked, message: homeDepotBlockMessage });
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
