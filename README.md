# HD Clearance Tracker

Weekly scan of Home Depot clearance across Indiana (easy to extend to other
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
2. **`scripts/scan-clearance.mjs`** — runs the actor's `search` mode across
   the clearance-focused category pages (`scripts/categories.mjs`) for the
   selected stores, with `onlyClearance: true` and a minimum discount filter.
   Merges results into `data/clearance.json` and saves a dated snapshot in
   `data/history/`.
3. **`.github/workflows/scan.yml`** — runs the clearance scan on a weekly
   schedule (Sunday 5am Eastern) or on demand (Actions tab → *Run workflow*),
   then commits the updated JSON back to the repo so the dashboard picks it
   up. Store discovery (`build-stores.mjs`) does **not** run automatically —
   it reuses the committed `data/stores.json` every time, since a full
   discovery pass takes ~15-20 min. Rebuild it manually: check `rebuild_stores`
   when triggering the workflow (do this occasionally, e.g. monthly, to catch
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

- **Scheduled**: every Sunday 5am Eastern automatically.
- **Manual**: Actions tab → *Clearance Scan* → *Run workflow*. Inputs:
  - `states` — comma-separated, e.g. `IN` (only IN is configured so far)
  - `radius_miles` — only include stores within this many miles of
    Greenfield (**default 40**). Type `all` to scan every store in the
    selected state(s) instead — a deliberate manual choice, not the default.
  - `store_batch_size` — max stores per actor call within one category
    (default 10, run one batch at a time, never in parallel)
  - `actor_timeout_secs` — explicit per-batch Apify run timeout in seconds
    (default 900 = 15 min), so a stuck batch fails fast and cheap instead of
    silently running into the actor's own ~60-minute default
  - `test_mode` — **check this for a cheap first run**: only the 5 closest
    stores and 1 category (Tools), capped at 30 products
  - `max_products_per_search` — per category per scan (actor cap: 744, default 500)
  - `min_discount_percent` — minimum % off to keep (default 60)
  - `rebuild_stores` — **check this to refresh `data/stores.json`** (off by
    default; the scan otherwise reuses whatever's already committed)

The scan runs one actor call per category per store-batch, in sequence
(never in parallel, to avoid rate limits), and reports each batch's real
Apify cost (`usageTotalUsd`) plus a summary of pages scanned, total cost,
and a by-store/by-category breakdown of qualifying items.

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

## Clearance categories scanned

Tools, Outdoor Power Equipment, Hardware, Plumbing, Electrical, Automotive,
Storage & Organization, and Lighting & Ceiling Fans — each department's
"Special Values" page with the **In-Store Clearance** facet applied
(`scripts/categories.mjs`), so every page scanned is already clearance-only
instead of the much larger Special Values catch-all (special buys, bundles,
etc.) that the actor would otherwise have to crawl in full just to find the
clearance-flagged items. Add or remove entries there to change coverage.

## Local testing

```powershell
$env:APIFY_TOKEN = "<paste token here, not into a file you'll commit>"
node scripts/build-stores.mjs
$env:TEST_MODE = "true"
node scripts/scan-clearance.mjs
```

`data/` is tracked in git — commit the results if you want them to stick
without waiting for the next workflow run.
