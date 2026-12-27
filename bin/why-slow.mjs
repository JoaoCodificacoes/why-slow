#!/usr/bin/env node
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import {
  DESKTOP_VIEWPORT,
  MOBILE_VIEWPORT,
  diffReports,
  formatDiffMarkdown,
  formatDiffTerminal,
  profilePages,
} from '../src/index.mjs';

const HELP = `why-slow — zero-dependency counterfactual LCP profiler & flame-chart reporter

Usage:
  why-slow <url...> [options]
  why-slow diff <base-report.json> <head-report.json> [--markdown] [--json]

Options:
  -o, --out <dir>              Output directory (default: why-slow-out)
  -s, --sourcemaps <dir>       Local directory with hidden .js.map files
      --no-remote-sourcemaps   Disable probing remote //# sourceMappingURL
  -r, --runs <n>               Baseline LCP runs for median (default: 3)
      --cpu <rate>             CPU slowdown multiplier (default: 4)
      --desktop                Use 1280x800 desktop viewport instead of mobile
  -c, --cookie <name=value>    Set a cookie (repeatable)
  -H, --header <Key: Value>    Set an extra HTTP header (repeatable)
  -b, --block <pattern>        Run an extra counterfactual blocking matching URLs (repeatable)
      --ignore <substring>     Ignore long-lived URLs in idle-wait attribution (repeatable)
      --pprof                  Write gzipped .pb.gz pprof files alongside .cpuprofile
      --pyroscope <url>        Push source-mapped pprof profiles to Grafana Pyroscope
      --pyroscope-app <name>   Pyroscope application name (default: why-slow)
      --pyroscope-label <k=v>  Extra Pyroscope label (repeatable, e.g. commit=abc123)
      --pyroscope-token <tok>  Bearer token for Pyroscope (or env PYROSCOPE_AUTH_TOKEN)
      --pyroscope-basic <u:p>  Basic auth user:pass for Pyroscope (or env PYROSCOPE_BASIC_AUTH)
      --chrome <path>          Explicit Chrome/Chromium binary path
      --json                   Print JSON summary to stdout
  -h, --help                   Show this help
`;

