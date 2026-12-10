// Builds/refreshes data/sku-list.json -- the candidate-SKU list for the
// rolling per-item stock_check approach (see scripts/sku-check.mjs and
// docs/scale-plan.md Method B). THIS SCRIPT NEVER CALLS APIFY -- it's
// plain HTTP against homedepot.com's own public sitemap (same as the
// robots.txt/sitemap discovery in docs/scale-plan.md) plus local file
// reads, so it isn't gated on the s_actors block at all. Still fetched
// gently (one shard at a time, paced) since it's still real traffic to
// homedepot.com, just a different, unprotected (SEO-facing) endpoint
// than the one that's been blocking us.
//
// Three priority tiers:
//   HIGH   -- every itemId on data/watchlist.json (which is already
//             "every SKU ever seen on clearance anywhere" by its own
//             design) or currently in data/clearance.json. No network
//             needed -- this tier refreshes every time this script runs,
//             even when the sitemap crawl itself is skipped as cached.
//   MEDIUM -- product IDs matching a TIGHT, category-specific keyword
//             regex (Flooring, Lawn Mowers, Water Heaters, Tile, Power
//             Tools, Outdoor Power Equipment) against the sitemap's
//             product URL slugs.
//   LOW    -- product IDs matching each medium category's PARENT
//             department's existing, broader classify-department.mjs
//             bucket regex (Flooring, Outdoor, Plumbing, Tools), minus
//             anything already HIGH or MEDIUM.
//
// Honest limitation, not papered over: a sitemap URL slug carries no
// category metadata (see docs/scale-plan.md Method B -- 97 flat,
// unordered shards) -- "Flooring"/"Water Heaters"/"Lawn Mowers"/"Tile"
// have clear, distinctive product-name vocabulary, so their regex is
// reasonably tight. "Power Tools" and "Outdoor Power Equipment" do NOT
// -- a cordless drill's URL slug doesn't contain the phrase "power
// tool" anywhere, so those two categories' keyword sets are a
// deliberately broad, non-exhaustive union of their well-known sub-types
// (drill/saw/sander/... and mower/trimmer/blower/...). Expect real
// under-coverage there; refining those lists later doesn't require
// touching anything else in this pipeline.
import { writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { loadJson } from './clearance-store.mjs';
import { loadWatchlist } from './watchlist.mjs';

const DATA_DIR = path.join(import.meta.dirname, '..', 'data');
export const SKU_LIST_FILE = path.join(DATA_DIR, 'sku-list.json');
const CLEARANCE_FILE = path.join(DATA_DIR, 'clearance.json');

const SITEMAP_REFRESH_DAYS = 30;
const SHARD_COUNT = 97; // verified live 2026-12-08, see docs/scale-plan.md
const SHARD_PAUSE_MS = 300; // gentle pacing -- not an Apify call, but still homedepot.com traffic
const SHARD_BASE_URL = (i) => `https://www.homedepot.com/sitemap/P/PIPs/PIP/PIP-${i}.xml`;

// MEDIUM: tight, category-specific regexes against the URL slug.
// "Flooring" and "Tile" deliberately overlap (Tile nests under Flooring
// on the live site too) -- dedup is by itemId via Set, matchedCategories
// records both when both match.
export const MEDIUM_CATEGORIES = [
  { name: 'Flooring', re: /-(tile|flooring|laminate|hardwood|carpet|grout|vinyl-plank)-/i },
  { name: 'Tile', re: /-(tile|mosaic-tile|subway-tile|porcelain-tile|ceramic-tile)-/i },
  { name: 'Lawn Mowers', re: /-(lawn-mower|riding-mower|zero-turn-mower|push-mower|self-propelled-mower|robotic-mower|reel-mower)-/i },
  { name: 'Water Heaters', re: /-(water-heater|tankless-water-heater)-/i },
  // Broad, non-exhaustive -- see header comment.
  {
    name: 'Power Tools',
    re: /-(cordless-drill|impact-driver|circular-saw|miter-saw|table-saw|reciprocating-saw|jigsaw|angle-grinder|belt-sander|orbital-sander|rotary-hammer|nail-gun|nailer|impact-wrench)-/i,
  },
  {
    name: 'Outdoor Power Equipment',
    re: /-(trimmer|leaf-blower|snow-blower|chainsaw|generator|pressure-washer|tiller|edger|hedge-trimmer)-/i,
  },
];

// LOW: each medium category's parent department, reusing
// classify-department.mjs's EXISTING broad bucket regexes (already an
// established part of this codebase's taxonomy) rather than inventing a
// fresh, unverified keyword set. Deliberately broader than MEDIUM's own
// regex for the same department -- that's the point (it's the "and
// everything else" tier).
const PARENT_DEPARTMENTS = [
  { name: 'Flooring', re: /\bflooring\b|hardwood|laminate|vinyl plank|\btile\b|\bcarpet\b|\brug\b|underlayment|\bgrout\b/i, slugRe: /-(flooring|hardwood|laminate|vinyl-plank|tile|carpet|rug|underlayment|grout)-/i },
  { name: 'Outdoor Power Equipment', re: /outdoor|\bpatio\b|\bgrill\b|\bgarden\b|\blawn\b|\bmower\b|\btrimmer\b|\bhose\b|sprinkler|\bplanter\b|\bdeck\b|\bfence\b|pressure washer|leaf blower|\bchainsaw\b/i, slugRe: /-(outdoor|patio|grill|garden|lawn|mower|trimmer|hose|sprinkler|planter|deck|fence|pressure-washer|leaf-blower|chainsaw)-/i },
  { name: 'Plumbing', re: /\bfaucet\b|\bpipe\b|\bvalve\b|\bdrain\b|sump pump|water heater|showerhead|\bplumbing\b|hose bib/i, slugRe: /-(faucet|pipe|valve|drain|sump-pump|water-heater|showerhead|plumbing|hose-bib)-/i },
  { name: 'Tools', re: /\bdrill\b|\bdriver\b|screwdriver|\bwrench\b|\bsaw\b|\bsander\b|\bgrinder\b|\bpliers\b|\bhammer\b|tape measure|impact wrench|\bratchet\b|\bsocket\b/i, slugRe: /-(drill|driver|screwdriver|wrench|saw|sander|grinder|pliers|hammer|tape-measure|impact-wrench|ratchet|socket)-/i },
];

const MEDIUM_BIG_TICKET = new Set(['Flooring', 'Lawn Mowers', 'Water Heaters', 'Tile']);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractItemId(loc) {
  const m = loc.match(/\/(\d+)$/);
  return m ? m[1] : null;
}

async function crawlSitemap() {
  const mediumMatches = new Map(); // itemId -> Set<categoryName>
  const lowMatches = new Map(); // itemId -> Set<departmentName>
  let urlsScanned = 0;

  for (let i = 0; i < SHARD_COUNT; i += 1) {
    const url = SHARD_BASE_URL(i);
    let res;
    try {
      res = await fetch(url);
    } catch (err) {
      console.warn(`  Shard ${i}: fetch failed (${err.message}) -- skipping`);
      continue;
    }
    if (!res.ok) {
      console.warn(`  Shard ${i}: HTTP ${res.status} -- skipping`);
      continue;
    }
    const xml = await res.text();
    const locRe = /<loc>(https:\/\/www\.homedepot\.com\/p\/[^<]+)<\/loc>/g;
    let m;
    let shardMedium = 0;
    let shardLow = 0;
    while ((m = locRe.exec(xml))) {
      const loc = m[1];
      urlsScanned += 1;
      const itemId = extractItemId(loc);
      if (!itemId) continue;

      for (const cat of MEDIUM_CATEGORIES) {
        if (cat.re.test(loc)) {
          if (!mediumMatches.has(itemId)) mediumMatches.set(itemId, new Set());
          mediumMatches.get(itemId).add(cat.name);
          shardMedium += 1;
        }
      }
      for (const dept of PARENT_DEPARTMENTS) {
        if (dept.slugRe.test(loc)) {
          if (!lowMatches.has(itemId)) lowMatches.set(itemId, new Set());
          lowMatches.get(itemId).add(dept.name);
          shardLow += 1;
        }
      }
    }
    console.log(`  Shard ${i}/${SHARD_COUNT - 1}: ${shardMedium} medium match(es), ${shardLow} low match(es) (running totals: ${mediumMatches.size} medium, ${lowMatches.size} low)`);
    await sleep(SHARD_PAUSE_MS);
  }

  console.log(`\nSitemap crawl done: ${urlsScanned} URL(s) scanned across ${SHARD_COUNT} shards.`);
  return { mediumMatches, lowMatches };
}

function isSitemapStale(payload) {
  if (!payload?.sitemapCrawledAt) return true;
  const ageMs = Date.now() - new Date(payload.sitemapCrawledAt).getTime();
  return !Number.isFinite(ageMs) || ageMs > SITEMAP_REFRESH_DAYS * 24 * 60 * 60 * 1000;
}

// Rebuilds the HIGH tier from current data/watchlist.json +
// data/clearance.json -- cheap, local-only, always refreshed regardless
// of sitemap cache age.
async function buildHighTier() {
  const watchlist = await loadWatchlist();
  const clearance = await loadJson(CLEARANCE_FILE, { items: [] });
  const high = new Map(); // itemId -> { isBigTicket }

  for (const [itemId, entry] of watchlist) {
    high.set(itemId, { isBigTicket: entry.isBigTicket === true });
  }
  for (const row of clearance.items || []) {
    const id = String(row.itemId);
    const existing = high.get(id);
    high.set(id, { isBigTicket: existing?.isBigTicket === true || row.isBigTicket === true });
  }
  return high;
}

// `force: true` re-crawls the sitemap regardless of cache age.
export async function ensureSkuList({ force = false } = {}) {
  const existing = await loadJson(SKU_LIST_FILE, null);
  const needsCrawl = force || isSitemapStale(existing);

  const high = await buildHighTier();

  let mediumMatches;
  let lowMatches;
  let sitemapCrawledAt;

  if (needsCrawl) {
    console.log(needsCrawl && existing ? 'Sitemap cache stale (30+ days) -- recrawling.' : 'No sitemap cache on file -- crawling now.');
    const crawled = await crawlSitemap();
    mediumMatches = crawled.mediumMatches;
    lowMatches = crawled.lowMatches;
    sitemapCrawledAt = new Date().toISOString();
  } else {
    console.log(`Sitemap cache is fresh (crawled ${existing.sitemapCrawledAt}) -- reusing it, only refreshing the HIGH tier.`);
    mediumMatches = new Map((existing.items || []).filter((it) => it.priority === 'medium').map((it) => [it.itemId, new Set(it.matchedCategories || [])]));
    lowMatches = new Map((existing.items || []).filter((it) => it.priority === 'low').map((it) => [it.itemId, new Set(it.matchedCategories || [])]));
    sitemapCrawledAt = existing.sitemapCrawledAt;
  }

  const items = [];
  const seen = new Set();

  for (const [itemId, meta] of high) {
    seen.add(itemId);
    items.push({ itemId, priority: 'high', matchedCategories: [], isBigTicket: meta.isBigTicket, source: 'watchlist/clearance' });
  }
  for (const [itemId, cats] of mediumMatches) {
    if (seen.has(itemId)) continue;
    seen.add(itemId);
    const catList = [...cats];
    items.push({
      itemId,
      priority: 'medium',
      matchedCategories: catList,
      isBigTicket: catList.some((c) => MEDIUM_BIG_TICKET.has(c)),
      source: 'sitemap',
    });
  }
  for (const [itemId, depts] of lowMatches) {
    if (seen.has(itemId)) continue;
    seen.add(itemId);
    items.push({ itemId, priority: 'low', matchedCategories: [...depts], isBigTicket: false, source: 'sitemap' });
  }

  const counts = {
    high: items.filter((it) => it.priority === 'high').length,
    medium: items.filter((it) => it.priority === 'medium').length,
    low: items.filter((it) => it.priority === 'low').length,
  };

  const payload = {
    generatedAt: new Date().toISOString(),
    sitemapCrawledAt,
    shardCount: SHARD_COUNT,
    counts,
    items,
  };

  await mkdir(DATA_DIR, { recursive: true });
  await writeFile(SKU_LIST_FILE, JSON.stringify(payload, null, 2));
  console.log(`\ndata/sku-list.json written: ${items.length} total (${counts.high} high, ${counts.medium} medium, ${counts.low} low).`);
  return payload;
}

async function main() {
  const force = process.env.FORCE_REFRESH === 'true';
  await ensureSkuList({ force });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
