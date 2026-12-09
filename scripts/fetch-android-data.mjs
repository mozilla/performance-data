#!/usr/bin/env node

// android-data.json.gz: the tests on performance.mozilla.org/android, from
// mozilla-central, for every application. Mirrors TESTS and DEVICES in
// src/lib/android/config.ts of mozilla/performance.

import { fetchDatums, fetchSignatures, selectCanonicalSignatures, startDate, writeSnapshot } from './treeherder-cache.mjs';

const REPOSITORY = 'mozilla-central';
const FRAMEWORKS = [13, 15];
const DAYS = Number.parseInt(process.env.ANDROID_DAYS || '365', 10);
const OUTPUT_FILE = process.env.ANDROID_OUTPUT || 'android-data.json.gz';
const USER_AGENT = 'mozilla-performance-data-android-cache';

const PLATFORMS = [
  'android-hw-a55-14-0-aarch64-shippable',
  'android-hw-p6-13-0-aarch64-shippable',
  'android-hw-s24-14-0-aarch64-shippable'
];

// suite, test
const TESTS = new Set(
  [
    ['newssite-applink-startup', 'applink_startup'],
    ['shopify-applink-startup', 'applink_startup'],
    ['homeview-startup', 'homeview_startup'],
    ['tab-restore-newssite', 'tab_restore'],
    ['applink-startup-navigation-start', 'cold_view_nav_start.mean'],
    ['applink-startup-first-frame', 'cold_main_first_frame.mean'],
    ['speedometer3', 'score'],
    ['speedometer3', 'cpuTime'],
    ['speedometer3', 'powerUsage']
  ].map(([suite, test]) => `${suite} ${test}`)
);

async function main() {
  console.log('Fetching Android signatures');
  const all = await fetchSignatures({
    repository: REPOSITORY,
    frameworks: FRAMEWORKS,
    platforms: PLATFORMS,
    userAgent: USER_AGENT
  });
  const signatures = selectCanonicalSignatures(
    all.filter(sig => TESTS.has(`${sig.suite} ${sig.test ?? ''}`))
  );
  console.log(`Found ${signatures.length} signatures (of ${all.length})`);

  const since = startDate(DAYS);
  console.log(`Fetching datums since ${since}`);
  const datums = await fetchDatums({ repository: REPOSITORY, signatures, since, userAgent: USER_AGENT });
  console.log(`Collected ${datums.length} datums`);

  await writeSnapshot({ repository: REPOSITORY, datums, output: OUTPUT_FILE, userAgent: USER_AGENT });
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
