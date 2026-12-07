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
    sortBy: document.getElementById('sortBy'),
    grid: document.getElementById('grid'),
    resultCount: document.getElementById('resultCount'),
    emptyMsg: document.getElementById('emptyMsg'),
    loadError: document.getElementById('loadError'),
    coverage: document.getElementById('coverage'),
    coverageTable: document.getElementById('coverageTable'),
    discoveryStat: document.getElementById('discoveryStat'),
    discoveryDetail: document.getElementById('discoveryDetail'),
    discoveryTable: document.getElementById('discoveryTable'),
  };

  let items = [];

  function fmtMoney(n) {
    return n == null ? '—' : `$${Number(n).toFixed(2)}`;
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

    let filtered = items.filter((it) => {
      if (dept && it.department !== dept) return false;
      if (state && it.storeState !== state) return false;
      if (store && String(it.storeId) !== store) return false;
      if (maxDist != null && (it.storeDistanceMiles == null || it.storeDistanceMiles > maxDist)) return false;
      if ((it.discountPercent ?? 0) < minDiscount) return false;
      if (finalOnly && it.markdownFlag !== 'FINAL MARKDOWN, may go to penny') return false;
      if (pennyOnly && it.markdownFlag !== 'PENNY') return false;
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
      if (sortBy === 'price') return (a.clearancePrice ?? a.price ?? Infinity) - (b.clearancePrice ?? b.price ?? Infinity);
      if (sortBy === 'distance') return (a.storeDistanceMiles ?? Infinity) - (b.storeDistanceMiles ?? Infinity);
      if (sortBy === 'quantity') return (b.storeQuantity ?? 0) - (a.storeQuantity ?? 0);
      return (b.discountPercent ?? 0) - (a.discountPercent ?? 0); // default: % off
    });

    els.resultCount.textContent = `${filtered.length} item${filtered.length === 1 ? '' : 's'}`;
    els.emptyMsg.hidden = filtered.length !== 0;
    els.grid.innerHTML = filtered.map(cardHtml).join('');
  }

  function cardHtml(it) {
    const clearancePrice = it.clearancePrice ?? it.price;
    const badges = [];
    if (it.discountPercent != null) badges.push(`<span class="badge badge-discount">${Math.round(it.discountPercent)}% off</span>`);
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
        <div class="item-thumb">${img}${badges.join('')}</div>
        <div class="item-body">
          <div class="item-title">${esc(it.title || 'Untitled item')}</div>
          <div class="item-meta">${esc(it.brand || '')}${it.model ? ' · Model ' + esc(it.model) : ''}</div>
          <div class="item-prices">
            <span class="price-clearance">${fmtMoney(clearancePrice)}</span>
            ${it.regularPrice ? `<span class="price-regular">${fmtMoney(it.regularPrice)}</span>` : ''}
          </div>
          <div class="item-store">
            ${esc(it.storeName || 'Store ' + it.storeId)}, ${esc(it.storeCity || '')}
            ${it.storeDistanceMiles != null ? `<span class="dist"> · ${it.storeDistanceMiles} mi</span>` : ''}
          </div>
          <div class="item-qty">${qtyLabel(it.storeQuantity)}</div>
          ${it.url ? `<a class="item-link" href="${esc(it.url)}" target="_blank" rel="noopener">View on homedepot.com</a>` : ''}
        </div>
      </article>`;
  }

  function qtyLabel(storeQuantity) {
    if (storeQuantity === 0) return 'Out of stock';
    if (storeQuantity == null) return 'Qty unknown';
    return `Qty: ${storeQuantity}`;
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
      const order = ['local scan', 'cross-store', 'deal post'];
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

      els.lastUpdated.textContent = payload.lastUpdated
        ? `Last updated ${new Date(payload.lastUpdated).toLocaleString()}`
        : 'No scan data yet';

      renderCoverage(payload.storeCoverage);

      const watchlistPayload = await fetch('data/watchlist.json', { cache: 'no-store' })
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null);
      renderDiscovery(watchlistPayload, items);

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

  for (const el of [els.search, els.department, els.state, els.store, els.distance, els.minDiscount, els.finalOnly, els.pennyOnly, els.showOOS, els.sortBy]) {
    el.addEventListener('input', render);
    el.addEventListener('change', render);
  }

  init();
})();
