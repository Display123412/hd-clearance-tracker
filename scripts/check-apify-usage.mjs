#!/usr/bin/env node
// One-off diagnostic: prints the Apify account's real month-to-date
// usage (ground truth from Apify's own billing API) so it can be
// reconciled against data/cost-log.json. See apify-usage.mjs for why
// the two numbers can differ (a run killed by a timeout before its
// final appendCost() call spends real money the log never records).
import { getMonthToDateUsageUsd } from './apify-usage.mjs';

const { usageUsd, raw } = await getMonthToDateUsageUsd();
console.log('Apify account month-to-date usage (ground truth from the API):');
console.log(usageUsd != null ? `  $${usageUsd.toFixed(4)}` : '  (could not find a usage field -- raw response below)');
console.log('Raw "current" usage block from /v2/users/me/limits:');
console.log(JSON.stringify(raw, null, 2));
