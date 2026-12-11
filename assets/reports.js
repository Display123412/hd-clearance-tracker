(() => {
  const els = {
    lastUpdated: document.getElementById('lastUpdated'),
    rZip: document.getElementById('rZip'),
    rLabel: document.getElementById('rLabel'),
    btnRunReport: document.getElementById('btnRunReport'),
    builderError: document.getElementById('builderError'),
    resultCard: document.getElementById('resultCard'),
    resultTitle: document.getElementById('resultTitle'),
    resultStoresTable: document.getElementById('resultStoresTable'),
    resultStats: document.getElementById('resultStats'),
    btnExportCsv: document.getElementById('btnExportCsv'),
    btnSaveReport: document.getElementById('btnSaveReport'),
    pastReportsPanel: document.getElementById('pastReportsPanel'),
    pastReportsCount: document.getElementById('pastReportsCount'),
    pastReportsTable: document.getElementById('pastReportsTable'),
    pastReportsEmpty: document.getElementById('pastReportsEmpty'),
  };

  const NEAREST_STORE_COUNT = 8;
  const PAST_REPORTS_KEY = 'hd-catalog-past-reports-v1';

  function esc(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function fmtMoney(n) {
    return n == null ? '—' : `$${Number(n).toFixed(2)}`;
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

  function haversineMiles(a, b) {
    const R = 3958.8;
    const toRad = (d) => (d * Math.PI) / 180;
    const dLat = toRad(b.lat - a.lat);
    const dLon = toRad(b.lon - a.lon);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2;
    return R * 2 * Math.asin(Math.sqrt(h));
  }

  async function geocodeZip(zip) {
    try {
      const res = await fetch(`https://api.zippopotam.us/us/${encodeURIComponent(zip)}`);
      if (!res.ok) return null;
      const data = await res.json();
      const place = data.places?.[0];
      return place ? { lat: parseFloat(place.latitude), lon: parseFloat(place.longitude) } : null;
    } catch {
      return null;
    }
  }

  let stores = [];
  let catalog = { items: [] };

  async function init() {
    const [storesPayload, catalogPayload] = await Promise.all([
      loadJson('data/stores.json', { stores: [] }),
      loadJson('data/full-clearance.json', { items: [] }),
    ]);
    stores = storesPayload.stores || [];
    catalog = catalogPayload || { items: [] };
    els.lastUpdated.textContent = catalog.lastUpdated
      ? `Catalog data as of ${new Date(catalog.lastUpdated).toLocaleString()}`
      : 'No catalog data yet';
    renderPastReports();
  }

  function loadPastReports() {
    try {
      return JSON.parse(localStorage.getItem(PAST_REPORTS_KEY) || '[]');
    } catch {
      return [];
    }
  }
  function savePastReports(list) {
    localStorage.setItem(PAST_REPORTS_KEY, JSON.stringify(list));
  }

  let lastReport = null;

  els.btnRunReport.addEventListener('click', async () => {
    els.builderError.hidden = true;
    const zip = els.rZip.value.trim();
    if (!/^\d{5}$/.test(zip)) {
      els.builderError.hidden = false;
      els.builderError.textContent = 'Enter a valid 5-digit ZIP code.';
      return;
    }
    els.btnRunReport.disabled = true;
    els.btnRunReport.textContent = 'Looking up…';
    const coords = await geocodeZip(zip);
    els.btnRunReport.disabled = false;
    els.btnRunReport.textContent = 'Run report';
    if (!coords) {
      els.builderError.hidden = false;
      els.builderError.textContent = `Could not look up ZIP ${zip} -- check it and try again.`;
      return;
    }

    const withDistance = stores
      .filter((s) => s.lat != null && s.lon != null)
      .map((s) => ({ ...s, distanceFromZip: Math.round(haversineMiles(coords, s) * 10) / 10 }))
      .sort((a, b) => a.distanceFromZip - b.distanceFromZip);
    const nearest = withDistance.slice(0, NEAREST_STORE_COUNT);
    const nearestIds = new Set(nearest.map((s) => String(s.storeId)));

    const items = catalog.items.filter((it) => nearestIds.has(String(it.storeId)));
    const totalSavings = items.reduce((sum, it) => {
      const price = it.clearancePrice ?? it.price;
      const saved = it.regularPrice != null && price != null ? it.regularPrice - price : 0;
      return sum + Math.max(0, saved) * (it.storeQuantity || 0);
    }, 0);

    lastReport = {
      label: els.rLabel.value.trim() || `Near ${zip}`,
      zip,
      storeIds: [...nearestIds],
      storeNames: nearest.map((s) => `${s.storeName} #${s.storeId}`),
      itemCount: items.length,
      totalSavings,
      generatedAt: new Date().toISOString(),
      items,
    };

    els.resultCard.hidden = false;
    els.resultTitle.textContent = `${lastReport.label} (ZIP ${zip})`;
    els.resultStoresTable.innerHTML = nearest
      .map((s) => {
        const count = items.filter((it) => String(it.storeId) === String(s.storeId)).length;
        return `<tr><td>${esc(s.storeName)} #${esc(s.storeId)}</td><td>${s.distanceFromZip} mi</td><td>${count} item(s)${count === 0 ? ' -- not currently covered by the Full Catalog Pull' : ''}</td></tr>`;
      })
      .join('');
    els.resultStats.innerHTML = `
      <span><strong>${items.length}</strong> items</span>
      <span><strong>${fmtMoney(totalSavings)}</strong> total potential savings</span>
      <span>Store IDs: <code>${nearest.map((s) => s.storeId).join(' ')}</code></span>
    `;
  });

  els.btnExportCsv.addEventListener('click', () => {
    if (!lastReport) return;
    const headers = ['itemId', 'storeId', 'storeName', 'title', 'brand', 'model', 'price', 'regularPrice', 'discountPercent', 'storeQuantity', 'department', 'firstSeenClearance', 'pennyScore', 'isGhost'];
    const rows = lastReport.items.map((it) =>
      headers
        .map((h) => {
          const v = h === 'price' ? it.clearancePrice ?? it.price : it[h];
          const s = v == null ? '' : String(v);
          return `"${s.replace(/"/g, '""')}"`;
        })
        .join(',')
    );
    const csv = [headers.join(','), ...rows].join('\n');
    const blob = new Blob([csv], { type: 'text/csv' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `report-${lastReport.zip}-${lastReport.generatedAt.slice(0, 10)}.csv`;
    a.click();
  });

  els.btnSaveReport.addEventListener('click', () => {
    if (!lastReport) return;
    const list = loadPastReports();
    list.unshift({
      label: lastReport.label,
      zip: lastReport.zip,
      storeIds: lastReport.storeIds,
      storeNames: lastReport.storeNames,
      itemCount: lastReport.itemCount,
      totalSavings: lastReport.totalSavings,
      generatedAt: lastReport.generatedAt,
    });
    savePastReports(list.slice(0, 50));
    renderPastReports();
    els.btnSaveReport.textContent = 'Saved!';
    setTimeout(() => (els.btnSaveReport.textContent = '★ Save to Past reports'), 1500);
  });

  function renderPastReports() {
    const list = loadPastReports();
    els.pastReportsCount.textContent = list.length ? `(${list.length})` : '';
    els.pastReportsEmpty.hidden = list.length !== 0;
    els.pastReportsTable.innerHTML = list
      .map(
        (r, i) => `
      <tr>
        <td>${esc(r.label)}</td>
        <td>${esc(r.storeNames.join(', '))}</td>
        <td>${r.itemCount} item(s)</td>
        <td>${fmtMoney(r.totalSavings)}</td>
        <td class="checked-at">${new Date(r.generatedAt).toLocaleString()}</td>
        <td><button type="button" class="btn-link danger" data-remove-report="${i}">Remove</button></td>
      </tr>`
      )
      .join('');
  }

  els.pastReportsTable.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-remove-report]');
    if (!btn) return;
    const list = loadPastReports();
    list.splice(Number(btn.dataset.removeReport), 1);
    savePastReports(list);
    renderPastReports();
  });

  init();
})();
