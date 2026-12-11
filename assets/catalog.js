(() => {
  const els = {
    lastUpdated: document.getElementById('lastUpdated'),
    savingsBanner: document.getElementById('savingsBanner'),
    savingsTotal: document.getElementById('savingsTotal'),
    chipRow: document.getElementById('chipRow'),
    fSearch: document.getElementById('fSearch'),
    fDepartment: document.getElementById('fDepartment'),
    fStore: document.getElementById('fStore'),
    fShowHidden: document.getElementById('fShowHidden'),
    sortBy: document.getElementById('sortBy'),
    resultCount: document.getElementById('resultCount'),
    grid: document.getElementById('grid'),
    emptyMsg: document.getElementById('emptyMsg'),
    loadError: document.getElementById('loadError'),
    itemDetailOverlay: document.getElementById('itemDetailOverlay'),
    itemDetail: document.getElementById('itemDetail'),
    itemDetailBody: document.getElementById('itemDetailBody'),
    itemDetailClose: document.getElementById('itemDetailClose'),
    itemDetailPrev: document.getElementById('itemDetailPrev'),
    itemDetailNext: document.getElementById('itemDetailNext'),
    itemDetailPosition: document.getElementById('itemDetailPosition'),
    watchCount: document.getElementById('watchCount'),
    watchList: document.getElementById('watchList'),
    btnExportWatch: document.getElementById('btnExportWatch'),
    btnCopyWatch: document.getElementById('btnCopyWatch'),
  };

  const HIDDEN_KEY = 'hd-catalog-hidden-v1';
  const WATCH_KEY = 'hd-catalog-watch-v1';
  const GHOST_FLAG_KEY = 'hd-catalog-ghost-flags-v1';

  function loadSet(key) {
    try {
      return new Set(JSON.parse(localStorage.getItem(key) || '[]'));
    } catch {
      return new Set();
    }
  }
  function saveSet(key, set) {
    localStorage.setItem(key, JSON.stringify([...set]));
  }
  function loadWatch() {
    try {
      return JSON.parse(localStorage.getItem(WATCH_KEY) || '{"items":[]}');
    } catch {
      return { items: [] };
    }
  }
  function saveWatch(w) {
    localStorage.setItem(WATCH_KEY, JSON.stringify(w));
  }

  let hidden = loadSet(HIDDEN_KEY);
  let ghostFlags = loadSet(GHOST_FLAG_KEY);
  let watch = loadWatch();

  function rowKey(it) {
    return `${it.itemId}_${it.storeId}`;
  }
  function itemKey(it) {
    return String(it.storeSku || it.itemId);
  }
  function isWatched(it) {
    return watch.items.some((w) => w.key === itemKey(it));
  }
  function toggleWatch(it) {
    const key = itemKey(it);
    const idx = watch.items.findIndex((w) => w.key === key);
    if (idx >= 0) watch.items.splice(idx, 1);
    else watch.items.push({ key, label: it.title || key, addedAt: new Date().toISOString() });
    saveWatch(watch);
    renderWatchPanel();
  }

  function renderWatchPanel() {
    els.watchCount.textContent = watch.items.length ? `(${watch.items.length})` : '';
    els.watchList.innerHTML = watch.items.length
      ? watch.items
          .map(
            (w) => `
        <div class="starred-row">
          <span>${esc(w.label)}</span>
          <span class="starred-row-opts">
            <button type="button" class="btn-link danger" data-unwatch="${esc(w.key)}">Remove</button>
          </span>
        </div>`
          )
          .join('')
      : '<p class="inv-no-sales">Nothing watched yet -- tap the 🔕 on any card.</p>';
  }
  function watchExportJson() {
    return JSON.stringify({ items: watch.items }, null, 2);
  }
  els.watchList.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-unwatch]');
    if (!btn) return;
    watch.items = watch.items.filter((w) => w.key !== btn.dataset.unwatch);
    saveWatch(watch);
    renderWatchPanel();
    render();
  });
  els.btnExportWatch.addEventListener('click', () => {
    const blob = new Blob([watchExportJson()], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'user-watchlist.json';
    a.click();
  });
  els.btnCopyWatch.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(watchExportJson());
      els.btnCopyWatch.textContent = 'Copied!';
      setTimeout(() => (els.btnCopyWatch.textContent = 'Copy JSON'), 1500);
    } catch {
      alert('Clipboard access was blocked -- use Download instead.');
    }
  });

  let allItems = [];
  let filtered = [];
  let detailIndex = -1;

  function esc(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function fmtMoney(n) {
    return n == null ? '—' : `$${Number(n).toFixed(2)}`;
  }
  function daysOnClearance(it) {
    if (!it.firstSeenClearance) return null;
    return Math.max(0, Math.round((Date.now() - new Date(it.firstSeenClearance).getTime()) / (24 * 60 * 60 * 1000)));
  }
  function curPrice(it) {
    return it.clearancePrice ?? it.price ?? null;
  }

  async function loadJson(url, fallback) {
    try {
      const res = await fetch(url);
      if (!res.ok) return fallback;
      return await res.json();
    } catch {
      return fallback;
    }
  }

  async function init() {
    const [catalog, storesPayload] = await Promise.all([
      loadJson('data/full-clearance.json', null),
      loadJson('data/stores.json', { stores: [] }),
    ]);
    window.__hdStores = storesPayload.stores || [];

    if (!catalog) {
      els.loadError.hidden = false;
      els.loadError.textContent = 'Could not load data/full-clearance.json -- the Full Catalog Pull workflow may not have run yet.';
      els.lastUpdated.textContent = 'No data yet';
      return;
    }

    allItems = catalog.items || [];
    els.lastUpdated.textContent = catalog.lastUpdated
      ? `Last updated ${new Date(catalog.lastUpdated).toLocaleString()}`
      : 'No data yet';

    const departments = [...new Set(allItems.map((it) => it.department).filter(Boolean))].sort();
    for (const d of departments) {
      const opt = document.createElement('option');
      opt.value = d;
      opt.textContent = d;
      els.fDepartment.appendChild(opt);
    }
    const stores = [...new Map(allItems.map((it) => [String(it.storeId), it])).values()]
      .sort((a, b) => (a.storeDistanceMiles ?? Infinity) - (b.storeDistanceMiles ?? Infinity));
    for (const s of stores) {
      const opt = document.createElement('option');
      opt.value = s.storeId;
      opt.textContent = `${s.storeName} #${s.storeId}`;
      els.fStore.appendChild(opt);
    }

    renderWatchPanel();
    render();
  }

  function activeChip() {
    return els.chipRow.querySelector('.chip.active')?.dataset.chip || 'all';
  }

  function render() {
    const chip = activeChip();
    const search = els.fSearch.value.trim().toLowerCase();
    const dept = els.fDepartment.value;
    const storeId = els.fStore.value;
    const showHidden = els.fShowHidden.checked;

    filtered = allItems.filter((it) => {
      if (it.storeQuantity == null || it.storeQuantity <= 0) return false; // "only show rows with a real qty > 0"
      if (!showHidden && hidden.has(rowKey(it))) return false;
      if (dept && it.department !== dept) return false;
      if (storeId && String(it.storeId) !== storeId) return false;
      if (search) {
        const hay = `${it.title || ''} ${it.brand || ''} ${it.itemId || ''} ${it.storeSku || ''} ${it.upc || ''}`.toLowerCase();
        if (!hay.includes(search)) return false;
      }
      const price = curPrice(it);
      if (chip === 'under5' && !(price != null && price < 5)) return false;
      if (chip === 'deep' && !(it.discountPercent >= 70)) return false;
      if (chip === 'new' && !it.isNew) return false;
      if (chip === 'penny' && it.markdownFlag !== 'PENNY') return false;
      return true;
    });

    const sortBy = els.sortBy.value;
    filtered.sort((a, b) => {
      if (sortBy === 'pennyScore') return (b.pennyScore ?? 0) - (a.pennyScore ?? 0);
      if (sortBy === 'discount') return (b.discountPercent ?? 0) - (a.discountPercent ?? 0);
      if (sortBy === 'price') return (curPrice(a) ?? Infinity) - (curPrice(b) ?? Infinity);
      if (sortBy === 'daysOnClearance') return (daysOnClearance(b) ?? 0) - (daysOnClearance(a) ?? 0);
      if (sortBy === 'newest') return new Date(b.firstSeenClearance || 0) - new Date(a.firstSeenClearance || 0);
      return 0;
    });

    els.resultCount.textContent = `${filtered.length} item${filtered.length === 1 ? '' : 's'}`;
    els.emptyMsg.hidden = filtered.length !== 0;
    els.grid.innerHTML = filtered.map((it, i) => cardHtml(it, i)).join('');

    const totalSavings = filtered.reduce((sum, it) => {
      const saved = it.regularPrice != null && curPrice(it) != null ? it.regularPrice - curPrice(it) : 0;
      return sum + Math.max(0, saved) * (it.storeQuantity || 1);
    }, 0);
    if (filtered.length) {
      els.savingsBanner.hidden = false;
      els.savingsTotal.textContent = `$${totalSavings.toLocaleString(undefined, { maximumFractionDigits: 0 })}`;
    } else {
      els.savingsBanner.hidden = true;
    }
  }

  function cardHtml(it, index) {
    const price = curPrice(it);
    const isGhostManual = ghostFlags.has(rowKey(it));
    const isGhost = it.isGhost || isGhostManual;
    const days = daysOnClearance(it);
    return `
      <article class="item-card" data-index="${index}">
        <div class="item-thumb">
          <a class="item-thumb-link" href="${esc(it.url || `https://www.homedepot.com/p/${it.itemId}`)}" target="_blank" rel="noopener">
            ${it.image ? `<img src="${esc(it.image)}" alt="${esc(it.title || '')}" loading="lazy" />` : '<span class="item-thumb-placeholder">🏷️</span>'}
          </a>
          ${it.discountPercent != null ? `<span class="badge badge-discount">${it.discountPercent}% off</span>` : ''}
          ${it.isNew ? '<span class="badge badge-new">New</span>' : ''}
          ${isGhost ? `<span class="badge badge-ghost${isGhostManual && !it.isGhost ? ' manual' : ''}">👻 Ghost</span>` : ''}
          ${it.pennyScore != null ? `<span class="badge badge-pennyscore">Penny ${it.pennyScore}%</span>` : ''}
          <button type="button" class="item-hide" data-hide-key="${esc(rowKey(it))}" title="Hide this item">${hidden.has(rowKey(it)) ? '🚫' : '👁'}</button>
          <button type="button" class="item-bell${isWatched(it) ? ' watched' : ''}" data-watch-key="${esc(rowKey(it))}" title="${isWatched(it) ? 'Stop watching' : 'Watch for Discord alerts'}">${isWatched(it) ? '🔔' : '🔕'}</button>
        </div>
        <div class="item-body">
          <a class="item-title item-title-link" href="${esc(it.url || `https://www.homedepot.com/p/${it.itemId}`)}" target="_blank" rel="noopener">${esc(it.title || 'Untitled item')}</a>
          <div class="item-meta">${esc(it.brand || '')}${it.model ? ` · Model ${esc(it.model)}` : ''}</div>
          <div class="item-prices">
            <span class="price-clearance">${fmtMoney(price)}</span>
            ${it.regularPrice != null ? `<span class="price-regular">${fmtMoney(it.regularPrice)}</span>` : ''}
          </div>
          <div class="item-meta">${esc(it.storeName || '')} #${esc(it.storeId || '')} · ${it.storeQuantity} left${days != null ? ` · ${days}d on clearance` : ''}</div>
        </div>
      </article>`;
  }

  els.chipRow.addEventListener('click', (e) => {
    const btn = e.target.closest('.chip');
    if (!btn) return;
    els.chipRow.querySelectorAll('.chip').forEach((c) => c.classList.remove('active'));
    btn.classList.add('active');
    render();
  });
  els.fSearch.addEventListener('input', render);
  els.fDepartment.addEventListener('change', render);
  els.fStore.addEventListener('change', render);
  els.fShowHidden.addEventListener('change', render);
  els.sortBy.addEventListener('change', render);

  els.grid.addEventListener('click', (e) => {
    const hideBtn = e.target.closest('[data-hide-key]');
    if (hideBtn) {
      e.preventDefault();
      e.stopPropagation();
      const key = hideBtn.dataset.hideKey;
      if (hidden.has(key)) hidden.delete(key);
      else hidden.add(key);
      saveSet(HIDDEN_KEY, hidden);
      render();
      return;
    }
    const bellBtn = e.target.closest('[data-watch-key]');
    if (bellBtn) {
      e.preventDefault();
      e.stopPropagation();
      const key = bellBtn.dataset.watchKey;
      const it = filtered.find((f) => rowKey(f) === key);
      if (it) toggleWatch(it);
      render();
      return;
    }
    const card = e.target.closest('.item-card');
    if (!card) return;
    const anyLink = e.target.closest('a');
    if (anyLink) e.preventDefault();
    openDetail(Number(card.dataset.index));
  });

  // ── Detail panel ──
  function openDetail(index) {
    detailIndex = index;
    renderDetail();
    els.itemDetailOverlay.hidden = false;
  }
  function closeDetail() {
    els.itemDetailOverlay.hidden = true;
    detailIndex = -1;
  }
  els.itemDetailClose.addEventListener('click', closeDetail);
  els.itemDetailOverlay.addEventListener('click', (e) => {
    if (e.target === els.itemDetailOverlay) closeDetail();
  });
  document.addEventListener('keydown', (e) => {
    if (els.itemDetailOverlay.hidden) return;
    if (e.key === 'Escape') closeDetail();
    if (e.key === 'ArrowLeft') stepDetail(-1);
    if (e.key === 'ArrowRight') stepDetail(1);
  });
  els.itemDetailPrev.addEventListener('click', () => stepDetail(-1));
  els.itemDetailNext.addEventListener('click', () => stepDetail(1));
  function stepDetail(delta) {
    const next = detailIndex + delta;
    if (next < 0 || next >= filtered.length) return;
    detailIndex = next;
    renderDetail();
  }

  function ebaySoldUrl(q) {
    return `https://www.ebay.com/sch/i.html?_nkw=${encodeURIComponent(q)}&LH_Sold=1&LH_Complete=1`;
  }
  function ebayActiveUrl(q) {
    return `https://www.ebay.com/sch/i.html?_nkw=${encodeURIComponent(q)}`;
  }
  function amazonUrl(q) {
    return `https://www.amazon.com/s?k=${encodeURIComponent(q)}`;
  }
  function walmartUrl(q) {
    return `https://www.walmart.com/search?q=${encodeURIComponent(q)}`;
  }
  function facebookUrl(q) {
    return `https://www.facebook.com/marketplace/search/?query=${encodeURIComponent(q)}`;
  }

  function copyField(label, value) {
    if (!value) return '';
    return `
      <div class="detail-field">
        <span class="detail-field-label">${esc(label)}</span>
        <span class="detail-field-value">${esc(value)}</span>
        <button type="button" class="btn-copy" data-copy-value="${esc(value)}" title="Copy ${esc(label)}">⧉</button>
      </div>`;
  }

  async function renderDetail() {
    const it = filtered[detailIndex];
    if (!it) return;
    els.itemDetailPosition.textContent = `${detailIndex + 1} of ${filtered.length}`;
    els.itemDetailPrev.disabled = detailIndex <= 0;
    els.itemDetailNext.disabled = detailIndex >= filtered.length - 1;

    const price = curPrice(it);
    const searchTerm = it.model || it.upc || it.title || '';
    const url = it.url || `https://www.homedepot.com/p/${it.itemId}`;
    const nearby = allItems
      .filter((r) => r.itemId === it.itemId && String(r.storeId) !== String(it.storeId) && r.storeQuantity > 0)
      .sort((a, b) => (a.storeDistanceMiles ?? Infinity) - (b.storeDistanceMiles ?? Infinity));

    els.itemDetailBody.innerHTML = `
      <div class="detail-image">
        ${it.image ? `<img src="${esc(it.image)}" alt="${esc(it.title || '')}" />` : '<span class="item-thumb-placeholder">🏷️</span>'}
      </div>
      <div class="detail-title">${esc(it.title || 'Untitled item')}</div>
      <div class="detail-meta-line">${esc(it.brand || '')}${it.department ? ` · ${esc(it.department)}` : ''}${it.categoryPath ? ` · ${esc(it.categoryPath)}` : ''}</div>
      <div class="detail-prices">
        <span class="price-clearance">${fmtMoney(price)}</span>
        ${it.regularPrice != null ? `<span class="price-regular">${fmtMoney(it.regularPrice)}</span>` : ''}
      </div>
      <div class="detail-markdown-stage">
        ${it.markdownFlag ? `Markdown stage: ${esc(it.markdownFlag)}` : 'Markdown stage: not yet marked down'}
        · Penny Score ${it.pennyScore ?? 0}% · ${it.isGhost ? '👻 Ghost (qty unchanged 3+ weeks)' : ''}
      </div>
      <button type="button" class="ghost-flag-btn${ghostFlags.has(rowKey(it)) ? ' flagged' : ''}" data-ghost-flag="${esc(rowKey(it))}">
        ${ghostFlags.has(rowKey(it)) ? '✓ Flagged as ghost' : 'Flag as ghost'}
      </button>

      <div class="detail-fields">
        ${copyField('Store SKU', it.storeSku)}
        ${copyField('Internet #', it.itemId)}
        ${copyField('Model', it.model)}
        ${copyField('UPC', it.upc)}
        ${it.aisle || it.bay ? copyField('Location', `Aisle ${it.aisle || '?'}, Bay ${it.bay || '?'}`) : ''}
      </div>

      ${it.upc ? `<div class="detail-barcode"><svg id="detailBarcodeSvg"></svg></div>` : ''}

      <div class="detail-links">
        <a class="item-link" href="${esc(url)}" target="_blank" rel="noopener">View on homedepot.com</a>
        <a class="item-link secondary" href="${esc(ebaySoldUrl(searchTerm))}" target="_blank" rel="noopener">eBay sold</a>
        <a class="item-link secondary" href="${esc(ebayActiveUrl(searchTerm))}" target="_blank" rel="noopener">eBay active</a>
        <a class="item-link secondary" href="${esc(amazonUrl(searchTerm))}" target="_blank" rel="noopener">Amazon</a>
        <a class="item-link secondary" href="${esc(walmartUrl(searchTerm))}" target="_blank" rel="noopener">Walmart</a>
        <a class="item-link secondary" href="${esc(facebookUrl(it.model || it.title || ''))}" target="_blank" rel="noopener">Facebook Marketplace</a>
      </div>

      <div class="detail-section">
        <h3>This store</h3>
        <div class="detail-store-row">
          <div class="detail-store-name">${esc(it.storeName || '')} #${esc(it.storeId || '')}</div>
          <div class="detail-store-meta">${it.storeQuantity} in stock${it.storeDistanceMiles != null ? ` · ${it.storeDistanceMiles} mi from Greenfield` : ''}</div>
          <div class="detail-store-verified">Checked ${it.checkedAt ? new Date(it.checkedAt).toLocaleDateString() : 'unknown'}</div>
        </div>
      </div>

      ${nearby.length ? `
      <div class="detail-section">
        <h3>Nearby stores carrying this item</h3>
        <div class="detail-nearby-list">
          ${nearby.map((r) => `
            <div class="detail-nearby-row">
              <span>${esc(r.storeName)} #${esc(r.storeId)} (${r.storeDistanceMiles ?? '?'} mi) · ${fmtMoney(curPrice(r))} · ${r.storeQuantity} left</span>
              <a href="https://www.homedepot.com/l/${esc(r.storeName.replace(/\s+/g, '-'))}/${esc(r.storeState)}/${esc(r.storeCity.replace(/\s+/g, '-'))}/${esc(r.storeZip)}/${esc(r.storeId)}" target="_blank" rel="noopener">Store page</a>
            </div>`).join('')}
        </div>
      </div>` : ''}

      <div class="detail-section">
        <h3>Price &amp; stock history</h3>
        <div class="chart-range-tabs" id="chartRangeTabs">
          <button type="button" class="chart-range-tab" data-range="7">7D</button>
          <button type="button" class="chart-range-tab active" data-range="30">1M</button>
          <button type="button" class="chart-range-tab" data-range="90">3M</button>
          <button type="button" class="chart-range-tab" data-range="365">1Y</button>
        </div>
        <div id="chartContainer"><p class="detail-chart-empty">Loading…</p></div>
      </div>
    `;

    if (it.upc) {
      if (window.JsBarcode) {
        try {
          window.JsBarcode('#detailBarcodeSvg', String(it.upc), { format: 'CODE128', height: 40, fontSize: 12, margin: 4 });
        } catch {
          document.querySelector('.detail-barcode').innerHTML = `<div class="detail-barcode-note">Could not render a barcode for ${esc(it.upc)}.</div>`;
        }
      } else {
        document.querySelector('.detail-barcode').innerHTML = `<div class="detail-barcode-note">Barcode library didn't load -- UPC is ${esc(it.upc)}.</div>`;
      }
    }

    loadChart(it, 30);
  }

  els.itemDetailBody.addEventListener('click', async (e) => {
    const copyBtn = e.target.closest('[data-copy-value]');
    if (copyBtn) {
      try {
        await navigator.clipboard.writeText(copyBtn.dataset.copyValue);
        const original = copyBtn.textContent;
        copyBtn.textContent = '✓';
        copyBtn.classList.add('copied');
        setTimeout(() => {
          copyBtn.textContent = original;
          copyBtn.classList.remove('copied');
        }, 1200);
      } catch {
        alert('Clipboard access was blocked.');
      }
      return;
    }
    const ghostBtn = e.target.closest('[data-ghost-flag]');
    if (ghostBtn) {
      const key = ghostBtn.dataset.ghostFlag;
      if (ghostFlags.has(key)) ghostFlags.delete(key);
      else ghostFlags.add(key);
      saveSet(GHOST_FLAG_KEY, ghostFlags);
      renderDetail();
      render();
      return;
    }
    const rangeBtn = e.target.closest('[data-range]');
    if (rangeBtn) {
      document.querySelectorAll('.chart-range-tab').forEach((t) => t.classList.remove('active'));
      rangeBtn.classList.add('active');
      const it = filtered[detailIndex];
      if (it) loadChart(it, Number(rangeBtn.dataset.range));
    }
  });

  const rollupCache = new Map();
  async function loadChart(it, rangeDays) {
    const container = document.getElementById('chartContainer');
    if (!container) return;
    let rollup = rollupCache.get(it.storeId);
    if (!rollup) {
      rollup = await loadJson(`data/full-history/rollup/${it.storeId}.json`, {});
      rollupCache.set(it.storeId, rollup);
    }
    const series = (rollup[it.itemId] || []).filter((pt) => {
      const ageDays = (Date.now() - new Date(pt.date).getTime()) / (24 * 60 * 60 * 1000);
      return ageDays <= rangeDays;
    });
    if (!series.length) {
      container.innerHTML = '<p class="detail-chart-empty">Not enough history yet for this range.</p>';
      return;
    }
    container.innerHTML = renderChartSvg(series);
  }

  function renderChartSvg(series) {
    const w = 320, h = 110, pad = 8;
    const prices = series.map((p) => p.price).filter((p) => p != null);
    if (!prices.length) return '<p class="detail-chart-empty">No price data for this range.</p>';
    const min = Math.min(...prices), max = Math.max(...prices);
    const range = max - min || 1;
    const stepX = (w - pad * 2) / Math.max(1, series.length - 1);
    const points = series
      .map((p, i) => {
        const x = pad + i * stepX;
        const y = p.price == null ? null : pad + (h - pad * 2) * (1 - (p.price - min) / range);
        return y == null ? null : `${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .filter(Boolean)
      .join(' ');
    const first = series[0], last = series[series.length - 1];
    return `
      <svg class="detail-chart" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none">
        <polyline points="${points}" fill="none" stroke="#f96302" stroke-width="2" />
      </svg>
      <div class="detail-meta-line">${first.date} (${fmtMoney(first.price)}) → ${last.date} (${fmtMoney(last.price)})</div>`;
  }

  init();
})();
