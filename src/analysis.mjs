import { resolveSourceMap } from './sourcemaps.mjs';

// Turns a CDP recording into answers. Times in a recording are microseconds on one shared clock.

/** Parse a W3C Server-Timing header into structured metric entries. */
export function parseServerTiming(headerValue) {
  if (!headerValue || typeof headerValue !== 'string') return [];
  const entries = [];
  for (const rawPart of headerValue.split(',')) {
    const part = rawPart.trim();
    if (!part) continue;
    const segments = part.split(';').map((s) => s.trim());
    const name = segments[0];
    if (!name) continue;
    let dur = null;
    let desc = '';
    for (const seg of segments.slice(1)) {
      const eq = seg.indexOf('=');
      if (eq === -1) continue;
      const key = seg.slice(0, eq).trim().toLowerCase();
      let val = seg.slice(eq + 1).trim();
      if (val.startsWith('"') && val.endsWith('"')) val = val.slice(1, -1);
      if (key === 'dur') {
        const parsed = Number(val);
        if (Number.isFinite(parsed)) dur = Math.round(parsed * 10) / 10;
      } else if (key === 'desc') {
        desc = val;
      }
    }
    entries.push({ name, dur, desc });
  }
  return entries;
}

/** A readable owner for a source file: the npm package it comes from, or the app path. */
export function owner(source) {
  if (!source) return '';
  const cleaned = source.replace(/^webpack:\/\/[^/]*\//, '').replace(/^\.\//, '');
  const parts = cleaned.split('node_modules/');
  if (parts.length > 1) {
    const tail = parts.at(-1);
    const [scope, name] = tail.split('/');
    return scope.startsWith('@') && name ? `${scope}/${name}` : scope;
  }
  const srcIndex = cleaned.lastIndexOf('/src/');
  if (srcIndex !== -1) return 'src/' + cleaned.slice(srcIndex + 5);
  if (cleaned.startsWith('src/')) return cleaned;
  return cleaned.replace(/^(\.\.\/)+/, '');
}

export function isOwnCodeUrl(url) {
  if (!url) return false;
  if (url.startsWith('src/')) return true;
  if (
    url.startsWith('starting ') ||
    url.startsWith('http://') ||
    url.startsWith('https://') ||
    url.startsWith('(')
  ) {
    return false;
  }
  return url.includes('/') && /\.[cm]?[jt]sx?$/.test(url);
}

function starting(node) {
  const raw = node.callFrame.url || '';
  let file = raw;
  try {
    if (/^https?:\/\//.test(raw)) file = new URL(raw).pathname;
  } catch {
    // Keep raw URL
  }
  file = file.split('/').at(-1).replace(/[-.][\w-]{8,}\.js$/, '.js');
  return {
    ...node,
    callFrame: { ...node.callFrame, functionName: 'starting', url: 'starting ' + file },
  };
}

/** Deminify a V8 CPUProfile using loaded source maps, inferring names from sourcesContent. */
export function ownCode(profile, maps) {
  return {
    ...profile,
    nodes: profile.nodes.map((node) => {
      const { url, lineNumber, columnNumber, functionName } = node.callFrame;
      const map = resolveSourceMap(maps, url);
      if (!map) return url?.includes('/assets/') ? starting(node) : node;
      const entry = map.findEntry(lineNumber, columnNumber);
      if (!entry.originalSource) return starting(node);
      const sourceIndex = map.payload.sources?.indexOf(entry.originalSource) ?? -1;
      const content = sourceIndex >= 0 ? map.payload.sourcesContent?.[sourceIndex] : undefined;
      const line = content?.split('\n')[entry.originalLine] ?? '';
      const name =
        entry.name ??
        /(?:function\s+|const\s+|async\s+)([\w$]+)/.exec(line)?.[1] ??
        /([\w$]+)\s*[:=(]/.exec(line.slice(Math.max(0, entry.originalColumn - 40)))?.[1] ??
        functionName;
      return {
        ...node,
        callFrame: {
          ...node.callFrame,
          functionName: name || '(anonymous)',
          url: owner(entry.originalSource),
          lineNumber: entry.originalLine,
          columnNumber: entry.originalColumn,
        },
      };
    }),
  };
}

const KINDS = {
  Layout: 'Layout and styles',
  UpdateLayoutTree: 'Layout and styles',
  PrePaint: 'Painting',
  Paint: 'Painting',
  Layerize: 'Painting',
  Commit: 'Painting',
  ParseHTML: 'Reading HTML and CSS',
  ParseAuthorStyleSheet: 'Reading HTML and CSS',
  'v8.compile': 'Reading JavaScript',
  'v8.compileModule': 'Reading JavaScript',
  EvaluateScript: 'JavaScript',
  'v8.evaluateModule': 'JavaScript',
  FunctionCall: 'JavaScript',
  RunMicrotasks: 'JavaScript',
  TimerFire: 'JavaScript',
  FireAnimationFrame: 'JavaScript',
  EventDispatch: 'JavaScript',
  MinorGC: 'JavaScript',
  MajorGC: 'JavaScript',
};

function matchesTarget(docUrl, pathOrUrl) {
  if (!docUrl) return false;
  if (!pathOrUrl) return true;
  if (docUrl === pathOrUrl) return true;
  if (docUrl.endsWith(pathOrUrl)) return true;
  try {
    const a = new URL(docUrl);
    const b = /^https?:\/\//.test(pathOrUrl) ? new URL(pathOrUrl) : null;
    if (b) return a.origin === b.origin && a.pathname === b.pathname;
    return a.pathname === pathOrUrl;
  } catch {
    return false;
  }
}

/** Locate navigationStart and the final LCP candidate on the page's main renderer thread. */
export function landmarks(events, pathOrUrl) {
  const navEvents = events.filter((e) => e.name === 'navigationStart');
  const opened =
    navEvents.filter((e) => matchesTarget(e.args?.data?.documentLoaderURL, pathOrUrl)).at(-1) ??
    navEvents.at(-1);
  if (!opened) throw new Error('The recording has no navigationStart for ' + (pathOrUrl ?? 'page'));
  const largest = events
    .filter(
      (e) =>
        e.name === 'largestContentfulPaint::Candidate' && e.pid === opened.pid && e.ts > opened.ts,
    )
    .at(-1);
  if (!largest) throw new Error('The page showed no LCP content: ' + (pathOrUrl ?? 'page'));
  return {
    pid: opened.pid,
    tid: opened.tid,
    start: opened.ts,
    shown: largest.ts,
    what: largest.args?.data?.nodeName ?? largest.args?.data?.type ?? '',
    lcpUrl: largest.args?.data?.url ?? '',
    docUrl: opened.args?.data?.documentLoaderURL ?? '',
  };
}

/** Non-overlapping main-thread work stretches where the innermost known event wins. */
function busyStretches(events, { pid, tid, start }) {
  const work = events
    .filter((e) => e.ph === 'X' && e.pid === pid && e.tid === tid && e.dur > 0 && e.ts >= start)
    .toSorted((a, b) => a.ts - b.ts || b.dur - a.dur);
  const stretches = [];
  const stack = [];
  let at = start;
  const upTo = (ts) => {
    const top = stack.at(-1);
    if (top && ts > at) stretches.push({ from: at, to: ts, kind: top.kind });
    at = Math.max(at, ts);
  };
  for (const e of work) {
    while (stack.length && stack.at(-1).end <= e.ts) {
      upTo(stack.at(-1).end);
      stack.pop();
    }
    const known = KINDS[e.name];
    if (!known && !e.name.endsWith('RunTask')) continue;
    upTo(e.ts);
    stack.push({ end: e.ts + e.dur, kind: known ?? stack.at(-1)?.kind ?? 'Browser work' });
  }
  while (stack.length) {
    upTo(stack.at(-1).end);
    stack.pop();
  }
  return stretches;
}

/** Format a request URL into a short human-readable label. */
export function shortUrl(url, pageOrigin) {
  if (!url) return 'unknown';
  let display = url;
  if (/^https?:\/\//.test(url)) {
    try {
      const parsed = new URL(url);
      display =
        pageOrigin && parsed.origin === pageOrigin
          ? parsed.pathname
          : `${parsed.host}${parsed.pathname}`;
    } catch {
      display = url;
    }
  }
  const clean = display.split('?')[0];
  if (clean === '/' || clean === '') return 'the page itself';
  if (clean.startsWith('/api/')) {
    return 'data ' + clean.slice(4).replace(/[0-9a-f-]{36}/gi, 'ID');
  }
  if (clean.startsWith('/assets/')) {
    return 'file ' + clean.slice(8).replace(/-[\w-]{8}(\.\w+)$/, '$1');
  }
  if (clean.startsWith('/fonts/')) {
    return 'font ' + clean.slice(7);
  }
  return clean.replace(/[0-9a-f-]{36}/gi, 'ID').replace(/-[\w-]{8}(\.\w+)$/, '$1');
}

function isIgnoredRequest(req, ignorePatterns) {
  if (req.mimeType === 'text/event-stream') return true;
  if (!ignorePatterns?.length) return false;
  return ignorePatterns.some((p) => (p instanceof RegExp ? p.test(req.url) : req.url.includes(p)));
}

// What an idle page was waiting for: the request whose answer ended the wait.
function awaited(requests, from, to, ignorePatterns) {
  const open = requests.filter(
    (r) =>
      r.start < to &&
      (r.end ?? Infinity) > from &&
      !r.url.startsWith('data:') &&
      !isIgnoredRequest(r, ignorePatterns),
  );
  const ended = open.filter((r) => r.end <= to + 8000).toSorted((a, b) => b.end - a.end)[0];
  return ended ?? open.toSorted((a, b) => (a.end ?? Infinity) - (b.end ?? Infinity))[0];
}

/** How long each piece of code ran itself between two moments, by file or package. */
function codeTimes(profile, from, to) {
  const nodes = new Map(profile.nodes.map((node) => [node.id, node]));
  const totals = new Map();
  let at = profile.startTime;
  profile.samples.forEach((id, i) => {
    at += profile.timeDeltas[i];
    const next = at + (profile.timeDeltas[i + 1] ?? 0);
    if (at < from || at > to) return;
    const { functionName, url } = nodes.get(id).callFrame;
    if (['(idle)', '(root)'].includes(functionName)) return;
    const name =
      functionName === '(program)'
        ? 'the browser itself'
        : functionName === '(garbage collector)'
          ? 'memory cleanup'
          : url || 'the browser itself';
    totals.set(name, (totals.get(name) ?? 0) + Math.max(0, next - at));
  });
  return [...totals]
    .map(([name, us]) => ({ name, ms: Math.round(us / 1000) }))
    .filter(({ ms }) => ms > 0)
    .toSorted((a, b) => b.ms - a.ms);
}

/** Compute the 4 standard Web Vitals LCP phases (TTFB, load delay, load duration, render delay). */
export function lcpBreakdown(marks, requests) {
  const { start, shown, lcpUrl, docUrl } = marks;
  const toMs = (us) => Math.max(0, Math.round(us / 1000));
  const docReq =
    requests.find((r) => r.isDocument) ??
    requests.find((r) => docUrl && (r.fullUrl === docUrl || r.url === docUrl)) ??
    requests[0];

  const ttfbEnd = docReq?.responseStart && docReq.responseStart >= start ? docReq.responseStart : start;
  const ttfb = Math.min(toMs(shown - start), toMs(ttfbEnd - start));

  const lcpReq = lcpUrl
    ? requests.find((r) => r.fullUrl === lcpUrl || r.url === lcpUrl || lcpUrl.endsWith(r.url))
    : undefined;

  if (lcpReq && lcpReq.start >= ttfbEnd && lcpReq.end && lcpReq.end <= shown + 5000) {
    const resourceLoadDelay = toMs(lcpReq.start - ttfbEnd);
    const resourceLoadDuration = toMs(Math.min(lcpReq.end, shown) - lcpReq.start);
    const renderDelay = Math.max(0, toMs(shown - start) - ttfb - resourceLoadDelay - resourceLoadDuration);
    return { ttfb, resourceLoadDelay, resourceLoadDuration, renderDelay };
  }

  const renderDelay = Math.max(0, toMs(shown - start) - ttfb);
  return { ttfb, resourceLoadDelay: 0, resourceLoadDuration: 0, renderDelay };
}

/** Build the millisecond-by-millisecond timeline, LCP breakdown, code attribution, and waterfall. */
export function timeline(
  { path, url, events, requests, ignorePatterns = ['/api/live'] },
  profile,
) {
  const target = path ?? url;
  const marks = landmarks(events, target);
  const { start, shown } = marks;
  let pageOrigin = '';
  try {
    if (marks.docUrl) pageOrigin = new URL(marks.docUrl).origin;
  } catch {
    // ignore
  }
  const ms = (ts) => Math.round((ts - start) / 1000);
  const parts = [];
  let at = start;
  for (const { from, to, kind } of busyStretches(events, marks)) {
    // Pauses under 2 ms belong to the work around them.
    if (from - at > 2000) {
      const request = awaited(requests, at, from, ignorePatterns);
      parts.push({
        from: at,
        to: from,
        kind: 'Waiting for the network',
        label: request
          ? 'Waiting for ' + shortUrl(request.url, pageOrigin)
          : 'Waiting for the next frame',
      });
    }
    parts.push({ from: Math.max(from, at), to, kind, label: kind });
    at = Math.max(at, to);
  }
  const reasons = new Map();
  for (const part of parts) {
    const spent = Math.min(part.to, shown) - part.from;
    if (spent > 0) reasons.set(part.kind, (reasons.get(part.kind) ?? 0) + spent);
  }
  return {
    shown: ms(shown),
    what: marks.what,
    lcp: lcpBreakdown(marks, requests),
    reasons: [...reasons]
      .map(([label, us]) => ({ label, ms: Math.round(us / 1000) }))
      .filter((r) => r.ms > 4)
      .toSorted((a, b) => b.ms - a.ms),
    code: codeTimes(profile, start, shown).slice(0, 25),
    parts: parts
      .map((p) => ({ from: ms(p.from), to: ms(p.to), kind: p.kind, label: p.label }))
      .filter((p) => p.to > p.from),
    requests: requests
      .filter((r) => r.start >= start - 5000 && !r.url.startsWith('data:'))
      .map((r) => ({
        name: shortUrl(r.url, pageOrigin),
        url: r.url.split('?')[0],
        from: ms(r.start),
        to: r.end ? ms(r.end) : null,
        ttfb: r.responseStart ? ms(r.responseStart) - ms(r.start) : null,
        status: r.status ?? null,
        kb: Math.round((r.bytes ?? 0) / 102.4) / 10,
        serverTiming: r.serverTiming?.length ? r.serverTiming : undefined,
      })),
  };
}

/** Build the flame chart: what called what, and when. A library's calls to itself collapse to one box. */
export function flameTree({ path, url, events }, profile) {
  const { start } = landmarks(events, path ?? url);
  const frames = new Map(profile.nodes.map((node) => [node.id, node.callFrame]));
  const parents = new Map(
    profile.nodes.flatMap((node) => (node.children ?? []).map((child) => [child, node.id])),
  );
  const stackOf = (id) => {
    const stack = [];
    for (let at = id; at !== undefined; at = parents.get(at)) {
      const { functionName, url: frameUrl, lineNumber } = frames.get(at);
      if (['(idle)', '(program)', '(root)'].includes(functionName)) continue;
      const own = isOwnCodeUrl(frameUrl);
      const name = own ? functionName : frameUrl || functionName;
      if (own || stack[0]?.name !== name)
        stack.unshift({ name, place: own ? `${frameUrl}:${lineNumber + 1}` : '' });
    }
    return stack;
  };
  const boxes = [];
  const open = [];
  let at = profile.startTime;
  const close = (depth) => {
    for (const box of open.splice(depth)) if (at - box.from >= 1000) boxes.push({ ...box, to: at });
  };
  profile.samples.forEach((id, i) => {
    at += profile.timeDeltas[i];
    const stack = stackOf(id);
    let same = 0;
    while (
      same < Math.min(open.length, stack.length) &&
      open[same].name === stack[same].name &&
      open[same].place === stack[same].place
    )
      same++;
    close(same);
    stack.slice(same).forEach((box, k) => open.push({ ...box, depth: same + k, from: at }));
  });
  close(0);
  const ms = (us) => Math.round(us / 100) / 10;
  return boxes
    .filter((box) => box.from >= start)
    .map(({ from, to, ...box }) => ({ ...box, from: ms(from - start), ms: ms(to - from) }));
}
