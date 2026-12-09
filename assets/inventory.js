(function () {
  const DRAFT_KEY = 'hd-inventory-draft-v1';

  const els = {
    totSpent: document.getElementById('totSpent'),
    totSold: document.getElementById('totSold'),
    totProfit: document.getElementById('totProfit'),
    totUnsold: document.getElementById('totUnsold'),
    invItems: document.getElementById('invItems'),
    addItemForm: document.getElementById('addItemForm'),
    btnExport: document.getElementById('btnExport'),
    btnCopy: document.getElementById('btnCopy'),
    btnDiscardDraft: document.getElementById('btnDiscardDraft'),
    draftNote: document.getElementById('draftNote'),
  };

  let data = { items: [] };
  let usingDraft = false;

  function fmtMoney(n) {
    return n == null || !Number.isFinite(n) ? '—' : `$${n.toFixed(2)}`;
  }

  function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  // Per-item derived figures. Shipping/fees are only ever what the SELLER
  // actually paid (recorded per sale) -- eBay sales here are "+ buyer-paid
  // shipping" so that leg normally stays $0 unless a sale record says
  // otherwise.
  function itemStats(it) {
    const qtySold = (it.sales || []).reduce((s, sale) => s + (Number(sale.qty) || 0), 0);
    const qtyRemaining = (Number(it.qtyBought) || 0) - qtySold;
    const revenue = (it.sales || []).reduce((s, sale) => s + (Number(sale.qty) || 0) * (Number(sale.soldPrice) || 0), 0);
    const fees = (it.sales || []).reduce((s, sale) => s + (Number(sale.fees) || 0), 0);
    const shipping = (it.sales || []).reduce((s, sale) => s + (Number(sale.shipping) || 0), 0);
    const costBasisSold = qtySold * (Number(it.cost) || 0);
    const profit = revenue - fees - shipping - costBasisSold;
    const unsoldValue = qtyRemaining * (Number(it.cost) || 0);
    const spent = (Number(it.cost) || 0) * (Number(it.qtyBought) || 0);
    return { qtySold, qtyRemaining, revenue, fees, shipping, costBasisSold, profit, unsoldValue, spent };
  }

  function renderTotals() {
    let spent = 0, sold = 0, profit = 0, unsold = 0;
    for (const it of data.items) {
      const s = itemStats(it);
      spent += s.spent;
      sold += s.revenue;
      profit += s.profit;
      unsold += s.unsoldValue;
    }
    els.totSpent.textContent = fmtMoney(spent);
    els.totSold.textContent = fmtMoney(sold);
    els.totProfit.textContent = fmtMoney(profit);
    els.totProfit.style.color = profit >= 0 ? 'var(--success)' : 'var(--danger)';
    els.totUnsold.textContent = fmtMoney(unsold);
  }

  function listedOnLabel(it) {
    const on = it.listedOn || [];
    const parts = [];
    if (on.includes('ebay')) parts.push(`eBay ${fmtMoney(it.ebayListPrice)}${it.ebayListedQty != null ? ` (${it.ebayListedQty} listed)` : ''}`);
    if (on.includes('fb')) parts.push(`FB ${fmtMoney(it.fbListPrice)}`);
    return parts.join(' · ') || '—';
  }

  function saleRowHtml(it, sale, idx) {
    return `
      <tr data-sale-idx="${idx}">
        <td>${esc(sale.channel || '')}</td>
        <td>${sale.qty ?? 1}</td>
        <td>${fmtMoney(sale.soldPrice)}</td>
        <td>${sale.soldDate ? esc(sale.soldDate) : '—'}</td>
        <td>${fmtMoney(sale.fees)}</td>
        <td>${fmtMoney(sale.shipping)}</td>
        <td><button type="button" class="btn-link danger" data-action="delete-sale" data-item="${esc(it.id)}" data-idx="${idx}">Remove</button></td>
      </tr>`;
  }

  function itemCardHtml(it) {
    const s = itemStats(it);
    return `
      <article class="card inv-item" data-item-id="${esc(it.id)}">
        <div class="inv-item-head">
          <div>
            <div class="inv-item-name">${esc(it.name)}</div>
            <div class="inv-item-meta">SKU ${esc(it.sku || '—')} · ${esc(it.store || 'store unknown')} · cost ${fmtMoney(it.cost)}/unit</div>
            <div class="inv-item-meta">Listed: ${listedOnLabel(it)}</div>
          </div>
          <button type="button" class="btn-link danger" data-action="delete-item" data-item="${esc(it.id)}">Delete item</button>
        </div>

        <div class="inv-item-stats">
          <span>Bought <strong>${it.qtyBought ?? 0}</strong></span>
          <span>Sold <strong>${s.qtySold}</strong></span>
          <span>Remaining <strong>${s.qtyRemaining}</strong></span>
          <span>Revenue <strong>${fmtMoney(s.revenue)}</strong></span>
          <span>Profit <strong style="color:${s.profit >= 0 ? 'var(--success)' : 'var(--danger)'}">${fmtMoney(s.profit)}</strong></span>
          <span>Unsold value <strong>${fmtMoney(s.unsoldValue)}</strong></span>
        </div>

        ${
          it.sales && it.sales.length
            ? `<table class="inv-sales-table">
                <thead><tr><th>Channel</th><th>Qty</th><th>Sold $</th><th>Date</th><th>Fees</th><th>Ship (seller)</th><th></th></tr></thead>
                <tbody>${it.sales.map((sale, idx) => saleRowHtml(it, sale, idx)).join('')}</tbody>
              </table>`
            : '<p class="inv-no-sales">No sales recorded yet.</p>'
        }

        <form class="inv-sale-form" data-item="${esc(it.id)}">
          <select name="channel">
            <option value="ebay">eBay</option>
            <option value="fb">FB</option>
          </select>
          <input type="number" name="qty" placeholder="Qty" min="1" step="1" value="1" required />
          <input type="number" name="soldPrice" placeholder="Sold $" min="0" step="0.01" required />
          <input type="date" name="soldDate" />
          <input type="number" name="fees" placeholder="Fees $" min="0" step="0.01" />
          <input type="number" name="shipping" placeholder="Ship $ (you paid)" min="0" step="0.01" />
          <button type="submit" class="btn btn-small">Record sale</button>
        </form>
      </article>`;
  }

  function render() {
    renderTotals();
    els.invItems.innerHTML = data.items.map(itemCardHtml).join('') || '<p class="empty">No items yet — add one above.</p>';
  }

  function saveDraft() {
    localStorage.setItem(DRAFT_KEY, JSON.stringify({ savedAt: new Date().toISOString(), data }));
    usingDraft = true;
    updateDraftBanner();
  }

  function updateDraftBanner() {
    if (usingDraft) {
      els.btnDiscardDraft.hidden = false;
      els.draftNote.hidden = false;
      els.draftNote.textContent = 'Showing an unsaved draft from this browser, not yet exported.';
    } else {
      els.btnDiscardDraft.hidden = true;
      els.draftNote.hidden = true;
    }
  }

  function exportJson() {
    return JSON.stringify({ items: data.items }, null, 2);
  }

  els.btnExport.addEventListener('click', () => {
    const blob = new Blob([exportJson()], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'inventory.json';
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  });

  els.btnCopy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(exportJson());
      els.btnCopy.textContent = 'Copied!';
      setTimeout(() => (els.btnCopy.textContent = 'Copy JSON'), 1500);
    } catch {
      alert('Clipboard access was blocked -- use Download instead.');
    }
  });

  els.btnDiscardDraft.addEventListener('click', async () => {
    localStorage.removeItem(DRAFT_KEY);
    usingDraft = false;
    await loadBaseline();
    render();
    updateDraftBanner();
  });

  els.addItemForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    const listedOn = [];
    if (f.get('listedEbay')) listedOn.push('ebay');
    if (f.get('listedFb')) listedOn.push('fb');
    const name = String(f.get('name') || '').trim();
    const item = {
      id: `${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}-${Date.now()}`,
      name,
      sku: String(f.get('sku') || '').trim(),
      store: String(f.get('store') || '').trim(),
      cost: Number(f.get('cost')) || 0,
      qtyBought: Number(f.get('qtyBought')) || 0,
      listedOn,
      ebayListPrice: f.get('ebayListPrice') ? Number(f.get('ebayListPrice')) : null,
      ebayListedQty: f.get('ebayListedQty') ? Number(f.get('ebayListedQty')) : null,
      ebayShippingPaidBy: 'buyer',
      fbListPrice: f.get('fbListPrice') ? Number(f.get('fbListPrice')) : null,
      notes: '',
      sales: [],
    };
    data.items.push(item);
    e.target.reset();
    saveDraft();
    render();
  });

  els.invItems.addEventListener('submit', (e) => {
    const form = e.target.closest('.inv-sale-form');
    if (!form) return;
    e.preventDefault();
    const itemId = form.dataset.item;
    const it = data.items.find((x) => x.id === itemId);
    if (!it) return;
    const f = new FormData(form);
    it.sales = it.sales || [];
    it.sales.push({
      channel: f.get('channel'),
      qty: Number(f.get('qty')) || 1,
      soldPrice: Number(f.get('soldPrice')) || 0,
      soldDate: f.get('soldDate') || new Date().toISOString().slice(0, 10),
      fees: f.get('fees') ? Number(f.get('fees')) : 0,
      shipping: f.get('shipping') ? Number(f.get('shipping')) : 0,
    });
    saveDraft();
    render();
  });

  els.invItems.addEventListener('click', (e) => {
    const delSale = e.target.closest('[data-action="delete-sale"]');
    if (delSale) {
      const it = data.items.find((x) => x.id === delSale.dataset.item);
      if (it) {
        it.sales.splice(Number(delSale.dataset.idx), 1);
        saveDraft();
        render();
      }
      return;
    }
    const delItem = e.target.closest('[data-action="delete-item"]');
    if (delItem) {
      if (!confirm('Remove this item and all its recorded sales from the draft?')) return;
      data.items = data.items.filter((x) => x.id !== delItem.dataset.item);
      saveDraft();
      render();
    }
  });

  async function loadBaseline() {
    const res = await fetch('data/inventory.json', { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    data = await res.json();
    if (!Array.isArray(data.items)) data.items = [];
  }

  async function init() {
    try {
      const draftRaw = localStorage.getItem(DRAFT_KEY);
      if (draftRaw) {
        const draft = JSON.parse(draftRaw);
        data = draft.data;
        usingDraft = true;
      } else {
        await loadBaseline();
      }
    } catch {
      await loadBaseline().catch(() => {
        data = { items: [] };
      });
    }
    render();
    updateDraftBanner();
  }

  init();
})();
