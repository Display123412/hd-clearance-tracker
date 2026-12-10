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
    unconfirmedSection: document.getElementById('unconfirmedSection'),
    unconfirmedGrid: document.getElementById('unconfirmedGrid'),
    unconfirmedCount: document.getElementById('unconfirmedCount'),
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
    itemDetailOverlay: document.getElementById('itemDetailOverlay'),
    itemDetailClose: document.getElementById('itemDetailClose'),
    itemDetailBody: document.getElementById('itemDetailBody'),
  };

  let items = [];
  let resaleEstimates = {}; // keyed by upc, then storeSku -- see loadResaleEstimates()
  let storesById = new Map(); // keyed by storeId -- address/phone for the detail panel (data/stores.json)
  let groupsByItemId = new Map(); // repopulated every render() -- lets a card click look up its full group

  // data/history/*.json daily snapshots, for the detail panel's price
  // history -- fetched lazily (only once a detail panel actually needs
  // them) and cached in memory since the same file can serve several items.
  let historyIndexPromise = null;
  const historyFileCache = new Map();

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

  // Grouped cards (see groupByItemId) show one star button per item, not
  // per store -- itemId first (not storeSku) so starring it watches the
  // item at every store, matching how scripts/check-alerts.mjs already
  // matches a starred key against EITHER field (see its matchesStarred).
  function groupStarKeyFor(group) {
    return group.itemId || (group.rows[0] && starKeyFor(group.rows[0])) || null;
  }

  function isStarred(key) {
    return starred.items.some((s) => s.key === key);
  }

  function toggleStarByKey(key, label) {
    if (!key) return;
    const idx = starred.items.findIndex((s) => s.key === key);
    if (idx >= 0) {
      starred.items.splice(idx, 1);
    } else {
      starred.items.push({
        key,
        label: label || key,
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

  function toggleStar(it) {
    toggleStarByKey(starKeyFor(it), it.title);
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

  // A row isn't trusted as a confirmed, available deal unless it's been
  // reconfirmed by the primary scanner (s_actors, not fallback/monthly-
  // full-pull) within this many hours -- a manual spot-check (2026-12-11)
  // found rows well inside the old 7-day "stale" window that were already
  // wrong on the live site (unavailable, no in-store clearance line). 72h
  // replaces the old day-based staleness window everywhere in this file.
  const AVAILABILITY_FRESH_HOURS = 72;
  const MS_PER_HOUR = 60 * 60 * 1000;

  function hoursAgo(isoDate) {
    if (!isoDate) return null;
    const diff = Date.now() - new Date(isoDate).getTime();
    if (!Number.isFinite(diff)) return null;
    return Math.max(0, diff / MS_PER_HOUR);
  }

  // No checkedAt at all is treated as stale (never positively reconfirmed),
  // same as a row that's aged past AVAILABILITY_FRESH_HOURS.
  function isStale(it) {
    const h = hoursAgo(it.checkedAt);
    return h == null || h >= AVAILABILITY_FRESH_HOURS;
  }

  function verifiedLabel(it) {
    const h = hoursAgo(it.checkedAt);
    if (h == null) return 'Verified: unknown';
    if (h < 1) return 'Verified <1 hour ago';
    if (h < 24) {
      const whole = Math.floor(h);
      return `Verified ${whole} hour${whole === 1 ? '' : 's'} ago`;
    }
    const d = Math.floor(h / 24);
    return `Verified ${d} day${d === 1 ? '' : 's'} ago`;
  }

  // Sources considered lower-trust than the primary s_actors actor --
  // mirrors scripts/clearance-store.mjs's LOW_TRUST_SOURCES (duplicated
  // here, not imported, for the same reason as the unit-pricing parser
  // below: this is a plain <script>, not a module).
  const LOW_TRUST_SOURCES = new Set(['fallback', 'monthly-full-pull']);
  function isLowTrust(row) {
    return LOW_TRUST_SOURCES.has(row.source);
  }

  // The bar for showing a row as an available deal in the main grid: a
  // real (>0) quantity, actually flagged isClearance, from a trusted
  // source, reconfirmed within AVAILABILITY_FRESH_HOURS. Anything short of
  // that is "unconfirmed" -- still real data, just not trusted enough to
  // claim it's there right now.
  function isConfirmedAvailable(row) {
    return (
      typeof row.storeQuantity === 'number' &&
      row.storeQuantity > 0 &&
      row.isClearance === true &&
      !isLowTrust(row) &&
      !isStale(row)
    );
  }

  // storeQuantity === 0 is its own bucket (a CONFIRMED fact: not
  // available), never "unconfirmed" -- unknown/stale/low-trust/not-
  // actually-clearance rows are what "unconfirmed" means.
  function rowStatus(row) {
    if (row.storeQuantity === 0) return 'out-of-stock';
    if (isConfirmedAvailable(row)) return 'available';
    return 'unconfirmed';
  }

  // Priority for picking the single worst/most-urgent markdownFlag across
  // a group's stores (PENNY beats FINAL MARKDOWN beats first markdown).
  const MARKDOWN_PRIORITY = { PENNY: 3, 'FINAL MARKDOWN, may go to penny': 2 };

  // Same itemId at several stores used to render as one card per store;
  // now it's one card with a per-store list instead, sorted cheapest
  // first (ties broken by distance -- see cardHtml, which highlights
  // rows[0] as the best deal). Rows that fail the current filters never
  // reach this function (render() filters first, groups what survives),
  // so a group here only ever lists stores that match whatever's
  // currently filtered.
  function buildGroup(rows) {
    const byPriceThenDistance = [...rows].sort((a, b) => {
      const priceA = a.clearancePrice ?? a.price ?? Infinity;
      const priceB = b.clearancePrice ?? b.price ?? Infinity;
      if (priceA !== priceB) return priceA - priceB;
      return (a.storeDistanceMiles ?? Infinity) - (b.storeDistanceMiles ?? Infinity);
    });
    const cheapest = byPriceThenDistance[0];

    let worstMarkdownFlag = null;
    let priceDroppedRow = null;
    let newestCheckedAt = null;
    let image = null;
    let discountPercentMax = -Infinity;
    let dollarSavedMax = -Infinity;
    let quantityMax = -Infinity;
    let distanceMin = Infinity;
    for (const r of rows) {
      if (r.markdownFlag) {
        const p = MARKDOWN_PRIORITY[r.markdownFlag] ?? 1;
        const cur = worstMarkdownFlag ? MARKDOWN_PRIORITY[worstMarkdownFlag] ?? 1 : -1;
        if (p > cur) worstMarkdownFlag = r.markdownFlag;
      }
      if (r.priceDropped && !priceDroppedRow) priceDroppedRow = r;
      if (r.checkedAt && (!newestCheckedAt || r.checkedAt > newestCheckedAt)) newestCheckedAt = r.checkedAt;
      if (!image && r.image) image = r.image;
      if ((r.discountPercent ?? -Infinity) > discountPercentMax) discountPercentMax = r.discountPercent ?? -Infinity;
      const saved = dollarSaved(r);
      if (saved != null && saved > dollarSavedMax) dollarSavedMax = saved;
      if ((r.storeQuantity ?? -Infinity) > quantityMax) quantityMax = r.storeQuantity ?? -Infinity;
      if ((r.storeDistanceMiles ?? Infinity) < distanceMin) distanceMin = r.storeDistanceMiles ?? Infinity;
    }

    return {
      itemId: cheapest.itemId,
      title: cheapest.title,
      brand: cheapest.brand,
      model: cheapest.model,
      department: cheapest.department,
      url: rows.find((r) => r.url)?.url ?? null,
      upc: rows.find((r) => r.upc)?.upc ?? null,
      image,
      clearancePrice: cheapest.clearancePrice ?? cheapest.price,
      regularPrice: cheapest.regularPrice,
      storeSku: cheapest.storeSku,
      isBigTicket: rows.some((r) => r.isBigTicket),
      isNewThisWeek: rows.some((r) => r.isNewThisWeek),
      priceDropped: priceDroppedRow != null,
      previousClearancePrice: priceDroppedRow?.previousClearancePrice ?? null,
      markdownFlag: worstMarkdownFlag,
      discountPercent: discountPercentMax === -Infinity ? null : discountPercentMax,
      dollarSavedMax: dollarSavedMax === -Infinity ? null : dollarSavedMax,
      storeQuantityMax: quantityMax === -Infinity ? null : quantityMax,
      storeDistanceMilesMin: distanceMin === Infinity ? null : distanceMin,
      newestCheckedAt,
      rows: byPriceThenDistance,
    };
  }

  function groupByItemId(rows) {
    const groups = new Map();
    for (const row of rows) {
      const key = row.itemId || row.storeSku || row.upc;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(row);
    }
    return [...groups.values()].map(buildGroup);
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
      if (q) {
        const hay = `${it.title || ''} ${it.brand || ''} ${it.model || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    // Three buckets per row, not two -- see rowStatus/isConfirmedAvailable
    // above. "available" is the only one that counts as a real deal;
    // "out-of-stock" is hidden by default (existing showOOS toggle, a
    // confirmed negative, not an unconfirmed one); "unconfirmed" (unknown
    // qty, low-trust source, or not rechecked within 72h) never lands in
    // the main grid however in-stock it might look, and is grouped
    // separately below so one store's confirmed availability for an item
    // doesn't let another store's unconfirmed row ride along on the same
    // card.
    const availableRows = filtered.filter((it) => rowStatus(it) === 'available');
    const oosRows = filtered.filter((it) => rowStatus(it) === 'out-of-stock');
    const unconfirmedRows = filtered.filter((it) => rowStatus(it) === 'unconfirmed');

    const mainRows = showOOS ? [...availableRows, ...oosRows] : availableRows;
    const main = groupByItemId(mainRows);
    const unconfirmed = groupByItemId(unconfirmedRows);

    const sortBy = els.sortBy.value;
    const sortGroups = (list) =>
      list.sort((a, b) => {
        if (sortBy === 'saved') return (b.dollarSavedMax ?? -Infinity) - (a.dollarSavedMax ?? -Infinity);
        if (sortBy === 'price') return (a.clearancePrice ?? Infinity) - (b.clearancePrice ?? Infinity);
        if (sortBy === 'distance') return (a.storeDistanceMilesMin ?? Infinity) - (b.storeDistanceMilesMin ?? Infinity);
        if (sortBy === 'quantity') return (b.storeQuantityMax ?? 0) - (a.storeQuantityMax ?? 0);
        return (b.discountPercent ?? 0) - (a.discountPercent ?? 0); // default: % off
      });
    sortGroups(main);
    sortGroups(unconfirmed);

    // Keyed by bucket + itemId, not itemId alone -- the same item can have
    // a card in the main grid (its confirmed-available stores) AND a
    // separate card in Unconfirmed (its other, not-yet-confirmed stores),
    // and a detail-panel tap needs to open the same rows that card shows.
    groupsByItemId = new Map();
    for (const g of main) if (g.itemId) groupsByItemId.set(`main|${g.itemId}`, g);
    for (const g of unconfirmed) if (g.itemId) groupsByItemId.set(`unconfirmed|${g.itemId}`, g);

    els.resultCount.textContent = `${main.length} item${main.length === 1 ? '' : 's'}`;
    els.emptyMsg.hidden = main.length !== 0;
    els.grid.innerHTML = main.map((g) => cardHtml(g, 'main')).join('');

    els.unconfirmedSection.hidden = unconfirmed.length === 0;
    els.unconfirmedCount.textContent = unconfirmed.length ? `(${unconfirmed.length})` : '';
    els.unconfirmedGrid.innerHTML = unconfirmed.map((g) => cardHtml(g, 'unconfirmed')).join('');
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

  // Home Depot's own store-locator URL pattern, e.g.
  // /l/Post-Road/IN/Indianapolis/46219/2011 -- confirmed live that only
  // the state/city/zip/storeId segments are authoritative (the name slug
  // can be wrong and the page still resolves to the right store), and
  // that there is no URL param a product page itself honors to switch
  // its displayed store (tried ?storeId=; store stayed whatever the
  // browser's own cookie already had). So per-store product links aren't
  // possible -- this is the fallback: a link to that store's own page,
  // where "Set as My Store" / "Shop This Store" is one tap away.
  function storePageUrl(row) {
    if (!row.storeId || !row.storeState || !row.storeCity || !row.storeZip) return null;
    const nameSlug = encodeURIComponent(String(row.storeName || 'store').trim().replace(/\s+/g, '-'));
    const citySlug = encodeURIComponent(row.storeCity);
    return `https://www.homedepot.com/l/${nameSlug}/${encodeURIComponent(row.storeState)}/${citySlug}/${encodeURIComponent(row.storeZip)}/${encodeURIComponent(row.storeId)}`;
  }

  // One row per store inside a grouped card -- sorted by distance (see
  // buildGroup), each with its own price/qty/verified-at since those are
  // genuinely per-store, not per-item.
  function storeRowHtml(row, isCheapest) {
    const rowPrice = row.clearancePrice ?? row.price;
    const storeUrl = storePageUrl(row);
    return `
      <div class="store-row${isStale(row) ? ' stale' : ''}${isCheapest ? ' cheapest' : ''}">
        <div class="store-row-place">
          ${isCheapest ? '<span class="store-row-best" title="Lowest price">★</span> ' : ''}${esc(row.storeName || 'Store ' + row.storeId)} #${esc(row.storeId)}, ${esc(row.storeCity || '')}
          ${row.storeDistanceMiles != null ? `<span class="dist"> · ${row.storeDistanceMiles} mi</span>` : ''}
        </div>
        <div class="store-row-price">
          ${fmtMoney(rowPrice)}
          ${row.markdownFlag === 'PENNY' ? '<span class="badge badge-penny">PENNY</span>' : ''}
        </div>
        <div class="store-row-qty">${qtyLabel(row)}${storeUrl ? ` · <a class="store-row-link" href="${esc(storeUrl)}" target="_blank" rel="noopener">Store page</a>` : ''}</div>
        <div class="store-row-verified${isStale(row) ? ' stale' : ''}">${esc(verifiedLabel(row))}${isLowTrust(row) ? ' <span class="badge-backup" title="From the backup data source, not yet confirmed by the primary scanner">Backup data</span>' : ''}</div>
        ${unitPricingHtml(row)}
      </div>`;
  }

  function cardHtml(group, bucket) {
    const it = group;
    const clearancePrice = it.clearancePrice;
    const key = groupStarKeyFor(group);
    const starBtn = key
      ? `<button type="button" class="item-star${isStarred(key) ? ' starred' : ''}" data-star-key="${esc(key)}" data-star-label="${esc(it.title || key)}" title="${isStarred(key) ? 'Unstar' : 'Star for phone alerts'}">${isStarred(key) ? '★' : '☆'}</button>`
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

    const url = it.url || (it.itemId ? `https://www.homedepot.com/p/${encodeURIComponent(it.itemId)}` : null);

    const imgInner = it.image
      ? `<img src="${esc(it.image)}" alt="${esc(it.title || '')}" loading="lazy" />`
      : `<div class="item-thumb-placeholder" aria-hidden="true">🧰</div>`;
    const img = url
      ? `<a class="item-thumb-link" href="${esc(url)}" target="_blank" rel="noopener">${imgInner}</a>`
      : imgInner;
    const title = esc(it.title || 'Untitled item');
    const titleHtml = url
      ? `<a class="item-title-link" href="${esc(url)}" target="_blank" rel="noopener">${title}</a>`
      : title;

    const storeCount = it.rows.length;
    const storeCountLabel = storeCount > 1 ? `<div class="item-store-count">${storeCount} stores</div>` : '';

    return `
      <article class="item-card"${it.itemId ? ` data-detail-key="${esc(bucket + '|' + it.itemId)}"` : ''}>
        <div class="item-thumb">${img}${badges.join('')}${starBtn}</div>
        <div class="item-body">
          <div class="item-title">${titleHtml}</div>
          <div class="item-meta">${esc(it.brand || '')}${it.model ? ' · Model ' + esc(it.model) : ''}</div>
          <div class="item-prices">
            <span class="price-clearance">${fmtMoney(clearancePrice)}</span>
            ${it.regularPrice ? `<span class="price-regular">${fmtMoney(it.regularPrice)}</span>` : ''}
            ${it.dollarSavedMax != null ? `<span class="price-saved">Save up to ${fmtMoney(it.dollarSavedMax)}</span>` : ''}
          </div>
          ${resaleHtml(it)}
          ${storeCountLabel}
          <div class="item-stores">${it.rows.map((row, idx) => storeRowHtml(row, idx === 0)).join('')}</div>
          <div class="item-instore-note">In-store only. May show unavailable online. Check the HD app in store mode.</div>
          ${url ? `<a class="item-link" href="${esc(url)}" target="_blank" rel="noopener">View on homedepot.com</a>` : ''}
        </div>
      </article>`;
  }

  function markdownStageLabel(flag) {
    if (flag === 'PENNY') return 'Penny ($0.01)';
    if (flag === 'FINAL MARKDOWN, may go to penny') return 'Final markdown (.03) -- may go to penny next';
    if (flag) return 'First markdown (.06)';
    return 'Not yet in markdown cycle';
  }

  // Search term for the eBay/Facebook Marketplace links below -- model
  // number first (most specific, least likely to match the wrong product),
  // falling back to UPC, then the title.
  function searchTermFor(it) {
    return it.model || it.upc || it.title || '';
  }

  function copyFieldHtml(label, value) {
    if (!value) return '';
    return `
      <div class="detail-field">
        <span class="detail-field-label">${esc(label)}</span>
        <span class="detail-field-value">${esc(value)}</span>
        <button type="button" class="btn-copy" data-copy-value="${esc(value)}" title="Copy ${esc(label)}">⧉</button>
      </div>`;
  }

  function detailProductInfoHtml(it) {
    const imgInner = it.image
      ? `<img src="${esc(it.image)}" alt="${esc(it.title || '')}" />`
      : `<div class="item-thumb-placeholder" aria-hidden="true">🧰</div>`;
    return `
      <div class="detail-image">${imgInner}</div>
      <h2 class="detail-title">${esc(it.title || 'Untitled item')}</h2>
      <div class="detail-meta-line">${esc(it.brand || '')}${it.model ? ' · Model ' + esc(it.model) : ''}${it.department ? ' · ' + esc(it.department) : ''}</div>
      <div class="detail-prices">
        <span class="price-clearance">${fmtMoney(it.clearancePrice)}</span>
        ${it.regularPrice ? `<span class="price-regular">${fmtMoney(it.regularPrice)}</span>` : ''}
      </div>
      <div class="detail-markdown-stage">Markdown stage: ${esc(markdownStageLabel(it.markdownFlag))}</div>
      <div class="detail-fields">
        ${copyFieldHtml('Store SKU', it.storeSku)}
        ${copyFieldHtml('Internet #', it.itemId)}
        ${copyFieldHtml('Model', it.model)}
        ${copyFieldHtml('UPC', it.upc)}
      </div>`;
  }

  function detailLinksHtml(it, url) {
    const term = encodeURIComponent(searchTermFor(it));
    const ebaySold = `https://www.ebay.com/sch/i.html?_nkw=${term}&LH_Sold=1&LH_Complete=1`;
    const ebayActive = `https://www.ebay.com/sch/i.html?_nkw=${term}`;
    const fbMarketplace = `https://www.facebook.com/marketplace/search/?query=${term}`;
    return `
      <div class="detail-links">
        ${url ? `<a class="item-link" href="${esc(url)}" target="_blank" rel="noopener">View on homedepot.com</a>` : ''}
        <a class="item-link secondary" href="${esc(ebaySold)}" target="_blank" rel="noopener">eBay sold listings</a>
        <a class="item-link secondary" href="${esc(ebayActive)}" target="_blank" rel="noopener">eBay active listings</a>
        <a class="item-link secondary" href="${esc(fbMarketplace)}" target="_blank" rel="noopener">Facebook Marketplace</a>
      </div>`;
  }

  // Store row for the detail panel -- fuller than the on-card storeRowHtml:
  // adds the store's street address + phone (from data/stores.json, since
  // clearance rows only ever carry city/state/zip) and a Maps directions
  // link alongside the existing store-page link.
  function detailStoreRowHtml(row, isCheapest) {
    const store = storesById.get(String(row.storeId));
    const rowPrice = row.clearancePrice ?? row.price;
    const storeUrl = storePageUrl(row);
    const addressLine = store
      ? `${store.street}, ${store.city}, ${store.state} ${store.zip}`
      : [row.storeCity, row.storeState].filter(Boolean).join(', ');
    const mapsUrl = addressLine
      ? `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(addressLine)}`
      : null;
    return `
      <div class="detail-store-row${isStale(row) ? ' stale' : ''}${isCheapest ? ' cheapest' : ''}">
        <div class="detail-store-name">
          ${isCheapest ? '<span class="store-row-best" title="Lowest price">★</span> ' : ''}${esc(row.storeName || 'Store ' + row.storeId)} #${esc(row.storeId)}
          ${isLowTrust(row) ? ' <span class="badge-backup" title="From the backup data source, not yet confirmed by the primary scanner">Backup data</span>' : ''}
        </div>
        ${addressLine ? `<div class="detail-store-address">${esc(addressLine)}</div>` : ''}
        ${store && store.phone ? `<div class="detail-store-phone"><a href="tel:${esc(store.phone.replace(/[^\d+]/g, ''))}">${esc(store.phone)}</a></div>` : ''}
        <div class="detail-store-meta">
          ${row.storeDistanceMiles != null ? `${row.storeDistanceMiles} mi from Greenfield · ` : ''}${fmtMoney(rowPrice)}
          ${row.markdownFlag === 'PENNY' ? '<span class="badge badge-penny">PENNY</span>' : ''} · ${qtyLabel(row)}
        </div>
        <div class="detail-store-verified${isStale(row) ? ' stale' : ''}">${esc(verifiedLabel(row))}</div>
        <div class="detail-store-links">
          ${storeUrl ? `<a href="${esc(storeUrl)}" target="_blank" rel="noopener">Store page</a>` : ''}
          ${mapsUrl ? `<a href="${esc(mapsUrl)}" target="_blank" rel="noopener">Directions</a>` : ''}
        </div>
      </div>`;
  }

  function priceHistoryListHtml(points) {
    if (!points.length) return '<p class="detail-history-empty">No price history recorded yet.</p>';
    return `<ul class="detail-history-list">${points
      .map((p) => `<li><span class="detail-history-date">${esc(new Date(p.date).toLocaleDateString())}</span><span class="detail-history-price">${fmtMoney(p.price)}</span></li>`)
      .join('')}</ul>`;
  }

  function detailHtml(it) {
    const url = it.url || (it.itemId ? `https://www.homedepot.com/p/${encodeURIComponent(it.itemId)}` : null);
    return `
      ${detailProductInfoHtml(it)}
      ${detailLinksHtml(it, url)}
      <div class="detail-section">
        <h3>Stores (${it.rows.length})</h3>
        <div class="detail-store-list">${it.rows.map((row, idx) => detailStoreRowHtml(row, idx === 0)).join('')}</div>
      </div>
      <div class="detail-section">
        <h3>Price history</h3>
        <div id="detailPriceHistory" class="detail-price-history">Loading…</div>
      </div>`;
  }

  // The dashboard is a static GitHub Pages site -- it can't list
  // data/history/, so index.json (maintained by scripts/scan-clearance.mjs)
  // is the only way it learns which dated snapshot files exist.
  async function loadHistoryIndex() {
    if (!historyIndexPromise) {
      historyIndexPromise = fetch('data/history/index.json', { cache: 'no-store' })
        .then((r) => (r.ok ? r.json() : []))
        .catch(() => []);
    }
    return historyIndexPromise;
  }

  async function loadHistoryFile(date) {
    if (!historyFileCache.has(date)) {
      historyFileCache.set(
        date,
        fetch(`data/history/${date}.json`, { cache: 'no-store' })
          .then((r) => (r.ok ? r.json() : []))
          .catch(() => [])
      );
    }
    return historyFileCache.get(date);
  }

  // Lowest price seen for this itemId on each dated snapshot (across
  // whichever stores that day's scan covered) -- a simple list, not
  // aggregated per-store, since the snapshots are sparse early on.
  async function loadPriceHistoryFor(itemId) {
    const dates = await loadHistoryIndex();
    const perDate = await Promise.all(
      (Array.isArray(dates) ? dates : []).map(async (date) => {
        const rows = await loadHistoryFile(date);
        const matches = (Array.isArray(rows) ? rows : []).filter((r) => String(r.itemId) === String(itemId));
        if (!matches.length) return null;
        const prices = matches.map((r) => r.clearancePrice ?? r.price).filter((p) => p != null);
        if (!prices.length) return null;
        return { date, price: Math.min(...prices) };
      })
    );
    return perDate.filter(Boolean).sort((a, b) => (a.date < b.date ? -1 : 1));
  }

  function openItemDetail(detailKey) {
    const group = groupsByItemId.get(String(detailKey));
    if (!group) return;
    els.itemDetailBody.innerHTML = detailHtml(group);
    els.itemDetailOverlay.hidden = false;
    loadPriceHistoryFor(group.itemId)
      .then((points) => {
        const el = document.getElementById('detailPriceHistory');
        if (el) el.innerHTML = priceHistoryListHtml(points);
      })
      .catch(() => {
        const el = document.getElementById('detailPriceHistory');
        if (el) el.textContent = 'Price history unavailable.';
      });
  }

  function closeItemDetail() {
    els.itemDetailOverlay.hidden = true;
    els.itemDetailBody.innerHTML = '';
  }

  els.itemDetailClose.addEventListener('click', closeItemDetail);
  els.itemDetailOverlay.addEventListener('click', (e) => {
    if (e.target === els.itemDetailOverlay) closeItemDetail();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !els.itemDetailOverlay.hidden) closeItemDetail();
  });
  els.itemDetailBody.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-copy-value]');
    if (!btn) return;
    try {
      await navigator.clipboard.writeText(btn.dataset.copyValue);
      const original = btn.textContent;
      btn.textContent = '✓';
      btn.classList.add('copied');
      setTimeout(() => {
        btn.textContent = original;
        btn.classList.remove('copied');
      }, 1200);
    } catch {
      alert('Clipboard access was blocked.');
    }
  });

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
      // schedule covers (within 40mi of Greenfield, data/stores.json).
      // Derived from clearance.json's own item rows (checkedAt), not
      // storeCoverage -- storeCoverage is only ever written by the nightly
      // facet scan, so it went stale whenever some other job (the
      // verification sweep, sku-check, watchlist-check, a single-item
      // recheck) was the one that actually re-confirmed a store's rows.
      // Reading straight off the rows means any job that touches checkedAt
      // is reflected here.
      const LOCAL_STORE_IDS = ['2026', '2011', '2018', '2012', '2037', '2017', '2019', '2014'];
      const newestCheckedAt = items.reduce(
        (max, it) => (it.checkedAt && (!max || it.checkedAt > max) ? it.checkedAt : max),
        null
      );
      const todayStr = new Date().toDateString();
      const localStoreIdsUpdatedToday = new Set(
        items
          .filter(
            (it) =>
              LOCAL_STORE_IDS.includes(String(it.storeId)) &&
              it.checkedAt &&
              new Date(it.checkedAt).toDateString() === todayStr
          )
          .map((it) => String(it.storeId))
      );
      els.lastUpdated.textContent = newestCheckedAt
        ? `Last updated ${new Date(newestCheckedAt).toLocaleString()} — ${localStoreIdsUpdatedToday.size}/${LOCAL_STORE_IDS.length} local stores updated today`
        : payload.lastUpdated
        ? `Last updated ${new Date(payload.lastUpdated).toLocaleString()}`
        : 'No scan data yet';

      renderCoverage(payload.storeCoverage);

      const watchlistPayload = await fetch('data/watchlist.json', { cache: 'no-store' })
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null);
      renderDiscovery(watchlistPayload, items);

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

      const storesPayload = await fetch('data/stores.json', { cache: 'no-store' })
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null);
      storesById = new Map((storesPayload?.stores || []).map((s) => [String(s.storeId), s]));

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

  // Tapping a card anywhere except the star opens the item detail panel --
  // this intentionally overrides the in-card links (image/title/bottom
  // button/store-page links), which the detail panel itself offers a
  // fuller version of, so preventDefault() here stops them navigating
  // away instead of opening the panel.
  for (const grid of [els.grid, els.unconfirmedGrid]) {
    grid.addEventListener('click', (e) => {
      const starBtn = e.target.closest('[data-star-key]');
      if (starBtn) {
        toggleStarByKey(starBtn.dataset.starKey, starBtn.dataset.starLabel);
        return;
      }
      const card = e.target.closest('[data-detail-key]');
      if (!card) return;
      e.preventDefault();
      openItemDetail(card.dataset.detailKey);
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
