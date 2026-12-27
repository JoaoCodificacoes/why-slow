import { cpuProfileToPprof } from './pprof.mjs';

function escapeLabelValue(val) {
  return String(val).replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n');
}

/** Build a Pyroscope application selector like `my-app.cpu{route="/accounts",commit="abc"}`. */
export function buildPyroscopeName(appName, labels = {}) {
  const safeApp = (appName || 'why-slow').replace(/[^a-zA-Z0-9._-]/g, '_');
  const pairs = Object.entries(labels)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k.replace(/[^a-zA-Z0-9_]/g, '_')}="${escapeLabelValue(v)}"`);
  return pairs.length ? `${safeApp}.cpu{${pairs.join(',')}}` : `${safeApp}.cpu`;
}

/** Build the Grafana Pyroscope `/ingest` URL for a pprof CPU profile push. */
export function buildPyroscopeIngestUrl({
  serverUrl,
  appName,
  labels = {},
  fromSec,
  untilSec,
  sampleRate = 1000,
}) {
  const base = serverUrl.replace(/\/+$/, '');
  const url = new URL(`${base}/ingest`);
  url.searchParams.set('name', buildPyroscopeName(appName, labels));
  url.searchParams.set('from', String(Math.floor(fromSec)));
  url.searchParams.set('until', String(Math.max(Math.floor(fromSec) + 1, Math.ceil(untilSec))));
  url.searchParams.set('format', 'pprof');
  url.searchParams.set('spyName', 'why-slow');
  url.searchParams.set('sampleRate', String(sampleRate));
  return url.toString();
}

/**
 * Push a source-mapped V8 CPUProfile (or pre-encoded pprof Buffer) to Grafana Pyroscope.
 * Supports self-hosted Pyroscope and Grafana Cloud (via `authToken` or `basicAuth`).
 */
export async function pushToPyroscope({
  serverUrl,
  appName = 'why-slow',
  labels = {},
  profile,
  pprofBuffer,
  authToken,
  basicAuth,
  tenantId,
  sampleRate = 1000,
  durationMs = 5000,
  fetchImpl = fetch,
}) {
  if (!serverUrl) throw new Error('Pyroscope serverUrl is required');
  const nowSec = Math.floor(Date.now() / 1000);
  const durSec = Math.max(1, Math.ceil(durationMs / 1000));
  const body =
    pprofBuffer ??
    cpuProfileToPprof(profile, {
      timeNanos: BigInt(nowSec - durSec) * 1_000_000_000n,
      samplingIntervalUs: Math.round(1_000_000 / sampleRate),
    });

  const url = buildPyroscopeIngestUrl({
    serverUrl,
    appName,
    labels,
    fromSec: nowSec - durSec,
    untilSec: nowSec,
    sampleRate,
  });

  const headers = { 'content-type': 'application/octet-stream' };
  if (authToken) {
    headers.authorization = `Bearer ${authToken}`;
  } else if (basicAuth) {
    headers.authorization = `Basic ${Buffer.from(basicAuth).toString('base64')}`;
  }
  if (tenantId) headers['x-scope-orgid'] = tenantId;

  const res = await fetchImpl(url, { method: 'POST', headers, body });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`Pyroscope ingest failed (${res.status}): ${detail.slice(0, 300)}`);
  }
  return { url, bytes: body.length, status: res.status };
}
