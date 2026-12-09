#!/usr/bin/env node
// STAGED, NOT YET RUN (as of 2026-12-08) -- see docs/scale-plan.md Step 1.
//
// Method B: pull Flooring product IDs from Home Depot's own sitemap, then
// stock_check them at Greenfield only -- the per-item, per-store path that
// this session's Scavenger benchmark found carries real in-store clearance
// pricing and "Aisle X, Bay Y" location data the sitewide clearance FACET
// (what the regular scan and Method A both search) can miss entirely.
//
// Gate before running: data/scan-status.json must show
// { "daily-scan": { "blocked": false } } from tomorrow's scheduled run.
//
// Sitemap shape verified live 2026-12-08 (see docs/scale-plan.md Method B
// for the full writeup): robots.txt points at
// https://www.homedepot.com/sitemap/main.xml, which fans out to
// sitemap/P/PIPs.xml, which fans out to 97 flat, unordered shards
// (PIP-0.xml .. PIP-96.xml, ~45,000 URLs / ~8.8MB each, ~4.3M URLs total,
// no category metadata beyond the URL slug itself). Plain HTTP against
// homedepot.com, no Apify cost -- but 97 requests / ~860MB total is a real
// footprint, so shards are fetched one at a time with a short pause, not in
// parallel.
//
// A keyword match against the URL slug is the only available filter (no
// clean per-department sitemap exists) and has a real false-positive rate
// (e.g. "tile" also matches roof/ceiling tile, not just flooring tile) --
// candidates are capped (MAX_CANDIDATES, default 500) before stock_check
// so the test itself stays cheap and reproducible; this is a capped
// sample, not "all of Flooring via sitemap." See docs/scale-plan.md for
// what scaling this past the test would need (a smarter filter or a
// second confirmation pass using stock_check's own returned department).
import { runActor } from './apify-client.mjs';
import { backfillDepartments } from './classify-department.mjs';
import { unitPricingFor } from './unit-pricing.mjs';
import { loadWatchlist, saveWatchlist, recordSeen, pruneStale } from './watchlist.mjs';
import { loadJson, rowKey, computeDiscountPercent, markdownFlag, mergeClearance, CLEARANCE_FILE } from './clearance-store.mjs';
import { formatUsd } from './pricing.mjs';
import { pullLatestData } from './git-sync.mjs';

const GREENFIELD_ZIP = '46140'; // stock_check mode takes zipCode+maxStores, not storeIds (that's search-mode only -- see stock-check.mjs/watchlist-check.mjs)
const MIN_DISCOUNT_PERCENT = Number(process.env.MIN_DISCOUNT_PERCENT || 30);
const MAX_CANDIDATES = Number(process.env.MAX_CANDIDATES || 500);
const SHARD_COUNT = 97; // verified live 2026-12-08 -- PIP-0.xml .. PIP-96.xml
const SHARD_PAUSE_MS = 300; // light pacing across 97 plain HTTP requests -- not an Apify call, but still homedepot.com

// Deliberately broad and over-inclusive (false positives expected -- see
// header comment); a product title/slug match here is a CANDIDATE, not a
// confirmed Flooring item. "grout"/"vinyl-plank" bias toward Flooring
// Supplies/Vinyl specifically since plain "vinyl" alone would also match
// non-flooring vinyl products (gloves, hoses, etc.).
const FLOORING_KEYWORD_RE = /-(tile|flooring|laminate|hardwood|carpet|grout|vinyl-plank)-/i;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchSitemapCandidates() {
  const candidates = [];
  for (let i = 0; i < SHARD_COUNT; i += 1) {
    const url = `https://www.homedepot.com/sitemap/P/PIPs/PIP/PIP-${i}.xml`;
    const res = await fetch(url);
    if (!res.ok) {
      console.warn(`  Shard ${i}: HTTP ${res.status} -- skipping`);
      continue;
    }
    const xml = await res.text();
    const locRe = /<loc>(https:\/\/www\.homedepot\.com\/p\/[^<]+)<\/loc>/g;
    let m;
    let shardMatches = 0;
    while ((m = locRe.exec(xml))) {
      const loc = m[1];
      if (!FLOORING_KEYWORD_RE.test(loc)) continue;
      const idMatch = loc.match(/\/(\d+)$/);
      if (!idMatch) continue;
      candidates.push(idMatch[1]);
      shardMatches += 1;
      if (candidates.length >= MAX_CANDIDATES) break;
    }
    console.log(`  Shard ${i}/${SHARD_COUNT - 1}: ${shardMatches} keyword match(es), ${candidates.length}/${MAX_CANDIDATES} candidate(s) so far`);
    if (candidates.length >= MAX_CANDIDATES) {
      console.log(`  Hit MAX_CANDIDATES=${MAX_CANDIDATES} -- stopping sitemap crawl early (capped sample, see header comment).`);
      break;
    }
    await sleep(SHARD_PAUSE_MS);
  }
  return [...new Set(candidates)];
}

