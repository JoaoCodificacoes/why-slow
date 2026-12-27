import assert from 'node:assert/strict';
import test from 'node:test';
import { diffReports, formatDiffMarkdown, formatDiffTerminal } from '../src/diff.mjs';

const base = [
  {
    path: '/accounts',
    measured: 1200,
    fastNetwork: 400,
    fastPhone: 900,
    longDelays: 1800,
    reasons: [{ label: 'JavaScript', ms: 300 }],
    code: [
      { name: 'recharts', ms: 180 },
      { name: 'src/Accounts.tsx', ms: 90 },
    ],
  },
];

const head = [
  {
    path: '/accounts',
    measured: 950,
    fastNetwork: 320,
    fastPhone: 720,
    longDelays: 1550,
    reasons: [{ label: 'JavaScript', ms: 210 }],
    code: [
      { name: 'recharts', ms: 100 },
      { name: 'src/Accounts.tsx', ms: 90 },
    ],
  },
  {
    path: '/settings',
    measured: 600,
    fastNetwork: 200,
    fastPhone: 450,
    longDelays: 900,
    reasons: [],
    code: [],
  },
];

test('computes per-route LCP and code deltas', () => {
  const diffs = diffReports(base, head);
  assert.equal(diffs.length, 2);
  assert.equal(diffs[0].measured.delta, -250);
  assert.deepEqual(diffs[0].code, [{ name: 'recharts', base: 180, head: 100, delta: -80 }]);
  assert.equal(diffs[1].status, 'added');

  const md = formatDiffMarkdown(diffs);
  assert.ok(md.includes('**`-250 ms`**') || md.includes('**-250 ms**'));
  assert.ok(md.includes('`recharts` (-80 ms)'));

  const term = formatDiffTerminal(diffs);
  assert.ok(term.includes('/accounts  LCP 1200 -> 950 ms (-250 ms)'));
});
