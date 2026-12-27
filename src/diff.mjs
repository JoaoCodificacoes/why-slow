function indexByName(list, key = 'name') {
  return new Map((list ?? []).map((item) => [item[key], item.ms]));
}

function diffBreakdown(baseList, headList, key = 'name', limit = 8) {
  const base = indexByName(baseList, key);
  const head = indexByName(headList, key);
  const names = new Set([...base.keys(), ...head.keys()]);
  return [...names]
    .map((name) => {
      const b = base.get(name) ?? 0;
      const h = head.get(name) ?? 0;
      return { name, base: b, head: h, delta: h - b };
    })
    .filter((d) => d.delta !== 0)
    .toSorted((a, b) => Math.abs(b.delta) - Math.abs(a.delta))
    .slice(0, limit);
}

/** Compare two report.json arrays (base vs head) and compute per-route deltas. */
export function diffReports(basePages, headPages) {
  const baseByPath = new Map(basePages.map((p) => [p.path, p]));
  const headByPath = new Map(headPages.map((p) => [p.path, p]));
  const allPaths = [...new Set([...baseByPath.keys(), ...headByPath.keys()])];

  return allPaths.map((path) => {
    const base = baseByPath.get(path);
    const head = headByPath.get(path);
    if (!base) return { path, status: 'added', head: head.measured };
    if (!head) return { path, status: 'removed', base: base.measured };
    return {
      path,
      status: 'changed',
      measured: { base: base.measured, head: head.measured, delta: head.measured - base.measured },
      fastNetwork: {
        base: base.fastNetwork,
        head: head.fastNetwork,
        delta: head.fastNetwork - base.fastNetwork,
      },
      fastPhone: {
        base: base.fastPhone,
        head: head.fastPhone,
        delta: head.fastPhone - base.fastPhone,
      },
      longDelays: {
        base: base.longDelays,
        head: head.longDelays,
        delta: head.longDelays - base.longDelays,
      },
      reasons: diffBreakdown(base.reasons, head.reasons, 'label', 6),
      code: diffBreakdown(base.code, head.code, 'name', 8),
    };
  });
}

function fmtDelta(ms) {
  if (ms === 0) return '0 ms';
  return `${ms > 0 ? '+' : ''}${ms} ms`;
}

/** Format a diff result for terminal output. */
export function formatDiffTerminal(diffs) {
  const lines = [];
  for (const d of diffs) {
    if (d.status === 'added') {
      lines.push(`${d.path}  (new)  ${d.head} ms`);
      continue;
    }
    if (d.status === 'removed') {
      lines.push(`${d.path}  (removed)  was ${d.base} ms`);
      continue;
    }
    lines.push(
      `${d.path}  LCP ${d.measured.base} -> ${d.measured.head} ms (${fmtDelta(d.measured.delta)})`,
    );
    lines.push(
      `  instant-net ${fmtDelta(d.fastNetwork.delta)} | fast-cpu ${fmtDelta(d.fastPhone.delta)} | high-rtt ${fmtDelta(d.longDelays.delta)}`,
    );
    for (const c of d.code.slice(0, 5)) {
      lines.push(`  ${fmtDelta(c.delta).padStart(9)}  ${c.name} (${c.base} -> ${c.head} ms)`);
    }
  }
  return lines.join('\n');
}

/** Format a diff result as a Markdown summary table (for GitHub PR comments). */
export function formatDiffMarkdown(diffs) {
  const lines = [
    '### `why-slow` LCP diff',
    '',
    '| Page | Base LCP | Head LCP | Delta | Instant Net | Fast CPU | Top Code Shift |',
    '| --- | ---: | ---: | ---: | ---: | ---: | --- |',
  ];
  for (const d of diffs) {
    if (d.status === 'added') {
      lines.push(`| \`${d.path}\` | — | ${d.head} ms | new | — | — | — |`);
      continue;
    }
    if (d.status === 'removed') {
      lines.push(`| \`${d.path}\` | ${d.base} ms | — | removed | — | — | — |`);
      continue;
    }
    const top = d.code[0] ? `\`${d.code[0].name}\` (${fmtDelta(d.code[0].delta)})` : '—';
    lines.push(
      `| \`${d.path}\` | ${d.measured.base} ms | ${d.measured.head} ms | **${fmtDelta(d.measured.delta)}** | ${fmtDelta(d.fastNetwork.delta)} | ${fmtDelta(d.fastPhone.delta)} | ${top} |`,
    );
  }
  return lines.join('\n');
}
