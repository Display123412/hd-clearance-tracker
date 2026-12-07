# HD Clearance Tracker

Scan of Home Depot clearance across Indiana (easy to extend to other
states), using the [`s_actors/home-depot-scraper`](https://apify.com/s_actors/home-depot-scraper)
Apify actor. Results land in a mobile-friendly dashboard published with
GitHub Pages.

## How it works

1. **`scripts/build-stores.mjs`** — finds every Home Depot in the target
   state(s) by running the actor's `stores` mode from several ZIPs spread
   across the state, dedupes by `storeId`, and tags each store's straight-line
   distance from Greenfield, IN 46140 (via free ZIP-centroid lookups, since
   the actor's own distance field is relative to whatever ZIP you searched
   from). Writes `data/stores.json`.
2. **`scripts/scan-clearance.mjs`** — runs the actor's `search` mode, per
   store-batch, against the single sitewide **In-Store Clearance** URL
   (`SITEWIDE_CLEARANCE_URL` in `scripts/categories.mjs`), which covers every
   Home Depot department in one call, with `onlyClearance: true` and a
   minimum discount filter. If a batch's result count ever comes back at or
   over the actor's per-call cap (`max_products_per_search`, capped at 744),
   it automatically re-scans that same store batch department-by-department
   using the fallback list in `scripts/categories.mjs` instead, so nothing
   gets silently cut off. Merges results into `data/clearance.json` and saves
   a dated snapshot in `data/history/`. Also drops any previously-tracked
   item whose store was covered by this run but didn't come back (no longer
   on clearance), and flags a "price dropped" badge when an item's clearance
   price is lower than the last scan.
3. **`.github/workflows/scan.yml`** — runs the clearance scan every other day
   at 6am Eastern or on demand (Actions tab → *Run workflow*), then commits
   the updated JSON back to the repo so the dashboard picks it up. Store
   discovery (`build-stores.mjs`) does **not** run automatically — it reuses
   the committed `data/stores.json` every time, since a full discovery pass
   takes ~15-20 min. Rebuild it manually: check `rebuild_stores` when
   triggering the workflow (do this occasionally, e.g. monthly, to catch
   store openings/closings).
4. **`scripts/stock-check.mjs`** / **`.github/workflows/stock-check.yml`** —
   ground-truth diagnostic: checks specific item IDs at a specific store with
   `stock_check` mode, so you can confirm the actor actually sees in-store
   clearance pricing (vs. only the online list price) before trusting a full
   scan.
5. **`index.html`** — static dashboard that fetches `data/clearance.json`
   client-side. No build step; GitHub Pages serves it directly from `main`.

## One-time setup

**Add your Apify token as a secret** — do this yourself in a terminal so the
token never passes through chat:

```powershell
gh secret set APIFY_TOKEN --repo <your-github-username>/hd-clearance-tracker
```

It will prompt for the value; paste your Apify token there. (Or add it via
**Settings → Secrets and variables → Actions** in the GitHub UI.)

## Running a scan

- **Scheduled**: two schedules, both 6am Eastern (GitHub Actions cron
  doesn't shift for daylight saving, so that's 6am EST / 7am EDT):
  - **Monday-Saturday**: the default local scope (8 stores within 40mi of
    Greenfield) -- ~$0.09, under 3 minutes.
  - **Sunday**: all 24 Indiana stores (`radius_miles: all`), once a week.
  The workflow picks the scope automatically based on which cron string
  triggered the run -- no separate workflow file needed.
- **Manual**: Actions tab → *Clearance Scan* → *Run workflow*. Inputs:
  - `states` — comma-separated, e.g. `IN` (only IN is configured so far)
  - `radius_miles` — only include stores within this many miles of
    Greenfield (**default 40**). Type `all` to scan every store in the
    selected state(s) instead (the Sunday schedule already does this
    automatically; this input is for a manual run).
  - `store_batch_size` — max stores per actor call within one batch
    (default 10, run one batch at a time, never in parallel)
  - `actor_timeout_secs` — explicit per-batch Apify run timeout in seconds
    (default 900 = 15 min), so a stuck batch fails fast and cheap instead of
    silently running into the actor's own ~60-minute default
  - `test_mode` — **check this for a cheap first run**: only the N closest
    stores (see `test_store_count`), sitewide URL only
  - `test_store_count` — in test mode, how many of the closest stores to
    scan (default 5; pass `1` to test Greenfield only)
  - `max_products_per_search` — per store-batch per scan (actor cap: 744,
    default 500)
  - `min_discount_percent` — minimum % off to keep (default 60)
  - `rebuild_stores` — **check this to refresh `data/stores.json`** (off by
    default; the scan otherwise reuses whatever's already committed)

The scan runs one actor call per store-batch (sitewide URL, every
department at once), in sequence (never in parallel, to avoid rate limits),
and reports each batch's real Apify cost (`usageTotalUsd`) plus a summary
of pages scanned, total cost, and a by-store/by-department breakdown of
qualifying items.

### Ground-truth check (stock_check mode)

Actions tab → *Stock Check (diagnostic)* → *Run workflow*. Give it specific
item IDs (or product URLs) and a ZIP; it reports `price`, `regularPrice`,
`clearancePrice`, `isClearance`, `discountPercent`, and `storeQuantity` for
each at the nearest store(s) — useful for confirming the actor sees real
in-store clearance pricing for an item you already know the in-store price of.

## Markdown flags

- Price ends in **.03** → `FINAL MARKDOWN, may go to penny`
- Price ends in **.06** → `first markdown`
- Price is **$0.01** → `PENNY`

## Adding another state

Add seed ZIPs spread across it in `scripts/states.mjs`:

```js
OH: { label: 'Ohio', seedZips: ['43215', '44113', '45202', ...] },
```

Then pass `states: IN,OH` on a manual run (or edit the workflow's default).

## Clearance coverage

Every scan uses a single URL — Home Depot's sitewide **In-Store Clearance**
facet on top of **Special Values** (`SITEWIDE_CLEARANCE_URL` in
`scripts/categories.mjs`) — which covers every department (Tools, Hardware,
Plumbing, Electrical, Appliances, Bath, Lighting, Decor, ...) in one call,
instead of the much larger Special Values catch-all (special buys, bundles,
etc.) that the actor would otherwise have to crawl in full just to find the
clearance-flagged items.

`CLEARANCE_CATEGORIES` in the same file is a per-department fallback list
(14 of Home Depot's ~25 departments so far), used automatically only if a
store-batch's sitewide result count ever comes back at or over the actor's
744-result cap — each department is scanned on its own instead, since its
own result count is far smaller. If a single department itself ever hits
that cap for a store batch, the scan logs a warning instead of guessing;
going a level deeper (a department's subcategory URLs) isn't something this
pipeline can discover on its own, so that needs a manual follow-up.

## Local testing

```powershell
$env:APIFY_TOKEN = "<paste token here, not into a file you'll commit>"
node scripts/build-stores.mjs
$env:TEST_MODE = "true"
node scripts/scan-clearance.mjs
```

`data/` is tracked in git — commit the results if you want them to stick
without waiting for the next workflow run.
