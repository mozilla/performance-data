// Shared helpers for the Treeherder data snapshots that the
// performance.mozilla.org landing pages read instead of Treeherder.
//
// A snapshot is a gzipped JSON file in the Redash query-result shape that
// jetstream-data.json.gz and speedometer-data.json.gz use, with one extra
// column: job_id, which the Android page needs to open a run's recordings.

import { writeFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';

export const TREEHERDER_API = 'https://treeherder.mozilla.org/api';

const DATA_CONCURRENCY = Number.parseInt(process.env.TREEHERDER_DATA_CONCURRENCY || '8', 10);
const SIGNATURE_BATCH = 40;
const JOB_BATCH = 150;

const REPOSITORY_IDS = { 'mozilla-central': 1 };

export const COLUMNS = [
  { name: 'date', friendly_name: 'date', type: 'datetime' },
  { name: 'test', friendly_name: 'test', type: null },
  { name: 'suite', friendly_name: 'suite', type: null },
  { name: 'platform', friendly_name: 'platform', type: null },
  { name: 'application', friendly_name: 'application', type: null },
  { name: 'signature_id', friendly_name: 'signature_id', type: 'integer' },
  { name: 'framework_id', friendly_name: 'framework_id', type: 'integer' },
  { name: 'repository_id', friendly_name: 'repository_id', type: 'integer' },
  { name: 'value', friendly_name: 'value', type: 'float' },
  { name: 'job_id', friendly_name: 'job_id', type: 'integer' },
  { name: 'task_id', friendly_name: 'task_id', type: null },
  { name: 'retry_id', friendly_name: 'retry_id', type: 'integer' },
  { name: 'revision', friendly_name: 'revision', type: null },
  { name: 'worker_id', friendly_name: 'worker_id', type: null }
];

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export async function fetchJson(url, userAgent, retries = 5) {
  let lastError;

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const response = await fetch(url, {
        headers: { accept: 'application/json', 'user-agent': userAgent }
      });

      if (response.ok) {
        return await response.json();
      }

      const retryable = response.status === 429 || response.status >= 500;
      const body = await response.text();
      lastError = new Error(`HTTP ${response.status} for ${url}: ${body.slice(0, 300)}`);

      if (!retryable || attempt === retries) {
        throw lastError;
      }
    } catch (error) {
      lastError = error;
      if (attempt === retries) {
        throw error;
      }
    }

    await sleep(Math.min(15000 * 2 ** attempt, 60000));
  }

  throw lastError;
}

