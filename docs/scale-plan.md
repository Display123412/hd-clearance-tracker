# Scale plan: from an Indiana tracker to a subscribable, any-store product

Status: **plan only** — nothing in this doc is built. Step 1 (method test) runs after
tomorrow's scheduled scan confirms Home Depot isn't blocking us; the product/backend
design (Step 2+) does not start until the method test has a winner.

Goal (stated 2026-12-08): eventually this should be a product other people subscribe
to, covering any Home Depot store a subscriber picks — not a fixed Indiana radius on a
cron. Greenfield/Flooring is the first test, to pick the right scraping method before
anything is built around it.

---

## Step 0 — benchmark decisive test (run before Step 1)

Added 2026-12-08, ahead of Method A/B: a faster, more targeted question than either
method test. This session's own diagnosis (see the main dashboard work this session)
found that none of the 14 Scavenger-benchmark store SKUs show their deep in-store
clearance price anywhere on Home Depot's **public website** — not the clearance facet,
not general search, not even a product page's own "Check Nearby Stores" panel. But
that's the *website*. The Apify actor's `stock_check` mode hits a different endpoint
than the website's own search/PDP rendering, and it already proved this session that it
can see clearance prices the website hides (the Ryobi brush: `stock_check` returned its
real in-store clearance price even though the public PDP didn't show one).

So before trusting either method test's results, find out directly: does `stock_check`
see these 14 items' real clearance prices at the exact stores Scavenger listed them at?

- **If yes** (stock_check returns `clearancePrice`/`isClearance` matching or close to
  Scavenger's prices): the website gap stops mattering entirely. The fix for the
  benchmark misses isn't a smarter facet search — it's a big enough SKU list fed into
  `stock_check`. **This makes Method B (sitemap-sourced SKU list + stock_check) the
  main plan**, not just one of two options to compare — Method A's facet-free search is
  still worth running for comparison, but Method B's approach is very likely the actual
  path forward regardless of which one "wins" on raw item count.
- **If no** (stock_check returns only the regular/online price, same as the website):
  Scavenger's own data source isn't reachable through this actor at all, through either
  method. The next thing worth investigating is whatever the **Home Depot mobile app**
  uses when a customer scans a barcode in-store — that's a different, in-store-only API
  surface (likely tied to store-level POS/inventory data, not the public catalog
  service), and genuinely reverse-engineering it is a materially bigger, riskier
  undertaking than anything in this plan (mobile API traffic inspection, no public
  schema, probably store-network-scoped) — worth a short separate research spike before
  committing to it, not something to fold into Method A/B's scope.

The 14 items' store SKUs were hand-resolved to Home Depot's own Internet # (item ID) via
live PDP lookups 2026-12-08 (not guessed), and grouped by the store(s) Scavenger
reported each at. `scripts/stock-check-benchmark.mjs` (staged, not yet run) calls
`stock_check` once per distinct store (8 calls, ~20 item/store checks total, each
store's own zip + `maxStores: 1` to pin the check to exactly that store — `stock_check`
takes `zipCode`+`maxStores`, not `storeIds`, which is `search`-mode-only) and reports
each item's `price`, `clearancePrice`, `isClearance`, and `storeQuantity` side by side
with Scavenger's reported price, plus a verdict line.

One open item from the live lookups: 13 of 14 item IDs were confirmed cleanly (an exact
"Store SKU #" match on the resulting PDP); the 14th (Rubbermaid swing-top can) hit
repeated HTTP 403s on the direct `/s/{sku}` URL specifically, while the homepage and
every other lookup loaded normally throughout, including immediately before and after —
worked fine going through the on-site search box instead. Read as a flaky,
query-specific glitch rather than a renewed sitewide block, but worth a quick recheck
before trusting it push-button.

---

## Step 1 — method test (Greenfield, Flooring only)

**Gate: do not run until (a) tomorrow's scheduled scan has completed and (b) its
`data/scan-status.json` shows `blocked: false` for `daily-scan`.** Running this while
Home Depot is actively soft-blocking us would just burn Apify cost confirming the same
block twice.

Both methods are scoped to one department (Flooring) at one store (Greenfield, IN —
`storeId 2026`) so the test itself stays cheap (well under $1) regardless of which
method wins.

### Method A — broad category search, no clearance facet

Calls the actor in `search` mode against every Flooring subcategory URL (not just the
sitewide clearance facet), with `onlyClearance: false` dropped in favor of trusting
`onlyClearance: true` at the actor level this one time (specifically to test whether
the actor's own flag disagrees with ours — see the SUMMARY line in
`scan-clearance.mjs` about items the old `isClearance`-required filter would have
dropped), `minDiscountPercent: 30`, split across calls so no single call's result count
approaches the 744 cap.

Flooring's subcategories were hand-enumerated live 2026-12-08 the same way Riding Lawn
Mowers was found under Outdoor Power Equipment this session (breadcrumb + subcategory
panel, not assumed) — **9 subcategories**, hardcoded with their URLs into
`scripts/method-test-a.mjs` (staged, not yet run): Vinyl Flooring, Tile, Laminate
Flooring, Hardwood Flooring, Hybrid Resilient Flooring, Carpet, Gym Flooring, Garage
Flooring, and **Flooring Supplies** — the 9th one, not shown in the main swatch panel
(found lower on the page via a targeted search), and the one that matters most: it
nests Grout, exactly the department the Polyblend grout SKU from the Scavenger
benchmark (below) lives under.

### Method B — sitemap crawl + stock_check

Verified live 2026-12-08 (`robots.txt` → `Sitemap: https://www.homedepot.com/sitemap/main.xml`,
a sitemap index fanning out to `sitemap/P/PIPs.xml` for product pages, which itself
fans out to **97 shards** (`PIP-0.xml` … `PIP-96.xml`), each ~45,000 URLs (~8.8MB) —
roughly **4.3 million product URLs sitewide**. Critically: these shards are **flat and
unordered** (rugs next to paint next to grout, no per-department sitemap, no category
hint beyond the URL slug itself) and carry no metadata but `<lastmod>` — so "Flooring
product IDs" has to come from a **keyword match against the URL slug** (`tile`,
`flooring`, `laminate`, `hardwood`, `carpet`, `grout`, `vinyl-plank`, etc.), not a clean
category filter. A keyword scan of shard 0 alone matched 1,014 of its 45,000 URLs
(~2.3%) — extrapolated across all 97 shards, roughly **~98,000 candidate URLs**, with a
real false-positive rate (e.g. "tile" also matches roof tile, ceiling tile, bathroom
accessories, not just flooring tile) that a keyword pass alone can't filter out.

Fetching and filtering the sitemap shards themselves costs **no Apify spend** — it's
plain HTTP against homedepot.com, same as the robots.txt/sitemap discovery done this
session — but it is itself a non-trivial footprint (97 requests, ~860MB total) worth
pacing rather than firing in a tight burst, and the 98,000-candidate figure is far too
large to `stock_check` in full for a same-day, sub-$1 test (98,000 checks × $0.001 =
~$98). `scripts/method-test-b.mjs` (staged) therefore caps the candidate list (default
500, configurable) before calling `stock_check` — the test result should be read as "how
good is a capped keyword sample," not "here is all of Flooring via sitemap," and scaling
this method past the test would need either a smarter slug filter or a second
confirmation pass (e.g. cross-checking each candidate's actual department from the
`stock_check` response itself, which does return `department`) before trusting a result
as genuinely Flooring.

Item IDs are extracted from each matching URL's trailing numeric segment, then passed
to the actor in `stock_check` mode with those `productIds` against Greenfield only.

This is the method most likely to surface what this session's benchmark diagnosis
found: items with a real, live in-store clearance price and a visible
"Aisle X, Bay Y" location on their own product page, that never show up in the
`In-Store-Clearance` category facet Method A (and today's production scan) relies on.
`stock_check` hits each item's own product-detail data directly, which is where that
information actually lives.

### What gets reported

For each method: item count found, how many of those are genuinely new vs. what the
current facet scan already has (by `itemId`+`storeId`), wall time, and actual Apify
cost (`usageTotalUsd`, same as every other script in this repo). Whichever method finds
materially more genuine clearance coverage per dollar becomes "the winning method"
referenced everywhere below — until that test runs, every cost figure below that
depends on it is a placeholder, clearly marked.

Scripts are staged at `scripts/method-test-a.mjs` and `scripts/method-test-b.mjs`,
written but **not executed** by this plan. Both merge genuine finds into
`data/clearance.json` via the existing `mergeClearance` helper with `prune: null`
(a partial, single-store/single-department test must never mark anything elsewhere
as stale) so a real discovery during the test isn't thrown away.

---

## Step 1 addendum — real nightly-budget coverage math (2026-12-10)

Method B shipped as `scripts/sku-check.mjs` (the rolling per-item checker), gated on
the Step 0 benchmark passing. The first build used 3 tiers (High/Medium/Low) all
checked nightly under one shared $0.60 cap; a real sitemap crawl (not an estimate —
`scripts/build-sku-list.mjs` run live against homedepot.com's own public sitemap)
showed that pool was wildly too large for that budget:

| Tier | Pool size | At $0.60/night, 8 stores |
|---|---|---|
| High (watchlist + ever-seen-on-clearance) | 262 | fits easily |
| Medium (6 categories incl. Power Tools/OPE) | 93,360 | ~75 items/night → ~3.4 years/cycle |
| Low (parent departments) | 1,840,185 (pre-regex-fix) / 444,687 (post-fix) | ~75 items/night → tens of years/cycle |

Rate used: $0.001/product-at-a-store check, confirmed against Apify's own published
pricing for `s_actors/home-depot-scraper`'s Starter plan (apify.com/s_actors/home-depot-
scraper/pricing) — Starter is **not** discounted versus Free for this event type ($1.00
per 1,000 either way); only Scale ($0.90/1,000, $199/mo) and Business ($0.80/1,000,
$999/mo) are cheaper, both far above this project's budget.

**1st redesign (same day):** split into High + Medium tiers, each with its own store
count and dollar sub-cap. Medium (narrowed to the 4 Big Ticket categories, 80,473 real
items) still came out to a ~6.1-year full-cycle sample even with its own $0.29/night
share — not worth it when `sunday-big-ticket`'s existing weekly search-mode scan
already covers Big Ticket categories directly. If that multi-year cycle is wanted later
anyway, the same trick already used for High — restrict the candidate pool to SKUs that
have actually shown up in a real scan at least once, rather than every sitemap-matched
product in the category — would likely shrink Medium by 1-2 orders of magnitude. Not
built; flagged here as a lever, not taken.

**2nd redesign (same day):** Medium dropped entirely. Every dollar of the nightly
budget goes to High, and the single COST_CAP_USD setting controls the whole thing:

- **Pool:** 262 items (watchlist + ever-seen-on-clearance + the sian.agency fallback,
  which previously didn't feed the watchlist — now fixed in
  `scripts/fallback-scan-store.mjs`).
- **Store count is chosen dynamically, once per run** (the actor's `maxStores` applies
  to the whole batch, not per item): guarantee `STORE_COUNT_MIN` (3 — Greenfield + 2
  closest) coverage of the due list first, trimming item count if even that overflows
  budget; if the due list is small enough that 3-store coverage leaves room to spare,
  widen to the largest store count up to `STORE_COUNT_MAX` (8, the full local set) that
  still covers every due item within budget. More geographic reach for the same SKUs
  on a quiet night, rather than checking more SKUs at only 3 stores.
- **Cadence:** 3 days. 262 items / 3 days ≈ 88 due/night.
- **Budget:** `COST_CAP_USD`, one setting, default **$0.25/night** (~$7.61/month at
  30.44 nights/month) — chosen because the existing scans already run ~$11/month, and
  $11 + $7.61 ≈ $18.6 fits under the $19/month Apify Starter plan. At $0.25 and 3
  stores: `floor(0.25 / (0.001×3))` = 83 items/night — just under the ~88/night the
  3-day cadence implies, a small self-correcting backlog (most-overdue-first sorting
  means it never grows unbounded). Raising `COST_CAP_USD` (and the Apify plan limit)
  later immediately both tightens the cadence and starts widening past 3 stores on
  quiet nights — no code change needed, just the one number.
- **Medium and Low** — still built and cached (`data/sku-list.json`, not committed to
  git — see its `.gitignore` entry) by `build-sku-list.mjs` for whenever there's budget
  or a reason to use them again; `sku-check.mjs` just never reads past High now.

The dashboard's "Projected this month" line (`assets/app.js`) shows this live, broken
down by job, using each job's real trailing-30-day spend scaled to a month -- except
`sku-check` itself, which has no history yet, so it falls back to
`COST_CAP_USD × 30.44` until real data accumulates.

---

## Step 2a — cost to scale the *current* method (sitewide facet + Big Ticket)

Real, billed numbers from this repo's own `data/cost-log.json`, not estimates:

| Run | Stores | Actual cost | $/store |
|---|---|---|---|
| Daily local scan (2026-12-07) | ~9 | $1.015 | $0.113 |
| Sunday all-Indiana scan (2026-12-07) | 24 | $2.812 | $0.117 |

Both land at **~$0.115/store** for a full-department sweep (sitewide clearance facet +
the 5 Big Ticket category URLs). That figure is the basis for the table below.

| Coverage | Daily cadence | Weekly cadence |
|---|---|---|
| 1 store | $0.12/day → **~$3.45/mo** | $0.12/wk → **~$0.50/mo** |
| 25 stores | $2.88/day → **~$86/mo** | $2.88/wk → **~$12/mo** |
| 200 stores | $23/day → **~$690/mo** | $23/wk → **~$99/mo** |

This is Apify spend only — it doesn't include GitHub Actions minutes (free tier covers
this comfortably at this volume) or engineering time. At 200 stores, daily cadence
blows well past a hobby budget; weekly is the only daily/weekly option that stays
cheap at that scale with this method. This is exactly why Step 2c (tiered refresh,
scoped to subscribed stores only) matters more than brute-force "scan everything daily."

---

## Step 2b — running our own scraper instead of Apify

**Per-1,000 store-SKU checks, current method (Apify, for comparison):**
`stock_check` mode bills `$0.001` per product-at-a-store check (confirmed in
`scripts/pricing.mjs` and matches the real $0.953 / 953-checks watchlist-check run) —
**~$1.00 per 1,000 checks**, plus a trivial per-run flat fee ($0.001/run).

**Self-built scraper, residential proxies:**

Residential proxy pricing is genuinely all over the map right now and quoted figures
conflict between vendors' own marketing and independent comparisons — treat these as
rough planning bands, not quotes:

- Bright Data: ~$2.50-$8.40/GB depending on volume tier and which page you believe.
- Oxylabs: ~$6-$8/GB.
- Smartproxy/Decodo: ~$2-$4.50/GB, generally the cheapest of the three.
- Broad market range across providers: $1-$15/GB, falling sharply at volume (one
  Bright Data tier drops to ~$3.30/GB at 10TB/mo).

([DEV Community price comparison](https://dev.to/ethan_walker995/cheapest-residential-proxy-providers-in-2026-price-per-gb-comparison-38g3),
[Proxidize](https://proxidize.com/blog/residential-proxy-pricing/),
[AIMultiple](https://research.aimultiple.com/proxy-pricing))

The number that actually matters is **bandwidth per check**, and it depends entirely
on *how* we scrape — this is the real fork in the road, more than proxy vendor choice:

| Approach | Est. data/check | Cost/1,000 checks @ $5/GB | Notes |
|---|---|---|---|
| Full headless-browser render (Playwright/Puppeteer, like a real visit) | 2-5 MB | **~$10-$25** | Needed if the real price/stock/aisle data is only in client-rendered JS, which our own manual checks this session suggest it is (the "Aisle X, Bay Y" line loads into the page, isn't in the raw HTML `curl` would see) |
| Lightweight direct API call (replicate whatever internal endpoint the rendered page itself calls) | 20-100 KB | **~$0.10-$0.50** | Only works if that endpoint is found, is stable, and doesn't require a browser-grade session/fingerprint; this is reverse-engineering, not scraping a documented API |

**The honest conclusion:** a naive "just run Playwright behind residential proxies"
scraper is likely **more expensive per check than Apify**, not less — Apify's actor
author has presumably already done the harder, cheaper work of finding the lightweight
path (or has volume pricing with their own proxy vendor we can't match at our scale).
The only scenario where self-hosting clearly wins on cost is finding and maintaining
that lightweight internal endpoint ourselves — which is extra engineering, carries real
risk of silently breaking whenever Home Depot changes it, and is exactly the kind of
reverse-engineered, undocumented dependency this project has so far deliberately
avoided by paying for a maintained actor instead.

**Build cost, not just run cost:** a self-hosted scraper means we own proxy rotation,
retry/backoff logic, CAPTCHA/anti-bot handling, parsing that breaks on every site
redesign, and monitoring/alerting for all of it — work this project currently gets for
free from the actor's maintainer. Realistically several weeks of initial build plus
ongoing maintenance, against an Apify bill that (Step 2a) is $12-$99/month at real
product scale.

**Block risk:** this project's own Home Depot block this week happened *using* a
third-party actor that already does IP rotation/anti-detection work. A self-run
residential-proxy scraper hitting the same site at meaningfully higher volume (to cover
many subscribers' stores) is a larger, more identifiable footprint, not a smaller one,
unless it reimplements the same anti-detection sophistication from scratch. Net: higher
engineering cost, higher maintenance burden, and *higher* block risk than the status
quo, for an uncertain cost win that depends on finding an internal API. **Recommendation:
stay on Apify for now; revisit only if Method A/B's winner still leaves real gaps (like
aisle/bay) that justify the extra risk for a specific, narrow piece (e.g., a
PDP-only fetch for aisle/bay, not full category crawling).**

---

## Step 2c — "scan only stores with subscribers," tiered refresh

The current system already has the shape of this in miniature: a full facet sweep
(expensive, comprehensive) on a slow cadence, plus `stock_check` refreshes of
already-known SKUs (cheap, targeted) on a faster cadence. Scaled to a subscriber base:

- **Daily, cheap:** `stock_check` every SKU already known to be near a subscribed
  store (from any prior full sweep or any user's watchlist) — $0.001/check, so even
  5,000 known SKUs across every subscribed store is **~$5/day** flat, independent of
  how many *stores* that spans.
- **Weekly, comprehensive:** the full sitewide-facet + Big Ticket sweep (Step 2a's
  ~$0.115/store), but only for stores that currently have at least one subscriber
  within range — not a fixed state's worth of stores. This is what actually finds
  *new* SKUs the daily pass doesn't know to look for yet.

This is strictly a scoping change (subscribed stores instead of "all of Indiana"), not
a new mechanism — `scan-clearance.mjs` and `watchlist-check.mjs` already implement both
halves; they'd need their store list driven by an actual subscriber-store table instead
of `data/stores.json` filtered by a radius constant.

---

## Step 2d — the actual product: on-demand, ZIP-based refreshes

*(Added 2026-12-08: this supersedes the "scan a fixed set of subscribed stores on a
cron" framing above with an on-demand model — kept Step 2c above because its
daily/weekly cadence split is still the right shape, just triggered per-ZIP instead of
running for every subscribed store on a timer.)*

### Product flow

1. User enters a ZIP code.
2. Backend resolves the nearest 5-8 Home Depot stores within 25-40 miles (this repo's
   own `scripts/geo.mjs` + `data/stores.json` distance logic, already built and
   already proven at exactly this kind of radius filtering).
3. Those stores get scanned (full sitewide-facet + Big Ticket sweep, per store).
4. Results are saved under a unique scan ID and served as their own page — the
   existing dashboard (`index.html`/`assets/app.js`/`assets/style.css`) is the
   template, parameterized to load `data/scans/{scanId}.json` instead of the single
   global `data/clearance.json` it reads today. That page's URL is the "shareable
   link."
5. Each user gets **3 refreshes/week**, tracked per user (not per ZIP — a user who
   requests 3 different ZIPs in a week has used all 3, same as requesting one ZIP three
   times).

### Per-store 24-hour cache, and whether a cache hit spends a refresh

**Decision: a cache hit does *not* spend a refresh.** Reasoning:

- A cache hit costs the business nothing (no new Apify run), so there's no cost reason
  to ration it the way a real scan needs to be rationed.
- If a cache hit *did* spend a refresh, a user whose ZIP overlaps another recent
  requester's stores would be charged a refresh for data they didn't actually cause to
  be collected — that reads as a bait-and-switch against "3 refreshes," not a limit.
- The thing actually worth rationing is **new Apify spend**, which only happens on a
  cache miss. Scoping the quota to that is both more defensible to a paying user and
  the only version that tracks real cost.
- Practical effect: a dense metro ZIP with many subscribers converges toward "the
  stores there are essentially always warm," so those users' refreshes almost never
  cost anything *and* almost never feel wasted — the system gets more efficient exactly
  as it gets more users, instead of less.

Mechanically: on a refresh request, check each of the 5-8 resolved stores' last-scanned
timestamp. Stores scanned &lt;24h ago reuse that store's existing result rows; only
stores scanned ≥24h ago (or never) trigger a new per-store Apify call. The response is
a freshly-assembled page combining cached and newly-scanned stores — the user never
sees the seam. Quota only decrements if at least one store in the batch was a genuine
cache miss (i.e., this request caused real new spend); an all-cache-hit request re-serves
the existing scan ID instead of minting a new one and the result page should say when
each store was actually last checked, not imply everything is brand new.

### Backend sketch

- **Cloudflare Workers** as the API surface: accepts the ZIP, resolves nearest stores,
  checks the requester's Whop subscription status + remaining weekly quota, checks the
  per-store cache table, and either serves a cached/assembled result immediately or
  kicks off new Apify run(s) for the stale stores.
- Apify runs take 60-230+ seconds (this repo's own `apify-client.mjs` already builds in
  a long poll for exactly this reason) — too long for a synchronous Worker response.
  Needs an async pattern: a Durable Object or Cloudflare Queue holds the in-flight
  job, the Worker immediately returns the (already-live) result-page URL in a
  "scanning, updating in ~1-2 min" state, and the page itself polls/refreshes until the
  job completes and writes results.
- **Storage:** Workers KV or D1 for store metadata, user quota, and the per-store
  cache-freshness table; R2 (or D1, at this data volume) for the actual scan result
  JSON the result pages read.
- **Whop** handles signup, login, and billing/subscription-tier state; the Worker
  checks Whop's own API/webhook for "is this user an active subscriber in good
  standing" rather than this project maintaining its own auth system.
- The existing GitHub Actions cron workflows (`scan.yml`, `watchlist-check.yml`,
  `discover.yml`) don't disappear — they're the right shape for Step 2c's
  subscriber-store background refresh; the Worker's on-demand path is specifically for
  "user just typed in a ZIP right now and wants a result," which a cron can't serve
  interactively.

### Cost per refresh

Using **today's method** (sitewide facet + Big Ticket, ~$0.115/store), a 6-store
average refresh (midpoint of 5-8): **~$0.69/refresh** when every store is a genuine
cache miss (cold start / sparse subscriber base). In practice, once there are enough
subscribers that nearby ZIPs' store lists overlap, most stores most refreshes hit are
already warm — real cost per refresh should land well under that as the subscriber base
in any one metro area grows.

Using **whichever method wins Step 1** (TBD): if Method B (sitemap + stock_check) wins
on a $/genuinely-new-item basis, its per-store cost could be meaningfully different
from $0.115 (stock_check is cheaper per call but may need more calls to cover a whole
store's clearance; Method A's broader category search could cost about the same as
today's or more, since it drops the facet's narrowing). **This number gets filled in
after Step 1 runs — it is the main open input to the price calculation below**, not a
rounding error.

### What the subscription needs to cost

Worst case (every user cold, zero cache sharing), 3 refreshes/week:

- Apify: $0.69/refresh × 3/wk × 4.3 wk/mo ≈ **$8.90/user/month**
- Cloudflare Workers: at this volume, a $5/mo paid plan pooled across all users is
  effectively a rounding error per user (&lt;$0.10/user/month at even modest scale);
  D1/R2 storage for scan results is similarly negligible at this data size.
- Whop's own cut: typically a percentage of revenue (check Whop's current fee schedule
  before pricing — not verified live here), so it scales with price, not cost.

Worst-case all-in cost: **~$9-$9.50/user/month**. For a conventional SaaS gross margin
(65-75%, covering Whop's cut and leaving real margin), that implies a price floor
around **$27-$35/month** *if every refresh were a cold cache miss* — which is almost
certainly too pessimistic once there's any real subscriber density in a metro area.

In a "warm" scenario (say, half of refreshes hit cache once there's a modest cluster of
subscribers per metro), the effective Apify cost per user drops toward
**~$4.50/user/month**, which would support a much more competitive **$12-$18/month**
price point at the same margin target.

**Recommendation:** price in the $15-$20/month range at launch — defensible even before
subscriber density builds up (it's above the worst-case-cold floor once Method 1's
result and Whop's fee are both known precisely), with room to either drop the price or
add refreshes per week as the cache-sharing effect kicks in with real subscriber volume.
Treat this as a starting hypothesis to revisit once Step 1 has a real per-store cost
number, not a final number.

---

## Open items before any of this gets built

1. Step 1's actual result (cost, coverage, and whether Method B's richer per-item data —
   aisle/bay included — justifies its different cost shape over Method A).
2. Whop's actual current fee schedule (not estimated here).
3. Real nearest-store-count distribution across plausible subscriber ZIPs nationwide —
   this doc assumes a clean 5-8 stores/25-40mi band; dense metros will have more options
   inside 25mi, rural ZIPs may need the full 40mi to reach even 5.
4. Whether "every department" (this doc's Step 2a numbers) is even the right default
   scope for a subscriber's result page, vs. letting them pick departments the way the
   existing dashboard's filters already do.
