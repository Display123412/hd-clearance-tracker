(function () {
  const els = {
    lastUpdated: document.getElementById('lastUpdated'),
    search: document.getElementById('fSearch'),
    department: document.getElementById('fDepartment'),
    state: document.getElementById('fState'),
    store: document.getElementById('fStore'),
    distance: document.getElementById('fDistance'),
    minDiscount: document.getElementById('fMinDiscount'),
    finalOnly: document.getElementById('fFinalOnly'),
    pennyOnly: document.getElementById('fPennyOnly'),
    showOOS: document.getElementById('fShowOOS'),
    bigTicketOnly: document.getElementById('fBigTicketOnly'),
    sortBy: document.getElementById('sortBy'),
    grid: document.getElementById('grid'),
    resultCount: document.getElementById('resultCount'),
    emptyMsg: document.getElementById('emptyMsg'),
    loadError: document.getElementById('loadError'),
    sortTabs: document.getElementById('sortTabs'),
    staleSection: document.getElementById('staleSection'),
    staleGrid: document.getElementById('staleGrid'),
    staleCount: document.getElementById('staleCount'),
    budget: document.getElementById('budget'),
    budgetAmount: document.getElementById('budgetAmount'),
    budgetBarFill: document.getElementById('budgetBarFill'),
    budgetNote: document.getElementById('budgetNote'),
    budgetProjection: document.getElementById('budgetProjection'),
    budgetProjectedAmount: document.getElementById('budgetProjectedAmount'),
    budgetProjectedNote: document.getElementById('budgetProjectedNote'),
    scanBlockedBanner: document.getElementById('scanBlockedBanner'),
    benchmarkBanner: document.getElementById('benchmarkBanner'),
    coverage: document.getElementById('coverage'),
    coverageTable: document.getElementById('coverageTable'),
    discoveryStat: document.getElementById('discoveryStat'),
    discoveryDetail: document.getElementById('discoveryDetail'),
    discoveryTable: document.getElementById('discoveryTable'),
    starredCount: document.getElementById('starredCount'),
    starredList: document.getElementById('starredList'),
    btnExportStarred: document.getElementById('btnExportStarred'),
    btnCopyStarred: document.getElementById('btnCopyStarred'),
  };

  let items = [];
  let resaleEstimates = {}; // keyed by upc, then storeSku -- see loadResaleEstimates()

  // Starred items (for the ntfy phone-alert checker -- see
  // scripts/check-alerts.mjs). Kept in localStorage for live star/unstar
  // on the dashboard; the checker itself reads data/starred.json, which
  // this page can only ever propose an updated copy of (GitHub Pages is
  // static) -- export + commit is how a star here reaches the checker.
  const STARRED_KEY = 'hd-starred-v1';

  function loadStarred() {
    try {
      const raw = localStorage.getItem(STARRED_KEY);
      const parsed = raw ? JSON.parse(raw) : { items: [] };
      if (!Array.isArray(parsed.items)) parsed.items = [];
      return parsed;
    } catch {
      return { items: [] };
    }
  }

  function saveStarred(starred) {
    localStorage.setItem(STARRED_KEY, JSON.stringify(starred));
  }

  let starred = loadStarred();

  function starKeyFor(it) {
    return it.storeSku || it.itemId || it.upc || null;
  }

  function isStarred(key) {
    return starred.items.some((s) => s.key === key);
  }

  function toggleStar(it) {
    const key = starKeyFor(it);
    if (!key) return;
    const idx = starred.items.findIndex((s) => s.key === key);
    if (idx >= 0) {
      starred.items.splice(idx, 1);
    } else {
      starred.items.push({
        key,
        label: it.title || key,
        priceDropAlert: true,
        pennyAlert: true,
        lowStockThreshold: 2,
        addedAt: new Date().toISOString(),
      });
    }
    saveStarred(starred);
    renderStarredPanel();
    render();
  }

  function renderStarredPanel() {
    els.starredCount.textContent = starred.items.length ? `(${starred.items.length})` : '';
    els.starredList.innerHTML = starred.items.length
      ? starred.items
          .map(
            (s) => `
        <div class="starred-row">
          <span>${esc(s.label)}</span>
          <span class="starred-row-opts">
            <button type="button" class="btn-link danger" data-unstar="${esc(s.key)}">Remove</button>
          </span>
        </div>`
          )
          .join('')
      : '<p class="inv-no-sales">Nothing starred yet -- click the ☆ on any card.</p>';
  }

  els.starredList.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-unstar]');
    if (!btn) return;
    starred.items = starred.items.filter((s) => s.key !== btn.dataset.unstar);
    saveStarred(starred);
    renderStarredPanel();
    render();
  });

  function starredExportJson() {
    return JSON.stringify({ items: starred.items }, null, 2);
  }

  els.btnExportStarred.addEventListener('click', () => {
    const blob = new Blob([starredExportJson()], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'starred.json';
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  });

  els.btnCopyStarred.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(starredExportJson());
      els.btnCopyStarred.textContent = 'Copied!';
      setTimeout(() => (els.btnCopyStarred.textContent = 'Copy JSON'), 1500);
    } catch {
      alert('Clipboard access was blocked -- use Download instead.');
    }
  });

  function fmtMoney(n) {
    return n == null ? '—' : `$${Number(n).toFixed(2)}`;
  }

  // Derived client-side as a fallback (regularPrice/clearancePrice are
  // already on every item regardless of when it was scanned) so pre-
  // existing data shows "$ saved" immediately, without waiting for the
  // backend's own persisted dollarSaved field (scripts/scan-clearance.mjs,
  // scripts/watchlist-check.mjs) to reach it on a future rescan.
  function dollarSaved(it) {
    if (it.dollarSaved != null) return it.dollarSaved;
    const clearancePrice = it.clearancePrice ?? it.price;
    if (it.regularPrice == null || clearancePrice == null) return null;
    return Math.round((it.regularPrice - clearancePrice) * 100) / 100;
  }

  // An item not reconfirmed by any scan in this many days or more is
  // split into the "Unavailable / stale" section at the bottom instead
  // of the main grid -- it may just be gone, but we haven't re-checked.
  const STALE_DAYS = 7;
  const MS_PER_DAY = 24 * 60 * 60 * 1000;

  function daysAgo(isoDate) {
    if (!isoDate) return null;
    const diff = Date.now() - new Date(isoDate).getTime();
    if (!Number.isFinite(diff)) return null;
    return Math.max(0, Math.floor(diff / MS_PER_DAY));
  }

  // No checkedAt at all is treated as stale (never positively reconfirmed),
  // same as an item that's aged past STALE_DAYS.
  function isStale(it) {
    const d = daysAgo(it.checkedAt);
    return d == null || d >= STALE_DAYS;
  }

  function verifiedLabel(it) {
    const d = daysAgo(it.checkedAt);
    if (d == null) return 'Verified: unknown';
    if (d === 0) return 'Verified today';
    if (d === 1) return 'Verified 1 day ago';
    return `Verified ${d} days ago`;
  }

  function populateSelect(select, values) {
    for (const v of values) {
      const opt = document.createElement('option');
      opt.value = v;
      opt.textContent = v;
      select.appendChild(opt);
    }
  }

  function render() {
    const q = els.search.value.trim().toLowerCase();
    const dept = els.department.value;
    const state = els.state.value;
    const store = els.store.value;
    const maxDist = els.distance.value === '' ? null : Number(els.distance.value);
    const minDiscount = els.minDiscount.value === '' ? 0 : Number(els.minDiscount.value);
    const finalOnly = els.finalOnly.checked;
    const pennyOnly = els.pennyOnly.checked;
    const showOOS = els.showOOS.checked;
    const bigTicketOnly = els.bigTicketOnly.checked;

    let filtered = items.filter((it) => {
      if (dept && it.department !== dept) return false;
      if (state && it.storeState !== state) return false;
      if (store && String(it.storeId) !== store) return false;
      if (maxDist != null && (it.storeDistanceMiles == null || it.storeDistanceMiles > maxDist)) return false;
      if ((it.discountPercent ?? 0) < minDiscount) return false;
      if (finalOnly && it.markdownFlag !== 'FINAL MARKDOWN, may go to penny') return false;
      if (pennyOnly && it.markdownFlag !== 'PENNY') return false;
      if (bigTicketOnly && it.isBigTicket !== true) return false;
      // Hidden by default: genuinely out of stock (storeQuantity === 0).
      // Unknown quantity (null/undefined) always stays visible -- some
      // real in-stock items (e.g. the Ryobi brush at Greenfield) come
      // back from the actor with no quantity at all.
      if (!showOOS && it.storeQuantity === 0) return false;
      if (q) {
        const hay = `${it.title || ''} ${it.brand || ''} ${it.model || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    const sortBy = els.sortBy.value;
    filtered.sort((a, b) => {
      if (sortBy === 'saved') return (dollarSaved(b) ?? -Infinity) - (dollarSaved(a) ?? -Infinity);
      if (sortBy === 'price') return (a.clearancePrice ?? a.price ?? Infinity) - (b.clearancePrice ?? b.price ?? Infinity);
      if (sortBy === 'distance') return (a.storeDistanceMiles ?? Infinity) - (b.storeDistanceMiles ?? Infinity);
      if (sortBy === 'quantity') return (b.storeQuantity ?? 0) - (a.storeQuantity ?? 0);
      return (b.discountPercent ?? 0) - (a.discountPercent ?? 0); // default: % off
    });

    const fresh = filtered.filter((it) => !isStale(it));
    const stale = filtered.filter((it) => isStale(it));

    els.resultCount.textContent = `${fresh.length} item${fresh.length === 1 ? '' : 's'}`;
    els.emptyMsg.hidden = fresh.length !== 0;
    els.grid.innerHTML = fresh.map(cardHtml).join('');

    els.staleSection.hidden = stale.length === 0;
    els.staleCount.textContent = stale.length ? `(${stale.length})` : '';
    els.staleGrid.innerHTML = stale.map(cardHtml).join('');
  }

  // scripts/resale-estimates.mjs caches by UPC first (most reliable match
  // across stores/titles for the same physical product), falling back to
  // storeSku when an item has no UPC.
  function resaleEstimateFor(it) {
    if (it.upc && resaleEstimates[it.upc]) return resaleEstimates[it.upc];
    if (it.storeSku && resaleEstimates[it.storeSku]) return resaleEstimates[it.storeSku];
    return null;
  }

  function resaleHtml(it) {
    const est = resaleEstimateFor(it);
    if (!est || est.estResalePrice == null) return '';
    const profitClass = (est.estProfit ?? 0) >= 0 ? 'resale-profit-pos' : 'resale-profit-neg';
    return `<div class="item-resale">Est. resale ${fmtMoney(est.estResalePrice)} /
      <span class="${profitClass}">Est. profit ${fmtMoney(est.estProfit)}</span></div>`;
  }

  function cardHtml(it) {
    const clearancePrice = it.clearancePrice ?? it.price;
    const key = starKeyFor(it);
    const starBtn = key
      ? `<button type="button" class="item-star${isStarred(key) ? ' starred' : ''}" data-star-key="${esc(key)}" title="${isStarred(key) ? 'Unstar' : 'Star for phone alerts'}">${isStarred(key) ? '★' : '☆'}</button>`
      : '';
    const badges = [];
    if (it.discountPercent != null) badges.push(`<span class="badge badge-discount">${Math.round(it.discountPercent)}% off</span>`);
    if (it.isBigTicket) badges.push(`<span class="badge badge-bigticket">Big Ticket</span>`);
    if (it.isNewThisWeek) badges.push(`<span class="badge badge-new">New this week</span>`);
    if (it.priceDropped) {
      const was = it.previousClearancePrice != null ? ` (was ${fmtMoney(it.previousClearancePrice)})` : '';
      badges.push(`<span class="badge badge-pricedrop">Price drop${was}</span>`);
    }
    if (it.markdownFlag === 'PENNY') badges.push(`<span class="badge badge-penny">PENNY</span>`);
    else if (it.markdownFlag) badges.push(`<span class="badge badge-markdown">${it.markdownFlag}</span>`);

    const img = it.image
      ? `<img src="${esc(it.image)}" alt="${esc(it.title || '')}" loading="lazy" />`
      : '';

    return `
      <article class="item-card">
        <div class="item-thumb">${img}${badges.join('')}${starBtn}</div>
        <div class="item-body">
          <div class="item-title">${esc(it.title || 'Untitled item')}</div>
          <div class="item-meta">${esc(it.brand || '')}${it.model ? ' · Model ' + esc(it.model) : ''}</div>
          ${it.storeSku ? `<div class="item-sku">SKU ${esc(it.storeSku)}</div>` : ''}
          <div class="item-prices">
            <span class="price-clearance">${fmtMoney(clearancePrice)}</span>
            ${it.regularPrice ? `<span class="price-regular">${fmtMoney(it.regularPrice)}</span>` : ''}
            ${dollarSaved(it) != null ? `<span class="price-saved">Save ${fmtMoney(dollarSaved(it))}</span>` : ''}
          </div>
          ${resaleHtml(it)}
          ${unitPricingHtml(it)}
          <div class="item-store">
            ${esc(it.storeName || 'Store ' + it.storeId)}, ${esc(it.storeCity || '')}
            ${it.storeDistanceMiles != null ? `<span class="dist"> · ${it.storeDistanceMiles} mi</span>` : ''}
          </div>
          <div class="item-qty">${qtyLabel(it)}</div>
          <div class="item-verified${isStale(it) ? ' stale' : ''}">${esc(verifiedLabel(it))}</div>
          ${it.url ? `<a class="item-link" href="${esc(it.url)}" target="_blank" rel="noopener">View on homedepot.com</a>` : ''}
        </div>
      </article>`;
  }

  // Mirrors scripts/unit-pricing.mjs's title parser -- duplicated here
  // (not imported) because this is a plain <script>, not a module, and
  // the site has no build step. Computed client-side as a fallback for
  // the same reason as dollarSaved() above: existing data predates the
  // backend fields. "If available": returns null when the title doesn't
  // carry a parseable case-coverage figure (most products don't).
  const CASE_COVERAGE_RE = /\(\s*([\d.]+)\s*sq\.?\s*ft\.?\s*\/\s*(?:case|ctn|carton)\s*\)/i;

  function caseCoverageSqFt(it) {
    if (it.caseCoverageSqFt != null) return it.caseCoverageSqFt;
    if (it.department !== 'Flooring') return null;
    const m = CASE_COVERAGE_RE.exec(it.title || '');
    return m ? Number(m[1]) : null;
  }

  function qtyLabel(it) {
    const q = it.storeQuantity;
    if (q === 0) return 'Out of stock';
    if (q == null) return 'Qty unknown';
    // Flooring/tile is sold by the case -- a parseable case-coverage
    // figure means storeQuantity is the store's case count, not a
    // per-piece count.
    if (caseCoverageSqFt(it) != null) return `${q} case${q === 1 ? '' : 's'} left`;
    return `${q} left`;
  }

  // Price per sq. ft. / per case, flooring and tile only.
  function unitPricingHtml(it) {
    const coverage = caseCoverageSqFt(it);
    if (coverage == null) return '';
    // The scraped price is per-case, not per-sq-ft -- see
    // scripts/unit-pricing.mjs for how this was confirmed.
    const perCase = it.pricePerCase ?? it.clearancePrice ?? it.price;
    const perSqFt = it.pricePerSqFt ?? (perCase != null ? Math.round((perCase / coverage) * 100) / 100 : null);
    return `
      <div class="item-unit-pricing">
        ${fmtMoney(perSqFt)}/sq. ft. · ${fmtMoney(perCase)}/case
        <span class="unit-coverage">(${coverage} sq. ft. per case)</span>
      </div>`;
  }

  function esc(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function renderCoverage(storeCoverage) {
    if (!storeCoverage || !storeCoverage.length) return;
    els.coverage.hidden = false;
    const rows = [...storeCoverage].sort((a, b) => b.itemsPulled - a.itemsPulled);
    els.coverageTable.innerHTML = rows
      .map(
        (c) => `
      <tr>
        <td>${esc(c.storeName || c.storeId)}</td>
        <td>Coverage ${c.itemsPulled}/${c.cap}${c.possiblyTruncated ? ' <span class="trunc">POSSIBLY TRUNCATED</span>' : ''}</td>
        <td class="checked-at">${c.checkedAt ? new Date(c.checkedAt).toLocaleDateString() : ''}</td>
      </tr>`
      )
      .join('');
  }

  // Mirrors scripts/cost-log.mjs's constants -- duplicated here for the
  // same reason as the unit-pricing fallbacks above (plain <script>, no
  // build step, no module to import from).
  const BILLING_RENEWAL_DAY = 6;
  const MONTHLY_BUDGET_USD = 19;
  const JOB_LABELS = {
    'daily-scan': 'Daily local',
    'sunday-scan': 'Sunday all-Indiana',
    'big-ticket-scan': 'Big Ticket (weekly)',
    'watchlist-check': 'Watchlist check',
    discovery: 'Discovery',
    'fallback-scan': 'sian.agency fallback',
    'sku-check': 'Per-item sku-check',
  };

  // Mirrors scripts/sku-check.mjs's COST_CAP_USD default -- the one real
  // config knob scripts/sku-check.mjs exposes for this (see its header
  // comment). Used ONLY as a projection fallback for a job with no real
  // cost-log history yet (see projectedMonthlyByJob below); once
  // sku-check has actually run a few nights, its real recent spend rate
  // takes over automatically and this constant stops being consulted.
  const SKU_CHECK_COST_CAP_USD = 0.25;
  const DAYS_PER_MONTH = 30.44; // 365.25 / 12
  // Jobs with no cost-log history yet fall back to configured-cap x
  // expected-runs-per-month instead of a real recent-spend rate. Only
  // sku-check needs this (every other scheduled job has real history);
  // a CONDITIONAL job like fallback-scan is deliberately left out --
  // $0 real recent spend for a job that only fires when actually needed
  // is correct, not a gap to paper over with an invented estimate.
  const JOB_PROJECTION_FALLBACK = {
    'sku-check': SKU_CHECK_COST_CAP_USD * DAYS_PER_MONTH, // nightly, 7x/week
  };
  const PROJECTION_TRAILING_DAYS = 30;

  // Projects each job's monthly cost from its own real trailing-30-day
  // spend (scaled to a 30.44-day month) -- not a theoretical "runs x cap"
  // estimate, since caps here are per-store/per-run CEILINGS, not typical
  // costs (a store rarely spends its full cap). Falls back to
  // JOB_PROJECTION_FALLBACK only for a job with zero entries in that
  // window. Returns a Map<job, {usd, estimated}>.
  function projectedMonthlyByJob(entries) {
    const cutoff = Date.now() - PROJECTION_TRAILING_DAYS * 24 * 60 * 60 * 1000;
    const recent = entries.filter((e) => new Date(e.date).getTime() >= cutoff);
    const sums = new Map();
    for (const e of recent) sums.set(e.job, (sums.get(e.job) || 0) + (e.costUsd || 0));

    const projected = new Map();
    for (const [job, sum] of sums) {
      projected.set(job, { usd: (sum / PROJECTION_TRAILING_DAYS) * DAYS_PER_MONTH, estimated: false });
    }
    for (const [job, estimateUsd] of Object.entries(JOB_PROJECTION_FALLBACK)) {
      if (!projected.has(job)) projected.set(job, { usd: estimateUsd, estimated: true });
    }
    return projected;
  }

  function renderBudgetProjection(costLogPayload) {
    const entries = costLogPayload?.entries || [];
    const projected = projectedMonthlyByJob(entries);
    if (!projected.size) {
      els.budgetProjection.hidden = true;
      return;
    }
    const total = [...projected.values()].reduce((sum, p) => sum + p.usd, 0);
    els.budgetProjection.hidden = false;
    els.budgetProjectedAmount.textContent = `${fmtMoney(total)}/mo of ${fmtMoney(MONTHLY_BUDGET_USD)}`;
    els.budgetProjectedAmount.classList.toggle('over', total > MONTHLY_BUDGET_USD);

    const breakdown = [...projected.entries()]
      .sort((a, b) => b[1].usd - a[1].usd)
      .map(([job, p]) => `${JOB_LABELS[job] || job}: ${fmtMoney(p.usd)}${p.estimated ? ' (est.)' : ''}`)
      .join(' · ');
    els.budgetProjectedNote.textContent = `Based on the last ${PROJECTION_TRAILING_DAYS} days, scaled to a month — ${breakdown}`;
  }

  // The most recent occurrence of the Apify plan's renewal day -- today's
  // date if today IS that day, otherwise the closest one before it.
  function currentPeriodStart(now) {
    const day = now.getDate();
    const start = day >= BILLING_RENEWAL_DAY
      ? new Date(now.getFullYear(), now.getMonth(), BILLING_RENEWAL_DAY)
      : new Date(now.getFullYear(), now.getMonth() - 1, BILLING_RENEWAL_DAY);
    return start;
  }

  function renderBudget(costLogPayload) {
    const entries = costLogPayload?.entries || [];
    if (!entries.length) return;
    const periodStart = currentPeriodStart(new Date());
    const inPeriod = entries.filter((e) => new Date(e.date) >= periodStart);
    const spend = inPeriod.reduce((sum, e) => sum + (e.costUsd || 0), 0);
    const pct = Math.min(100, (spend / MONTHLY_BUDGET_USD) * 100);

    els.budget.hidden = false;
    els.budgetAmount.textContent = `${fmtMoney(spend)} of ${fmtMoney(MONTHLY_BUDGET_USD)}`;
    els.budgetBarFill.style.width = `${pct}%`;
    els.budgetBarFill.classList.toggle('over', spend > MONTHLY_BUDGET_USD);

    const byJob = new Map();
    for (const e of inPeriod) byJob.set(e.job, (byJob.get(e.job) || 0) + (e.costUsd || 0));
    const breakdown = [...byJob.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([job, cost]) => `${JOB_LABELS[job] || job}: ${fmtMoney(cost)}`)
      .join(' · ');
    const periodLabel = periodStart.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    els.budgetNote.textContent = `Since ${periodLabel}${breakdown ? ' — ' + breakdown : ''}`;
  }

  function renderScanStatus(scanStatusPayload) {
    const jobs = ['daily-scan', 'sunday-scan', 'watchlist-check', 'discovery'];
    const blocked = jobs
      .map((job) => scanStatusPayload?.[job])
      .filter((status) => status && status.blocked)
      .sort((a, b) => new Date(b.at) - new Date(a.at))[0];
    if (!blocked) {
      els.scanBlockedBanner.hidden = true;
      return;
    }
    const when = blocked.at ? new Date(blocked.at).toLocaleString() : '';
    els.scanBlockedBanner.hidden = false;
    els.scanBlockedBanner.textContent =
      `⚠ Scan skipped: Home Depot blocking, retry next run.` + (when ? ` (as of ${when})` : '');
  }

  // data/benchmark-result.json: written once, automatically, by the
  // auto-benchmark scan.yml job the first unblocked night (see
  // scripts/stock-check-benchmark.mjs). Shown either way so a fail
  // (sku-check staying off) isn't silent.
  function renderBenchmarkStatus(benchmarkPayload) {
    if (!benchmarkPayload) {
      els.benchmarkBanner.hidden = true;
      return;
    }
    const { itemsPassed, itemsTotal, passed } = benchmarkPayload;
    els.benchmarkBanner.hidden = false;
    els.benchmarkBanner.classList.toggle('pass', passed === true);
    els.benchmarkBanner.classList.toggle('fail', passed !== true);
    els.benchmarkBanner.textContent = passed
      ? `✓ Benchmark passed ${itemsPassed}/${itemsTotal} — per-item checking ON.`
      : `✗ Benchmark failed ${itemsPassed}/${itemsTotal} — per-item checking stays OFF.`;
  }

  function renderDiscovery(watchlistPayload, items) {
    const skuCount = watchlistPayload?.skuCount;
    const byFoundVia = new Map();
    for (const it of items) {
      const via = it.foundVia || 'local scan';
      byFoundVia.set(via, (byFoundVia.get(via) || 0) + 1);
    }
    const crossStoreHits = (byFoundVia.get('cross-store') || 0) + (byFoundVia.get('deal post') || 0);

    if (skuCount != null) {
      els.discoveryStat.textContent = `${skuCount} SKU(s) watchlisted · ${crossStoreHits} local hit(s) from cross-store checks`;
    }

    if (byFoundVia.size) {
      els.discoveryDetail.hidden = false;
      const order = ['local scan', 'cross-store', 'deal post', 'fallback scan', 'sku-check'];
      const rows = [...byFoundVia.entries()].sort((a, b) => order.indexOf(a[0]) - order.indexOf(b[0]));
      els.discoveryTable.innerHTML = rows
        .map(([via, count]) => `<tr><td>${esc(via)}</td><td>${count} item(s) on the dashboard</td></tr>`)
        .join('');
    }
  }

  async function init() {
    try {
      const res = await fetch('data/clearance.json', { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const payload = await res.json();
      items = payload.items || [];

      // Mirrors the 8 local stores scan-clearance.mjs's daily per-store
      // schedule covers (within 40mi of Greenfield, data/stores.json) --
      // since 2026-12-09 each one updates on its own overnight schedule
      // instead of all 8 landing in one run, so "last updated" is now the
      // newest per-store result, not one single scan's timestamp.
      const LOCAL_STORE_IDS = ['2026', '2011', '2018', '2012', '2037', '2017', '2019', '2014'];
      const coverage = payload.storeCoverage || [];
      const newestCheckedAt = coverage.reduce(
        (max, c) => (c.checkedAt && (!max || c.checkedAt > max) ? c.checkedAt : max),
        null
      );
      const todayStr = new Date().toDateString();
      const localUpdatedToday = coverage.filter(
        (c) => LOCAL_STORE_IDS.includes(String(c.storeId)) && c.checkedAt && new Date(c.checkedAt).toDateString() === todayStr
      ).length;
      els.lastUpdated.textContent = newestCheckedAt
        ? `Last updated ${new Date(newestCheckedAt).toLocaleString()} — ${localUpdatedToday}/${LOCAL_STORE_IDS.length} local stores updated today`
        : payload.lastUpdated
        ? `Last updated ${new Date(payload.lastUpdated).toLocaleString()}`
        : 'No scan data yet';

      renderCoverage(payload.storeCoverage);

      const watchlistPayload = await fetch('data/watchlist.json', { cache: 'no-store' })
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null);
      renderDiscovery(watchlistPayload, items);

      const costLogPayload = await fetch('data/cost-log.json', { cache: 'no-store' })
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null);
      renderBudget(costLogPayload);
      renderBudgetProjection(costLogPayload);

      const scanStatusPayload = await fetch('data/scan-status.json', { cache: 'no-store' })
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null);
      renderScanStatus(scanStatusPayload);

      const benchmarkPayload = await fetch('data/benchmark-result.json', { cache: 'no-store' })
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null);
      renderBenchmarkStatus(benchmarkPayload);

      const resalePayload = await fetch('data/resale-estimates.json', { cache: 'no-store' })
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null);
      resaleEstimates = resalePayload?.items || {};

      const departments = [...new Set(items.map((i) => i.department).filter(Boolean))].sort();
      const states = [...new Set(items.map((i) => i.storeState).filter(Boolean))].sort();
      const stores = [...new Map(items.map((i) => [String(i.storeId), i.storeName])).entries()]
        .sort((a, b) => a[1].localeCompare(b[1]));

      populateSelect(els.department, departments);
      populateSelect(els.state, states);
      for (const [id, name] of stores) {
        const opt = document.createElement('option');
        opt.value = id;
        opt.textContent = name;
        els.store.appendChild(opt);
      }

      render();
    } catch (err) {
      els.lastUpdated.textContent = 'No scan data yet';
      els.loadError.hidden = false;
      els.loadError.textContent = `Couldn't load data/clearance.json yet (${err.message}). Run the scan workflow to populate it.`;
    }
  }

  // Simple sort tabs -- a quicker, one-click alternative to the full sort
  // dropdown below (which stays, for the two sorts (distance/quantity)
  // these tabs don't cover). "All Deals" is the reset tab: back to the
  // default sort plus clearing the narrowing checkboxes, not just a sort.
  function syncActiveTab() {
    const sortBy = els.sortBy.value;
    const tabForSort = sortBy === 'discount' ? 'discount' : sortBy === 'price' ? 'price' : sortBy === 'saved' ? 'saved' : null;
    for (const btn of els.sortTabs.querySelectorAll('.sort-tab')) {
      btn.classList.toggle('active', btn.dataset.tab === tabForSort);
    }
  }

  for (const grid of [els.grid, els.staleGrid]) {
    grid.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-star-key]');
      if (!btn) return;
      const it = items.find((x) => starKeyFor(x) === btn.dataset.starKey);
      if (it) toggleStar(it);
    });
  }

  els.sortTabs.addEventListener('click', (e) => {
    const btn = e.target.closest('.sort-tab');
    if (!btn) return;
    const tab = btn.dataset.tab;
    if (tab === 'all') {
      els.sortBy.value = 'discount';
      els.finalOnly.checked = false;
      els.pennyOnly.checked = false;
      els.bigTicketOnly.checked = false;
    } else {
      els.sortBy.value = tab;
    }
    syncActiveTab();
    render();
  });

  for (const el of [els.search, els.department, els.state, els.store, els.distance, els.minDiscount, els.finalOnly, els.pennyOnly, els.showOOS, els.bigTicketOnly, els.sortBy]) {
    el.addEventListener('input', () => { syncActiveTab(); render(); });
    el.addEventListener('change', () => { syncActiveTab(); render(); });
  }
  syncActiveTab();
  renderStarredPanel();

  init();
})();
