import assert from 'node:assert/strict';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';
import { cpuProfileToPprof } from '../src/pprof.mjs';
import { buildPyroscopeIngestUrl, buildPyroscopeName, pushToPyroscope } from '../src/pyroscope.mjs';

const sampleProfile = {
  startTime: 1_000_000,
  endTime: 1_250_000,
  nodes: [
    { id: 1, callFrame: { functionName: '(root)', url: '', lineNumber: 0, columnNumber: 0 }, children: [2, 5] },
    { id: 2, callFrame: { functionName: 'render', url: 'react-dom', lineNumber: 10, columnNumber: 0 }, children: [3] },
    { id: 3, callFrame: { functionName: 'Chart', url: 'src/Chart.tsx', lineNumber: 41, columnNumber: 4 }, children: [] },
    { id: 5, callFrame: { functionName: '(idle)', url: '', lineNumber: 0, columnNumber: 0 }, children: [] },
  ],
  samples: [3, 3, 5, 2],
  timeDeltas: [0, 2000, 3000, 1000],
};

// Minimal protobuf wire reader to verify top-level Profile fields.
function readTopFields(buf) {
  const fields = [];
  let i = 0;
  const readVarint = () => {
    let val = 0n;
    let shift = 0n;
    while (i < buf.length) {
      const b = buf[i++];
      val |= BigInt(b & 0x7f) << shift;
      if ((b & 0x80) === 0) break;
      shift += 7n;
    }
    return val;
  };
  while (i < buf.length) {
    const tag = Number(readVarint());
    const fieldNum = tag >> 3;
    const wireType = tag & 7;
    if (wireType === 0) {
      fields.push({ fieldNum, wireType, value: readVarint() });
    } else if (wireType === 2) {
      const len = Number(readVarint());
      fields.push({ fieldNum, wireType, value: buf.subarray(i, i + len) });
      i += len;
    } else {
      throw new Error(`Unexpected wire type ${wireType}`);
    }
  }
  return fields;
}

test('encodes V8 CPUProfile to valid gzipped pprof protobuf', () => {
  const gz = cpuProfileToPprof(sampleProfile, { timeNanos: 1_700_000_000_000_000_000n });
  assert.equal(gz[0], 0x1f);
  assert.equal(gz[1], 0x8b);

  const raw = gunzipSync(gz);
  const fields = readTopFields(raw);
  const strings = fields.filter((f) => f.fieldNum === 6).map((f) => f.value.toString('utf8'));
  const samples = fields.filter((f) => f.fieldNum === 2);
  const locations = fields.filter((f) => f.fieldNum === 4);
  const functions = fields.filter((f) => f.fieldNum === 5);

  assert.equal(strings[0], '', 'pprof string_table[0] must be empty string');
  assert.ok(strings.includes('Chart'));
  assert.ok(strings.includes('src/Chart.tsx'));
  assert.ok(strings.includes('samples'));
  assert.ok(strings.includes('nanoseconds'));
  // (idle) sample is skipped; two duplicate [3,2] samples merge into one + [2] sample = 2 samples
  assert.equal(samples.length, 2);
  assert.equal(locations.length, 2);
  assert.equal(functions.length, 2);
});

test('builds Pyroscope selector and pushes gzipped pprof', async () => {
  assert.equal(
    buildPyroscopeName('trademirror-web', { route: '/accounts', commit: 'abc123' }),
    'trademirror-web.cpu{commit="abc123",route="/accounts"}',
  );
  const url = buildPyroscopeIngestUrl({
    serverUrl: 'http://pyroscope.local:4040/',
    appName: 'web',
    labels: { route: '/home' },
    fromSec: 1700000000,
    untilSec: 1700000005,
  });
  assert.ok(url.startsWith('http://pyroscope.local:4040/ingest?'));
  assert.ok(url.includes('format=pprof'));
  assert.ok(url.includes('spyName=why-slow'));

  let received;
  const res = await pushToPyroscope({
    serverUrl: 'http://pyroscope.local:4040',
    appName: 'web',
    labels: { route: '/home' },
    profile: sampleProfile,
    authToken: 'secret-token',
    fetchImpl: async (target, init) => {
      received = { target, init };
      return new Response('ok', { status: 200 });
    },
  });
  assert.equal(res.status, 200);
  assert.equal(received.init.method, 'POST');
  assert.equal(received.init.headers.authorization, 'Bearer secret-token');
  assert.equal(received.init.body[0], 0x1f);
});
