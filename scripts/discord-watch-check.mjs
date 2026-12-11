#!/usr/bin/env node
// Checks bell-watched items (data/user-watchlist.json -- exported from the
// catalog page's bell button, same manual export+commit pattern as
// data/starred.json/check-alerts.mjs) against data/full-clearance.json for
// two conditions -- price drop or quantity hitting 0 -- and posts a
// Discord webhook alert for each one found.
//
// Deliberately separate from data/watchlist.json (the SKU-discovery
// candidate list scan-clearance.mjs/cross-store-check.mjs/
// discover-skus.mjs already use, with its own established meaning) --
// this is a different, user-facing "things I'm personally watching" list,
// so it gets its own file to avoid colliding with that one's semantics.
//
// Each (key, storeId) pair is tracked in data/discord-alert-state.json so a
// condition only fires on the TRANSITION into it (price went down, qty hit
// 0), not every run while it stays true.
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { loadJson } from './full-catalog-store.mjs';
import { pullLatestData } from './git-sync.mjs';

const DATA_DIR = path.join(import.meta.dirname, '..', 'data');
const FULL_CLEARANCE_FILE = path.join(DATA_DIR, 'full-clearance.json');
const USER_WATCHLIST_FILE = path.join(DATA_DIR, 'user-watchlist.json');
const ALERT_STATE_FILE = path.join(DATA_DIR, 'discord-alert-state.json');

const DISCORD_WEBHOOK_URL = (process.env.DISCORD_WEBHOOK_URL || '').trim();
const DRY_RUN = String(process.env.DRY_RUN ?? 'false').toLowerCase() === 'true';

function stateKey(key, storeId) {
  return `${key}__${storeId}`;
}

function matchesWatched(row, key) {
  return String(row.storeSku) === key || String(row.itemId) === key;
}

async function sendDiscord(title, description, color) {
  if (DRY_RUN || !DISCORD_WEBHOOK_URL) {
    console.log(`  [DRY RUN${DISCORD_WEBHOOK_URL ? '' : ', no DISCORD_WEBHOOK_URL set'}] would post: ${title} -- ${description}`);
    return;
  }
  const res = await fetch(DISCORD_WEBHOOK_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ embeds: [{ title, description, color, timestamp: new Date().toISOString() }] }),
  });
  if (!res.ok) {
    console.error(`  Discord webhook failed: HTTP ${res.status} ${(await res.text().catch(() => '')).slice(0, 200)}`);
  } else {
    console.log(`  posted: ${title} -- ${description}`);
  }
}

async function main() {
  pullLatestData();
  const catalog = await loadJson(FULL_CLEARANCE_FILE, { items: [] });
  const watchlist = await loadJson(USER_WATCHLIST_FILE, { items: [] });
  const state = await loadJson(ALERT_STATE_FILE, {});

  if (!watchlist.items?.length) {
    console.log('No bell-watched items in data/user-watchlist.json -- nothing to check.');
    return;
  }

  let alertCount = 0;

  for (const w of watchlist.items) {
    const matches = (catalog.items || []).filter((row) => matchesWatched(row, w.key));
    if (!matches.length) continue;

    for (const row of matches) {
      const key = stateKey(w.key, row.storeId);
      const prev = state[key] || null;
      const price = row.clearancePrice ?? row.price ?? null;
      const qty = row.storeQuantity ?? null;
      const label = `${row.title || w.label || w.key} @ ${row.storeName || row.storeId}`;

      if (price != null && prev?.price != null && price < prev.price) {
        alertCount += 1;
        await sendDiscord('📉 Price Drop Alert', `**${label}**\n$${prev.price.toFixed(2)} → $${price.toFixed(2)}`, 0xf96302);
      }

      if (qty === 0 && !(prev?.qty === 0)) {
        alertCount += 1;
        await sendDiscord('📦 Out of Stock Alert', `**${label}**\nNow showing 0 in stock (was ${prev?.qty ?? 'unknown'}).`, 0xc0392b);
      }

      state[key] = { price, qty, checkedAt: new Date().toISOString() };
    }
  }

  await writeFile(ALERT_STATE_FILE, JSON.stringify(state, null, 2));
  console.log(`\nSUMMARY: ${alertCount} alert(s) ${DRY_RUN ? 'would have been sent (dry run)' : 'sent'}.`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
