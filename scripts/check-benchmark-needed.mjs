// Decides whether tonight's auto-benchmark job (.github/workflows/scan.yml)
// should actually run scripts/stock-check-benchmark.mjs.
//
// "Needed" = BOTH:
//   1. data/benchmark-result.json does NOT already exist -- this is a
//      ONE-TIME decisive test (see docs/scale-plan.md), never an
//      automatic re-run. Once a result is on file (pass or fail), this
//      script says needed=false forever, same as a human would just run
//      it again by hand if they ever wanted a fresh read.
//   2. s_actors was NOT blocked TONIGHT -- i.e. at least one of tonight's
//      scan jobs (which this job's `needs:` already waited on) wrote
//      blocked:false to data/scan-status.json for today's UTC date. The
//      benchmark calls the exact same actor in stock_check mode, so
//      running it on a night s_actors itself got blocked would just be
//      more of the same wall, and would burn the "first unblocked night"
//      shot on a night that wasn't actually unblocked.
//
// Never writes to data/scan-status.json itself (read-only), same reason
// check-fallback-needed.mjs and check-sku-checker-enabled.mjs don't.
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

  const existing = await loadJson(BENCHMARK_RESULT_FILE, null);
  if (existing) {
    console.log(
      `data/benchmark-result.json already exists (ran ${existing.ranAt}, passed: ${existing.passed}) -- ` +
        'this is a one-time test, not re-running it automatically.'
    );
    writeOutput('needed', 'false');
    return;
  }

  const status = await loadJson(SCAN_STATUS_FILE, {});
  const todayUtc = new Date().toISOString().slice(0, 10);
  const unblockedToday = Object.entries(status).find(
    ([, jobStatus]) => jobStatus?.blocked === false && (jobStatus.at || '').slice(0, 10) === todayUtc
  );

  if (!unblockedToday) {
    console.log('No job recorded a clean (unblocked) run today -- waiting for the first unblocked night to run the benchmark.');
    writeOutput('needed', 'false');
    return;
  }

  const [job, jobStatus] = unblockedToday;
  console.log(`${job} ran clean tonight (${jobStatus.at}), and no benchmark result is on file yet -- running the benchmark now.`);
  writeOutput('needed', 'true');
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
