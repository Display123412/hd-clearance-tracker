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
// data/sku-list.json is in .gitignore, NOT committed -- a real crawl
// measured live 2026-12-10 came out to ~100MB (538k candidate items),
// and that's a 100MB blob rewritten every ~30 days forever if it were
// in git history. It's fully re-derivable from Home Depot's own sitemap
// at any time, so .github/workflows/scan.yml's sku-check job instead
// caches it between CI runs with actions/cache, keyed by year-month so
// a fresh crawl naturally starts each month without ever needing to
// overwrite an existing cache entry (cache keys are immutable).
//
// Three priority tiers:
//   HIGH   -- every itemId on data/watchlist.json (which is already
//             "every SKU ever seen on clearance anywhere" by its own
//             design) or currently in data/clearance.json. No network
//             needed -- this tier refreshes every time this script runs,
//             even when the sitemap crawl itself is skipped as cached.
//   MEDIUM -- product IDs matching a TIGHT, category-specific keyword
//             regex against the sitemap's product URL slugs, for ONLY
//             the 4 "Big Ticket" categories (Flooring, Tile, Lawn
//             Mowers, Water Heaters) -- narrowed 2026-12-10 from an
//             earlier 6-category version that also included Power Tools
//             and Outdoor Power Equipment. Those two are dropped from
//             MEDIUM entirely (not promoted to LOW either -- they just
//             fall through to whatever PARENT_DEPARTMENTS catches, same
//             as before): see docs/scale-plan.md's budget-coverage math
//             for why -- checking every nightly-reachable tier at once
//             already outstrips the $0.60/night cap using only the Big
//             Ticket 4, and Power Tools/Outdoor Power Equipment never
//             had a tight slug signal to begin with (see the old
//             comment this replaced, kept in git history).
//   LOW    -- product IDs matching one of 11 broader parent-department
//             keyword sets (Flooring, Outdoor Power Equipment, Plumbing,
//             Tools, Paint, Automotive, Storage & Organization,
//             Cleaning, Flooring Supplies, Lawn & Garden Chemicals,
//             Outdoor Lighting & Decor), minus anything already HIGH or
//             MEDIUM. Built and cached same as always, but
//             scripts/sku-check.mjs no longer checks LOW at all --
//             2026-12-10's coverage math showed even MEDIUM alone can't
//             be meaningfully cycled at $0.60/night, so LOW (10x
//             larger) would just dilute the budget to nothing. Kept
//             cached here for whenever that changes (a bigger budget, or
//             a future one-off manual sweep).
import { writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadJson } from './clearance-store.mjs';
import { loadWatchlist } from './watchlist.mjs';
import { loadExcludeMatcher } from './exclude-filter.mjs';

const DATA_DIR = path.join(import.meta.dirname, '..', 'data');
export const SKU_LIST_FILE = path.join(DATA_DIR, 'sku-list.json');
const CLEARANCE_FILE = path.join(DATA_DIR, 'clearance.json');

const SITEMAP_REFRESH_DAYS = 30;
const SHARD_COUNT = 97; // verified live 2026-12-08, see docs/scale-plan.md
const SHARD_PAUSE_MS = 300; // gentle pacing -- not an Apify call, but still homedepot.com traffic
const SHARD_BASE_URL = (i) => `https://www.homedepot.com/sitemap/P/PIPs/PIP/PIP-${i}.xml`;

// MEDIUM: tight, category-specific regexes against the URL slug, Big
// Ticket categories only (see header comment for why Power Tools and
// Outdoor Power Equipment were dropped 2026-12-10). "Flooring" and
// "Tile" deliberately overlap (Tile nests under Flooring on the live
// site too) -- dedup is by itemId via Set, matchedCategories records
// both when both match.
export const MEDIUM_CATEGORIES = [
  { name: 'Flooring', re: /-(tile|flooring|laminate|hardwood|carpet|grout|vinyl-plank)-/i },
  { name: 'Tile', re: /-(tile|mosaic-tile|subway-tile|porcelain-tile|ceramic-tile)-/i },
  { name: 'Lawn Mowers', re: /-(lawn-mower|riding-mower|zero-turn-mower|push-mower|self-propelled-mower|robotic-mower|reel-mower)-/i },
  { name: 'Water Heaters', re: /-(water-heater|tankless-water-heater)-/i },
];

