#!/usr/bin/env node
// One-off discovery tool (workflow_dispatch only, no schedule): finds the
// closest real Home Depot store to a given zip, via the same
// runActor({mode:'stores'}) call build-stores.mjs uses -- never guesses a
// storeId (this project's standing rule: a guessed Home Depot identifier
// is unreliable and must be hand-verified). Logs candidates for a human
// to pick from; does not write any data file itself.
import { runActor } from './apify-client.mjs';

const TARGETS = [
  { zip: '60601', state: 'IL', label: 'Chicago' },
  { zip: '43215', state: 'OH', label: 'Columbus' },
  { zip: '45202', state: 'OH', label: 'Cincinnati' },
  { zip: '45402', state: 'OH', label: 'Dayton' },
];

async function main() {
  for (const target of TARGETS) {
    console.log(`\n== ${target.label}, ${target.state} (zip ${target.zip}) ==`);
    let result;
    try {
      result = await runActor({ mode: 'stores', zipCode: target.zip, maxStores: 8, radiusMiles: 15 });
    } catch (err) {
      console.error(`  FAILED: ${err.message.slice(0, 300)}`);
      continue;
    }
    const rows = (Array.isArray(result.items) ? result.items : []).filter(
      (r) => String(r.state || '').trim().toUpperCase() === target.state
    );
    for (const r of rows) {
      console.log(`  ${r.storeId}\t${r.storeName}\t${r.street}, ${r.city}, ${r.state} ${r.zip}\t${r.distanceMiles} mi\t${r.url}`);
    }
    if (!rows.length) console.log('  (no stores returned for this state at this zip)');
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