async function main() {
  console.log(`Method B: sitemap keyword crawl (cap ${MAX_CANDIDATES} candidate(s)), stock_check at Greenfield only, minDiscountPercent:${MIN_DISCOUNT_PERCENT}`);

  const before = await loadJson(CLEARANCE_FILE, { items: [] });
  const beforeKeys = new Set(before.items.map(rowKey));

  const crawlStarted = Date.now();
  const candidateIds = await fetchSitemapCandidates();
  const crawlSeconds = Math.round((Date.now() - crawlStarted) / 1000);
  console.log(`\n${candidateIds.length} unique candidate item ID(s) after de-dup, sitemap crawl took ${crawlSeconds}s (no Apify cost).`);

  if (!candidateIds.length) {
    console.log('No candidates found -- nothing to stock_check.');
    return;
  }

  const checkStarted = Date.now();
  const result = await runActor(
    {
      mode: 'stock_check',
      productIds: candidateIds,
      zipCode: GREENFIELD_ZIP,
      maxStores: 1,
      onlyChanges: false,
      maxConcurrency: 1,
      timeoutSecs: 900,
    },
    { retries: 2 }
  );
  const checkSeconds = Math.round((Date.now() - checkStarted) / 1000);
  const rawRows = Array.isArray(result.items) ? result.items : [];
  const actualCostUsd = typeof result.usageTotalUsd === 'number' ? result.usageTotalUsd : null;
  console.log(`stock_check returned ${rawRows.length} row(s) in ${checkSeconds}s${actualCostUsd != null ? `, ${formatUsd(actualCostUsd)}` : ' (cost unknown)'}`);

  const dedupedRows = [...new Map(rawRows.map((row) => [rowKey(row), row])).values()];
  const bucketedRows = backfillDepartments(dedupedRows);

  // Second-pass confirmation the header comment calls for: only count a
  // row as a genuine Flooring find if stock_check's own returned data (via
  // backfillDepartments, same classifier the rest of this project uses)
  // agrees -- the keyword crawl above is a candidate filter, not a verdict.
  const flooringOnly = bucketedRows.filter((row) => row.department === 'Flooring');
  const offTopicCount = bucketedRows.length - flooringOnly.length;

  const qualifying = flooringOnly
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

  const newRows = enriched.filter((row) => !beforeKeys.has(rowKey(row)));

  pullLatestData();

  const watchlist = await loadWatchlist();
  const nowIso = new Date().toISOString();
  for (const row of bucketedRows) {
    recordSeen(watchlist, row.itemId, 'local scan', nowIso, { storeId: row.storeId, discountPercent: computeDiscountPercent(row), isBigTicket: false });
  }
  pruneStale(watchlist, nowIso);
  await saveWatchlist(watchlist);

  const { items } = await mergeClearance({ newRows: enriched, prune: null, meta: { methodTest: 'B' } });

  console.log(`\nMETHOD B SUMMARY: ${candidateIds.length} candidate(s) from the sitemap keyword crawl.`);
  console.log(`METHOD B SUMMARY: ${offTopicCount} of ${bucketedRows.length} checked turned out NOT to be Flooring (keyword false positives).`);
  console.log(`METHOD B SUMMARY: ${enriched.length} qualifying Flooring item(s) at ${MIN_DISCOUNT_PERCENT}%+ off.`);
  console.log(`METHOD B SUMMARY: ${newRows.length} genuinely new (not already in clearance.json before this run).`);
  console.log(`METHOD B SUMMARY: sitemap crawl ${crawlSeconds}s (no cost) + stock_check ${checkSeconds}s.`);
  console.log(actualCostUsd != null ? `METHOD B SUMMARY: actual Apify cost ${formatUsd(actualCostUsd)}.` : 'METHOD B SUMMARY: cost unknown.');
  console.log(`METHOD B SUMMARY: clearance.json now has ${items.length} active item(s).`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