export async function mapLimit(items, limit, mapper) {
  const results = new Array(items.length);
  let nextIndex = 0;

  async function worker() {
    while (nextIndex < items.length) {
      const index = nextIndex++;
      results[index] = await mapper(items[index], index);
    }
  }

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

function chunk(items, size) {
  const chunks = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

function toIsoDate(pushTimestamp) {
  return new Date(pushTimestamp * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** Midnight UTC `days` days ago, in the format performance/data/ accepts. */
export function startDate(days) {
  const now = new Date();
  const midnight = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  midnight.setUTCDate(midnight.getUTCDate() - days);
  return midnight.toISOString().replace(/\.\d{3}Z$/, '');
}

/**
 * One signature per application/platform/suite/test: the Fission run if there
 * is one, then the fewest extra_options, then the newest. Matches
 * selectCanonicalSignatures in mozilla/performance.
 */
export function selectCanonicalSignatures(signatures) {
  const options = sig => sig.extra_options ?? [];
  const hasFission = sig => options(sig).includes('fission');

  const isMoreCanonical = (candidate, current) => {
    if (hasFission(candidate) !== hasFission(current)) {
      return hasFission(candidate);
    }
    if (options(candidate).length !== options(current).length) {
      return options(candidate).length < options(current).length;
    }
    return candidate.id > current.id;
  };

  const canonical = new Map();
  for (const sig of signatures) {
    const key = [sig.application, sig.machine_platform, sig.suite, sig.test ?? ''].join('|');
    const current = canonical.get(key);
    if (!current || isMoreCanonical(sig, current)) {
      canonical.set(key, sig);
    }
  }
  return [...canonical.values()];
}

/**
 * Every signature for (repository, framework, platform), one request each --
 * the same requests the dashboard sends. A platform with no signatures is not
 * an error.
 */
export async function fetchSignatures({ repository, frameworks, platforms, userAgent }) {
  const queries = frameworks.flatMap(framework =>
    platforms.map(platform => ({ framework, platform }))
  );

  const lists = await mapLimit(queries, DATA_CONCURRENCY, async ({ framework, platform }) => {
    const url =
      `${TREEHERDER_API}/project/${repository}/performance/signatures/` +
      `?framework=${framework}&platform=${encodeURIComponent(platform)}`;
    const response = await fetchJson(url, userAgent);
    return Object.values(response).map(sig => ({ ...sig, framework_id: sig.framework_id ?? framework }));
  });

  return lists.flat();
}

/**
 * Every datum for the signatures since `since`. Datums whose job has expired
 * are kept: Treeherder sets their job_id to NULL after a few months.
 */
export async function fetchDatums({ repository, signatures, since, userAgent }) {
  const byId = new Map(signatures.map(sig => [sig.id, sig]));
  const datums = [];

  await mapLimit(chunk(signatures, SIGNATURE_BATCH), DATA_CONCURRENCY, async batch => {
    const params = batch.map(sig => `signature_id=${sig.id}`).join('&');
    const url = `${TREEHERDER_API}/project/${repository}/performance/data/?${params}&start_date=${since}`;
    const response = await fetchJson(url, userAgent);

    for (const rows of Object.values(response)) {
      for (const row of rows) {
        const sig = byId.get(row.signature_id);
        if (sig) {
          datums.push({ ...row, sig });
        }
      }
    }
  });

  return datums;
}

async function fetchJobMetadata({ repository, jobIds, userAgent }) {
  const jobs = new Map();

  await mapLimit(chunk([...jobIds], JOB_BATCH), DATA_CONCURRENCY, async batch => {
    const url = `${TREEHERDER_API}/project/${repository}/jobs/?id__in=${batch.join(',')}&count=2000`;
    const response = await fetchJson(url, userAgent);
    for (const job of response.results || []) {
      jobs.set(job.id, {
        task_id: job.task_id,
        retry_id: job.retry_id,
        worker_id: job.machine_name ?? null
      });
    }
  });

  return jobs;
}

/** Resolve job metadata, build the rows and write the gzipped snapshot. */
export async function writeSnapshot({ repository, datums, output, userAgent }) {
  const jobIds = new Set(datums.map(datum => datum.job_id).filter(jobId => jobId != null));
  console.log(`Resolving metadata for ${jobIds.size} jobs`);
  const jobs = await fetchJobMetadata({ repository, jobIds, userAgent });

  const rows = datums.map(datum => {
    const job = (datum.job_id != null && jobs.get(datum.job_id)) || {};
    return {
      date: toIsoDate(datum.push_timestamp),
      test: datum.sig.test ?? '',
      suite: datum.sig.suite,
      platform: datum.sig.machine_platform,
      application: datum.sig.application,
      signature_id: datum.signature_id,
      framework_id: datum.sig.framework_id,
      repository_id: REPOSITORY_IDS[repository],
      value: datum.value,
      job_id: datum.job_id ?? null,
      task_id: job.task_id ?? null,
      retry_id: job.retry_id ?? null,
      revision: datum.revision,
      worker_id: job.worker_id ?? null
    };
  });
  rows.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

  const payload = {
    query_result: {
      retrieved_at: new Date().toISOString(),
      data: { columns: COLUMNS, rows }
    }
  };

  await writeFile(output, gzipSync(Buffer.from(JSON.stringify(payload))));
  console.log(`Wrote ${output} (${rows.length} rows)`);
}
