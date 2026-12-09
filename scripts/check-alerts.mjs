#!/usr/bin/env node
// Checks starred items (data/starred.json) against the current clearance
// data for three conditions -- price drop, hits the $0.03 penny price, or
// stock down to a low threshold -- and pushes a phone notification via
// ntfy.sh (https://ntfy.sh/<topic>, no account needed) for each one found.
//
// A starred item can be carried at several stores; each (key, storeId)
// pair is tracked separately in data/alert-state.json so a condition only
// fires on the TRANSITION into it (e.g. qty going from 5 to 2), not every
// run while it stays true -- otherwise every scheduled scan that still
// sees a penny item would re-alert the same thing.
//
// Deliberately NOT wired to fire automatically after scan.yml (no
// workflow_run trigger) -- workflow_dispatch only until you're happy with
// what it sends. DRY_RUN=true (the default here) logs what would be sent
// without calling ntfy.sh at all.
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { loadJson } from './clearance-store.mjs';
import { pullLatestData } from './git-sync.mjs';

const DATA_DIR = path.join(import.meta.dirname, '..', 'data');
const CLEARANCE_FILE = path.join(DATA_DIR, 'clearance.json');
const STARRED_FILE = path.join(DATA_DIR, 'starred.json');
const ALERT_STATE_FILE = path.join(DATA_DIR, 'alert-state.json');

const NTFY_TOPIC = (process.env.NTFY_TOPIC || '').trim();
const DRY_RUN = String(process.env.DRY_RUN ?? 'true').toLowerCase() !== 'false';
const PENNY_PRICE = 0.03;

function stateKey(starredKey, storeId) {
  return `${starredKey}__${storeId}`;
}

function matchesStarred(row, starredKey) {
  return String(row.storeSku) === starredKey || String(row.itemId) === starredKey;
}

async function sendNtfy(message, title) {
  if (DRY_RUN || !NTFY_TOPIC) {
    console.log(`  [DRY RUN${NTFY_TOPIC ? '' : ', no NTFY_TOPIC set'}] would notify: ${title} -- ${message}`);
    return;
  }
  const res = await fetch(`https://ntfy.sh/${encodeURIComponent(NTFY_TOPIC)}`, {
    method: 'POST',
    headers: { Title: title, Priority: 'high', Tags: 'homedepot' },
    body: message,
  });
  if (!res.ok) {
    console.error(`  ntfy.sh push failed: HTTP ${res.status} ${(await res.text().catch(() => '')).slice(0, 200)}`);
  } else {
    console.log(`  sent: ${title} -- ${message}`);
  }
}

async function main() {
  pullLatestData();
  const clearance = await loadJson(CLEARANCE_FILE, { items: [] });
  const starred = await loadJson(STARRED_FILE, { items: [] });
  const state = await loadJson(ALERT_STATE_FILE, {});

  if (!starred.items || !starred.items.length) {
    console.log('No starred items in data/starred.json -- nothing to check.');
    return;
  }

  let alertCount = 0;

  for (const s of starred.items) {
    const matches = (clearance.items || []).filter((row) => matchesStarred(row, s.key));
    if (!matches.length) continue;

    for (const row of matches) {
      const key = stateKey(s.key, row.storeId);
      const prev = state[key] || null;
      const price = row.clearancePrice ?? row.price ?? null;
      const qty = row.storeQuantity ?? null;
      const lowStockThreshold = s.lowStockThreshold ?? 2;
      const label = `${row.title || s.label || s.key} @ ${row.storeName || row.storeId}`;

      if (s.priceDropAlert !== false && price != null && prev?.price != null && price < prev.price) {
        alertCount += 1;
        await sendNtfy(`${label}: price dropped $${prev.price.toFixed(2)} -> $${price.toFixed(2)}`, '📉 Price drop');
      }

      if (s.pennyAlert !== false && price != null && price <= PENNY_PRICE && !(prev?.price != null && prev.price <= PENNY_PRICE)) {
        alertCount += 1;
        await sendNtfy(`${label}: now $${price.toFixed(2)} (penny)`, '🪙 Penny item');
      }

      if (
        qty != null &&
        qty > 0 &&
        qty <= lowStockThreshold &&
        !(prev?.qty != null && prev.qty <= lowStockThreshold)
      ) {
        alertCount += 1;
        await sendNtfy(`${label}: only ${qty} left`, '⚠️ Low stock');
      }

      state[key] = { price, qty, checkedAt: new Date().toISOString() };
    }
  }

  await writeFile(ALERT_STATE_FILE, JSON.stringify(state, null, 2) + '\n');
  console.log(`\nSUMMARY: ${alertCount} alert(s) ${DRY_RUN ? 'would have been sent (dry run)' : 'sent'}.`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