// LOW: each medium category's parent department, mostly reusing
// classify-department.mjs's EXISTING broad bucket regexes (already an
// established part of this codebase's taxonomy) rather than inventing a
// fresh, unverified keyword set. Deliberately broader than MEDIUM's own
// regex for the same department -- that's the point (it's the "and
// everything else" tier).
//
// Expanded 2026-12-10 per actual Scavenger sightings near Greenfield --
// the real finds were mostly cheap, everyday items (grout, spray paint,
// motor oil, trash/recycling bins, degreaser, weed & feed, outdoor
// lanterns), not Big Ticket goods. Added: Paint, Automotive, Storage &
// Organization, Cleaning (no existing bucket for this one --
// hand-written), Flooring Supplies (grout/adhesive specifically, kept
// separate from the main Flooring entry for its own count), Lawn &
// Garden Chemicals, Outdoor Lighting & Decor. All LOW tier (21-day
// cadence) per the request -- promote any of these to MEDIUM later if
// they turn out to matter enough to check weekly instead.
const PARENT_DEPARTMENTS = [
  // NOT bare "rug" -- measured live 2026-12-10: alone it matches ~390k
  // URLs sitewide (same per-color/size catalog explosion as paint, see
  // the Paint entry below), which swamped this department's real size
  // (~90k with everything else combined).
  { name: 'Flooring', slugRe: /-(flooring|hardwood|laminate|vinyl-plank|tile|carpet|underlayment|grout)-/i },
  // NOT bare "outdoor"/"patio" -- measured live 2026-12-10: "outdoor"
  // alone matches ~410k URLs and "patio" ~174k, almost entirely outdoor
  // furniture/decor/rugs/pillows that have nothing to do with power
  // equipment. The specific terms below are what's actually relevant.
  { name: 'Outdoor Power Equipment', slugRe: /-(grill|garden|lawn|mower|trimmer|hose|sprinkler|planter|deck|fence|pressure-washer|leaf-blower|chainsaw)-/i },
  { name: 'Plumbing', slugRe: /-(faucet|pipe|valve|drain|sump-pump|water-heater|showerhead|plumbing|hose-bib)-/i },
  { name: 'Tools', slugRe: /-(drill|driver|screwdriver|wrench|saw|sander|grinder|pliers|hammer|tape-measure|impact-wrench|ratchet|socket)-/i },
  // NOT bare "paint"/"primer"/"stain"/"varnish" -- measured live
  // 2026-12-10: those alone match ~670k URLs sitewide, almost all of it
  // tinted paint-color SKUs (Home Depot gives every color of every
  // BEHR line etc. its own itemId, so "Interior-Paint-Primer" appears in
  // tens of thousands of URLs that are really just color variants).
  // Scavenger's actual find here (HDX spray paint) doesn't have that
  // problem -- compound terms only, so this stays a genuinely small,
  // checkable pool. Tradeoff, stated plainly: this misses a discounted
  // plain can of BEHR/Glidden paint; it won't miss spray paint, caulk,
  // or applicators.
  { name: 'Paint', slugRe: /-(spray-paint|paint-roller|paint-brush|caulk)-/i },
  { name: 'Automotive', slugRe: /-(automotive|tire|motor-oil|synthetic-oil|jumper-cable|wiper-blade|jack-stand|floor-jack|antifreeze|coolant)-/i },
  // NOT bare "storage" -- measured live 2026-12-10: it alone matches
  // ~106k URLs, used as a generic adjective across furniture/sheds/beds
  // far outside this category's intent (bins, totes, trash cans).
  { name: 'Storage & Organization', slugRe: /-(shelf|shelving|bin|organizer|tote|closet|trash-can|recycling-bin|garbage-can)-/i },
  { name: 'Cleaning', slugRe: /-(degreaser|all-purpose-cleaner|disinfectant|detergent|mop|broom|glass-cleaner|bleach|cleaning-wipes|dish-soap)-/i },
  { name: 'Flooring Supplies', slugRe: /-(grout|adhesive|thinset|mastic|flooring-adhesive|tile-adhesive)-/i },
  { name: 'Lawn & Garden Chemicals', slugRe: /-(fertilizer|weed-killer|weed-and-feed|weed-feed|insecticide|herbicide|pesticide|plant-food|grub-control)-/i },
  { name: 'Outdoor Lighting & Decor', slugRe: /-(outdoor-lantern|solar-light|string-lights|landscape-lighting|outdoor-decor|garden-statue|wind-chime|patio-light)-/i },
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

  // Exclude list (data/exclude.json) -- fasteners etc. never enter the
  // HIGH tier, so sku-check.mjs never spends a stock_check call on them.
  // Watchlist entries carry no title, so this can only key off itemIds
  // whose CURRENT clearance.json row is a known match; an itemId that is
  // fastener-tagged but has since dropped off clearance.json (so we have
  // no title to check) isn't caught here -- a smaller, inherent gap given
  // the data model, not something build-sku-list.mjs can see around.
  const isExcludedRow = await loadExcludeMatcher();
  const excludedIds = new Set(
    (clearance.items || []).filter((row) => isExcludedRow(row)).map((row) => String(row.itemId))
  );

  for (const [itemId, entry] of watchlist) {
    if (excludedIds.has(itemId)) continue;
    high.set(itemId, { isBigTicket: entry.isBigTicket === true });
  }
  for (const row of clearance.items || []) {
    const id = String(row.itemId);
    if (excludedIds.has(id)) continue;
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

  // Per-category breakdown within each tier, for visibility -- an item
  // matching multiple categories (e.g. Flooring + Tile) counts toward
  // each one it matched, so these can sum to more than the tier total.
  const countsByCategory = { medium: {}, low: {} };
  for (const cat of MEDIUM_CATEGORIES) {
    countsByCategory.medium[cat.name] = items.filter((it) => it.priority === 'medium' && it.matchedCategories.includes(cat.name)).length;
  }
  for (const dept of PARENT_DEPARTMENTS) {
    countsByCategory.low[dept.name] = items.filter((it) => it.priority === 'low' && it.matchedCategories.includes(dept.name)).length;
  }

  const payload = {
    generatedAt: new Date().toISOString(),
    sitemapCrawledAt,
    shardCount: SHARD_COUNT,
    counts,
    countsByCategory,
    items,
  };

  await mkdir(DATA_DIR, { recursive: true });
  await writeFile(SKU_LIST_FILE, JSON.stringify(payload, null, 2));
  console.log(`\ndata/sku-list.json written: ${items.length} total (${counts.high} high, ${counts.medium} medium, ${counts.low} low).`);
  console.log('By category (medium):', countsByCategory.medium);
  console.log('By category (low):', countsByCategory.low);
  return payload;
}

async function main() {
  const force = process.env.FORCE_REFRESH === 'true';
  await ensureSkuList({ force });
}

// process.argv[1] is a native OS path (backslashes on Windows);
// import.meta.url is always a forward-slash file:// URL, so comparing
// them directly (as a naive `file://${argv[1]}` build would) silently
// fails on Windows and this guard never runs. fileURLToPath() converts
// the URL to the same native format argv[1] is already in.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