function safeFilename(label) {
  if (label === '/') return 'index';
  return label
    .replace(/^https?:\/\//, '')
    .replace(/^\/+/, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'page';
}

function parseHeaders(list = []) {
  const headers = {};
  for (const item of list) {
    const idx = item.indexOf(':');
    if (idx > 0) headers[item.slice(0, idx).trim()] = item.slice(idx + 1).trim();
  }
  return headers;
}

function parseLabels(list = []) {
  const labels = {};
  for (const item of list) {
    const idx = item.indexOf('=');
    if (idx > 0) labels[item.slice(0, idx).trim()] = item.slice(idx + 1).trim();
  }
  return labels;
}

function printResult(result) {
  console.log(`\n${result.path}  LCP ${result.measured} ms (runs: ${result.samples.join(', ')} ms)`);
  const parts = [
    `instant network ${result.fastNetwork} ms`,
    `fast CPU ${result.fastPhone} ms`,
    `562 ms RTT ${result.longDelays} ms`,
  ];
  if (result.withBlocked !== undefined) parts.push(`blocked ${result.withBlocked} ms`);
  console.log(`  counterfactuals: ${parts.join(' | ')}`);
  if (result.lcp) {
    console.log(
      `  LCP phases: TTFB ${result.lcp.ttfb} ms, load delay ${result.lcp.resourceLoadDelay} ms, load ${result.lcp.resourceLoadDuration} ms, render ${result.lcp.renderDelay} ms`,
    );
  }
  for (const { label, ms } of result.reasons) {
    console.log(`${String(ms).padStart(6)} ms  ${label}`);
  }
  if (result.code.length) {
    console.log(
      '  code: ' +
        result.code
          .slice(0, 6)
          .map((c) => `${c.name} ${c.ms}ms`)
          .join(', '),
    );
  }
}

async function runDiff(args) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      markdown: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  if (values.help || positionals.length < 2) {
    console.log('Usage: why-slow diff <base-report.json> <head-report.json> [--markdown] [--json]');
    process.exit(values.help ? 0 : 1);
  }
  const base = JSON.parse(await readFile(positionals[0], 'utf8'));
  const head = JSON.parse(await readFile(positionals[1], 'utf8'));
  const diffs = diffReports(base, head);
  if (values.json) {
    console.log(JSON.stringify(diffs, null, 2));
  } else if (values.markdown) {
    console.log(formatDiffMarkdown(diffs));
  } else {
    console.log(formatDiffTerminal(diffs));
  }
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv[0] === 'diff') {
    await runDiff(argv.slice(1));
    return;
  }

  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      out: { type: 'string', short: 'o', default: 'why-slow-out' },
      sourcemaps: { type: 'string', short: 's' },
      'no-remote-sourcemaps': { type: 'boolean', default: false },
      runs: { type: 'string', short: 'r', default: '3' },
      cpu: { type: 'string', default: '4' },
      desktop: { type: 'boolean', default: false },
      cookie: { type: 'string', short: 'c', multiple: true, default: [] },
      header: { type: 'string', short: 'H', multiple: true, default: [] },
      block: { type: 'string', short: 'b', multiple: true, default: [] },
      ignore: { type: 'string', multiple: true, default: [] },
      pprof: { type: 'boolean', default: false },
      pyroscope: { type: 'string' },
      'pyroscope-app': { type: 'string', default: 'why-slow' },
      'pyroscope-label': { type: 'string', multiple: true, default: [] },
      'pyroscope-token': { type: 'string' },
      'pyroscope-basic': { type: 'string' },
      chrome: { type: 'string' },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (values.help || !positionals.length) {
    console.log(HELP);
    process.exit(values.help ? 0 : 1);
  }

  const urls = positionals.map((u) => (/^https?:\/\//.test(u) ? u : `http://${u}`));
  const pyroscope = values.pyroscope
    ? {
        serverUrl: values.pyroscope,
        appName: values['pyroscope-app'],
        labels: parseLabels(values['pyroscope-label']),
        authToken: values['pyroscope-token'] || process.env.PYROSCOPE_AUTH_TOKEN,
        basicAuth: values['pyroscope-basic'] || process.env.PYROSCOPE_BASIC_AUTH,
      }
    : undefined;

  const { results, profiles, pprofs, html } = await profilePages(urls, {
    chromePath: values.chrome,
    runs: Math.max(1, Number(values.runs) || 3),
    cpuSlowdown: Math.max(1, Number(values.cpu) || 4),
    viewport: values.desktop ? DESKTOP_VIEWPORT : MOBILE_VIEWPORT,
    cookies: values.cookie,
    headers: parseHeaders(values.header),
    sourcemapsDir: values.sourcemaps,
    remoteSourcemaps: !values['no-remote-sourcemaps'],
    blockUrls: values.block,
    ignorePatterns: ['/api/live', ...values.ignore],
    pyroscope,
    onProgress: values.json ? undefined : printResult,
  });

  await mkdir(values.out, { recursive: true });
  await writeFile(join(values.out, 'report.html'), html);
  await writeFile(join(values.out, 'report.json'), JSON.stringify(results, null, 2));
  for (const [label, profile] of profiles) {
    const base = safeFilename(label);
    await writeFile(join(values.out, `${base}.cpuprofile`), JSON.stringify(profile));
    if (values.pprof) {
      await writeFile(join(values.out, `${base}.pb.gz`), pprofs.get(label));
    }
  }

  if (values.json) {
    console.log(JSON.stringify(results, null, 2));
  } else {
    console.log(`\nReport written to ${join(values.out, 'report.html')}`);
    if (values.pyroscope) console.log(`Pushed pprof profiles to ${values.pyroscope}`);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
