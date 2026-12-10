// Gate for the rolling per-item sku-check (scripts/sku-check.mjs).
// "Enabled" requires ALL of:
//   1. data/benchmark-result.json shows passed:true -- i.e.
//      scripts/stock-check-benchmark.mjs has actually been run (now
//      automatically, by the auto-benchmark scan.yml job the first
//      unblocked night -- see scripts/check-benchmark-needed.mjs) and
//      stock_check returned Scavenger's hidden clearance price for at
//      least most of the 14 benchmark items. Missing file = not run yet
//      = disabled.
//   2. The benchmark was run on an EARLIER UTC date than today, not
//      tonight -- so there's always at least a one-night gap between
//      "benchmark passed" and "sku-check turns on", never a same-run
//      race against the auto-benchmark job that produced the result.
//   3. s_actors hasn't hit the Home Depot block TODAY (same check-
//      blocked-tonight.mjs semantics, same shared file) -- stock_check
//      goes through the exact same actor (s_actors/home-depot-scraper)
//      as the main search-mode scans, so a block there means a
//      stock_check call right now would just walk into the same wall.
//
// Never writes to data/scan-status.json itself (read-only), for the same
// reason check-fallback-needed.mjs doesn't: nothing here should be able
// to affect the s_actors jobs' own gate.
import { appendFileSync } from 'node:fs';
import path from 'node:path';
import { loadJson } from './clearance-store.mjs';
import { SCAN_STATUS_FILE } from './scan-status.mjs';
import { pullLatestData } from './git-sync.mjs';

const BENCHMARK_RESULT_FILE = path.join(import.meta.dirname, '..', 'data', 'benchmark-result.json');

function writeOutput(name, value) {
  console.log(`${name}=${value}`);
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
  }
}

async function main() {
  pullLatestData();

  const benchmark = await loadJson(BENCHMARK_RESULT_FILE, null);
  if (!benchmark) {
    console.log('data/benchmark-result.json not found -- stock-check-benchmark.mjs has not been run yet. Staying off.');
    writeOutput('enabled', 'false');
    return;
  }
  if (benchmark.passed !== true) {
    console.log(
      `Benchmark on file (ran ${benchmark.ranAt}) did NOT pass: ${benchmark.itemsPassed}/${benchmark.itemsTotal} items showed a real ` +
        `clearance price via stock_check. Staying off until a passing benchmark is on file.`
    );
    writeOutput('enabled', 'false');
    return;
  }
  console.log(`Benchmark on file (ran ${benchmark.ranAt}) passed: ${benchmark.itemsPassed}/${benchmark.itemsTotal} items.`);

  const todayUtc = new Date().toISOString().slice(0, 10);
  const benchmarkRanToday = (benchmark.ranAt || '').slice(0, 10) === todayUtc;
  if (benchmarkRanToday) {
    console.log('Benchmark passed, but it ran TONIGHT -- waiting one more night before turning sku-check on.');
    writeOutput('enabled', 'false');
    return;
  }

  const status = await loadJson(SCAN_STATUS_FILE, {});
  const blockedToday = Object.entries(status).find(
    ([, jobStatus]) => jobStatus?.blocked === true && (jobStatus.at || '').slice(0, 10) === todayUtc
  );
  if (blockedToday) {
    const [job, jobStatus] = blockedToday;
    console.log(`${job} hit the Home Depot block today (${jobStatus.at}) -- staying off tonight.`);
    writeOutput('enabled', 'false');
    return;
  }

  console.log('Benchmark passed and no block on record today -- sku-check is enabled.');
  writeOutput('enabled', 'true');
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
