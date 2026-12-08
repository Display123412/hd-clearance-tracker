// Refreshes the working tree's data/ files from origin right before a
// script merges its own new rows into them. The GitHub Actions
// concurrency group (see scan.yml) already keeps two of these jobs from
// RUNNING at the same time, but a long scan's checkout can still predate
// another job's commit made while it was mid-run -- without this, that
// job's own merge reads a stale baseline and its eventual push conflicts
// for real (both sides rewrite the whole JSON file, so a plain
// `pull --rebase` retry can't resolve it -- confirmed Dec 2026). Calling
// this immediately before the merge, while the working tree still has no
// local changes to data/, keeps the pull itself conflict-free and shrinks
// the staleness window from the scan's whole runtime down to seconds.
import { execSync } from 'node:child_process';

export function pullLatestData() {
  try {
    execSync('git pull --rebase --no-edit -q', { stdio: 'inherit' });
  } catch (err) {
    console.warn(
      `  Warning: "git pull" before merging failed (${String(err.message || err).slice(0, 200)}) -- ` +
        `proceeding with the locally checked-out data anyway.`
    );
  }
}
