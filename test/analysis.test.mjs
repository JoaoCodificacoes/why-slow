import assert from 'node:assert/strict';
import test from 'node:test';
import { flameTree, lcpBreakdown, owner, parseServerTiming, timeline } from '../src/analysis.mjs';

const at = (ms) => 1_000_000 + ms * 1000;
const thread = { pid: 1, tid: 2 };
const work = (name, from, to) => ({
  name,
  ph: 'X',
  ts: at(from),
  dur: (to - from) * 1000,
  ...thread,
});
const frame = (id, functionName, url, children = []) => ({
  id,
  callFrame: { functionName, url, lineNumber: 0, columnNumber: 0 },
  children,
});

const recording = {
  path: '/',
  events: [
    {
      name: 'navigationStart',
      ts: at(0),
      args: { data: { documentLoaderURL: 'http://app/' } },
      ...thread,
    },
    {
      name: 'largestContentfulPaint::Candidate',
      ts: at(300),
      args: { data: { nodeName: 'H1' } },
      ...thread,
    },
    work('EvaluateScript', 100, 250),
    work('Layout', 150, 200),
  ],
  requests: [
    {
      url: '/',
      fullUrl: 'http://app/',
      isDocument: true,
      start: at(0),
      responseStart: at(40),
      end: at(50),
      bytes: 1024,
      serverTiming: [{ name: 'db', dur: 12.5, desc: 'Postgres' }],
    },
    { url: '/assets/index-abcdefgh.js', start: at(50), responseStart: at(80), end: at(99), bytes: 2048 },
  ],
};

const profile = {
  startTime: at(100),
  nodes: [
    frame(1, '(root)', '', [2]),
    frame(2, 'render', 'react-dom', [3]),
    frame(3, 'work', 'react-dom', [4]),
    frame(4, 'Page', 'src/page.tsx'),
  ],
  samples: [3, 4, 1],
  timeDeltas: [0, 50_000, 100_000],
};

test('splits time until LCP into waiting and work, with LCP breakdown', () => {
  const result = timeline(recording, profile);
  assert.equal(result.shown, 300);
  assert.deepEqual(result.lcp, {
    ttfb: 40,
    resourceLoadDelay: 0,
    resourceLoadDuration: 0,
    renderDelay: 260,
  });
  assert.deepEqual(result.reasons, [
    { label: 'Waiting for the network', ms: 100 },
    { label: 'JavaScript', ms: 100 },
    { label: 'Layout and styles', ms: 50 },
  ]);
  assert.equal(result.parts[0].label, 'Waiting for file index.js');
  assert.deepEqual(result.requests[0].serverTiming, [{ name: 'db', dur: 12.5, desc: 'Postgres' }]);
});

test('computes image LCP resource load delay and duration', () => {
  const breakdown = lcpBreakdown(
    { start: at(0), shown: at(500), lcpUrl: 'http://app/hero.webp', docUrl: 'http://app/' },
    [
      { isDocument: true, url: '/', fullUrl: 'http://app/', start: at(0), responseStart: at(80), end: at(100) },
      { url: '/hero.webp', fullUrl: 'http://app/hero.webp', start: at(140), end: at(340) },
    ],
  );
  assert.deepEqual(breakdown, {
    ttfb: 80,
    resourceLoadDelay: 60,
    resourceLoadDuration: 200,
    renderDelay: 160,
  });
});

test('collapses repeated library frames into one flame box', () => {
  assert.deepEqual(flameTree(recording, profile), [
    { name: 'react-dom', place: '', depth: 0, from: 100, ms: 150 },
    { name: 'Page', place: 'src/page.tsx:1', depth: 1, from: 150, ms: 100 },
  ]);
});

test('attributes package names and app source paths', () => {
  assert.equal(
    owner('../../node_modules/@tanstack/query-core/src/query.ts'),
    '@tanstack/query-core',
  );
  assert.equal(owner('../../src/pages/accounts.tsx'), 'src/pages/accounts.tsx');
  assert.equal(owner('webpack://app/./src/main.ts'), 'src/main.ts');
});

test('parses W3C Server-Timing headers', () => {
  assert.deepEqual(
    parseServerTiming('db;dur=42.34;desc="Postgres query", cache;desc="miss", total;dur=55'),
    [
      { name: 'db', dur: 42.3, desc: 'Postgres query' },
      { name: 'cache', dur: null, desc: 'miss' },
      { name: 'total', dur: 55, desc: '' },
    ],
  );
});
