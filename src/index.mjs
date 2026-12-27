import { setTimeout as sleep } from 'node:timers/promises';
import { flameTree, ownCode, parseServerTiming, timeline } from './analysis.mjs';
import { connectCDP } from './cdp.mjs';
import { launchChrome } from './chrome.mjs';
import { cpuProfileToPprof } from './pprof.mjs';
import { pushToPyroscope } from './pyroscope.mjs';
import { report } from './report.mjs';
import {
  createSourceMapRegistry,
  discoverRemoteSourceMaps,
  loadLocalSourceMaps,
} from './sourcemaps.mjs';

export { flameTree, lcpBreakdown, ownCode, owner, parseServerTiming, timeline } from './analysis.mjs';
export { connectCDP } from './cdp.mjs';
export { findChrome, launchChrome } from './chrome.mjs';
export { diffReports, formatDiffMarkdown, formatDiffTerminal } from './diff.mjs';
export { cpuProfileToPprof } from './pprof.mjs';
export { buildPyroscopeIngestUrl, buildPyroscopeName, pushToPyroscope } from './pyroscope.mjs';
export { report } from './report.mjs';
export { createSourceMapRegistry, discoverRemoteSourceMaps, loadLocalSourceMaps } from './sourcemaps.mjs';

// Lighthouse mobile baseline: 1.6 Mbps down, 675 Kbps up, 150 ms RTT, 4x CPU slowdown.
export const MOBILE_NETWORK = {
  offline: false,
  latency: 150,
  downloadThroughput: (1638.4 * 1024) / 8,
  uploadThroughput: (675 * 1024) / 8,
};

export const MOBILE_VIEWPORT = {
  width: 412,
  height: 823,
  deviceScaleFactor: 1.75,
  mobile: true,
};

export const DESKTOP_VIEWPORT = {
  width: 1280,
  height: 800,
  deviceScaleFactor: 1,
  mobile: false,
};

function parseCookieHeader(cookieStr, targetUrl) {
  const eq = cookieStr.indexOf('=');
  if (eq <= 0) return null;
  return {
    name: cookieStr.slice(0, eq).trim(),
    value: cookieStr.slice(eq + 1).trim(),
    url: targetUrl,
    path: '/',
  };
}

async function preparePage(
  cdp,
  targetUrl,
  {
    viewport = MOBILE_VIEWPORT,
    network = MOBILE_NETWORK,
    cpuSlowdown = 4,
    slowNetwork = true,
    slowPhone = true,
    latency = network.latency,
    cookies = [],
    headers = {},
    blockUrls = [],
  } = {},
) {
  const isolated = await cdp.openIsolatedPage();
  const { page } = isolated;
  await page.send('Page.enable');
  await page.send('Network.enable');
  await page.send('Emulation.setDeviceMetricsOverride', viewport);

  if (Object.keys(headers).length) {
    await page.send('Network.setExtraHTTPHeaders', { headers });
  }
  for (const raw of cookies) {
    const cookie = typeof raw === 'string' ? parseCookieHeader(raw, targetUrl) : raw;
    if (cookie) await page.send('Network.setCookie', cookie);
  }
  if (blockUrls.length) {
    await page.send('Network.setBlockedURLs', { urls: blockUrls });
  }
  if (slowNetwork) {
    await page.send('Network.emulateNetworkConditions', { ...network, latency });
  }
  if (slowPhone && cpuSlowdown > 1) {
    await page.send('Emulation.setCPUThrottlingRate', { rate: cpuSlowdown });
  }
  return isolated;
}

async function waitForLoad(page, timeoutMs = 30_000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      off();
      reject(new Error(`Timed out waiting for page load after ${timeoutMs} ms`));
    }, timeoutMs);
    const off = page.once('Page.loadEventFired', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/** Measure uninstrumented median LCP over `runs` clean browser contexts. */
export async function measureLcp(cdp, targetUrl, options = {}) {
  const { runs = 3, settleMs = 1500, timeoutMs = 30_000 } = options;
  const times = [];
  for (let i = 0; i < runs; i++) {
    const isolated = await preparePage(cdp, targetUrl, options);
    const { page } = isolated;
    try {
      await page.send('Runtime.enable');
      await page.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `
          window.__whySlowLcp = 0;
          new PerformanceObserver((list) => {
            const last = list.getEntries().at(-1);
            if (last) window.__whySlowLcp = last.startTime;
          }).observe({ type: 'largest-contentful-paint', buffered: true });
        `,
      });
      const loaded = waitForLoad(page, timeoutMs);
      await page.send('Page.navigate', { url: targetUrl });
      await loaded;

      const deadline = Date.now() + timeoutMs;
      let lcp = 0;
      while (Date.now() < deadline) {
        const res = await page.send('Runtime.evaluate', {
          expression: 'window.__whySlowLcp || 0',
          returnByValue: true,
        });
        lcp = res.result?.value ?? 0;
        if (lcp > 0) break;
        await sleep(50);
      }
      await sleep(settleMs);
      const finalRes = await page.send('Runtime.evaluate', {
        expression: 'window.__whySlowLcp || 0',
        returnByValue: true,
      });
      times.push(Math.round(finalRes.result?.value || lcp));
    } finally {
      await isolated.close();
    }
  }
  const sorted = times.toSorted((a, b) => a - b);
  return { median: sorted[Math.floor(sorted.length / 2)], samples: times };
}

/** Record synchronized CDP Tracing, V8 CPU Profiler, and Network events for one page load. */
export async function recordPage(cdp, targetUrl, options = {}) {
  const { settleMs = 2500, timeoutMs = 30_000, samplingIntervalUs = 1000 } = options;
  const origin = new URL(targetUrl).origin;
  const path = new URL(targetUrl).pathname + new URL(targetUrl).search;
  const isolated = await preparePage(cdp, targetUrl, options);
  const { page } = isolated;

  const requests = new Map();
  let firstDocId = null;

  page.on('Network.requestWillBeSent', ({ requestId, request, timestamp, type }) => {
    const isDoc = type === 'Document' && !firstDocId;
    if (isDoc) firstDocId = requestId;
    requests.set(requestId, {
      fullUrl: request.url,
      url: request.url.startsWith(origin) ? request.url.slice(origin.length) || '/' : request.url,
      start: timestamp * 1e6,
      isDocument: isDoc,
    });
  });

  page.on('Network.responseReceived', ({ requestId, response, timestamp }) => {
    const req = requests.get(requestId);
    if (!req) return;
    const headerKey = Object.keys(response.headers ?? {}).find(
      (k) => k.toLowerCase() === 'server-timing',
    );
    Object.assign(req, {
      status: response.status,
      mimeType: response.mimeType,
      responseStart: timestamp * 1e6,
      serverTiming: headerKey ? parseServerTiming(response.headers[headerKey]) : [],
    });
  });

  page.on('Network.loadingFinished', ({ requestId, timestamp, encodedDataLength }) => {
    const req = requests.get(requestId);
    if (req) Object.assign(req, { end: timestamp * 1e6, bytes: encodedDataLength });
  });

  const events = [];
  page.on('Tracing.dataCollected', ({ value }) => {
    if (value) events.push(...value);
  });

  try {
    await page.send('Profiler.enable');
    await page.send('Profiler.setSamplingInterval', { interval: samplingIntervalUs });
    await page.send('Tracing.start', {
      transferMode: 'ReportEvents',
      traceConfig: {
        includedCategories: [
          'devtools.timeline',
          'disabled-by-default-devtools.timeline',
          'loading',
          'blink.user_timing',
        ],
      },
    });
    await page.send('Profiler.start');

    const loaded = waitForLoad(page, timeoutMs);
    await page.send('Page.navigate', { url: targetUrl });
    await loaded;
    await sleep(settleMs);

    const { profile } = await page.send('Profiler.stop');
    const traceDone = new Promise((resolve) => page.once('Tracing.tracingComplete', resolve));
    await page.send('Tracing.end');
    await traceDone;

    return { url: targetUrl, path, profile, events, requests: [...requests.values()] };
  } finally {
    await isolated.close();
  }
}

/**
 * Profile one or more URLs with counterfactuals, source-mapped flame charts,
 * and optional pprof / Pyroscope export.
 */
export async function profilePages(urls, options = {}) {
  const {
    chromePath,
    runs = 3,
    cpuSlowdown = 4,
    network = MOBILE_NETWORK,
    viewport = MOBILE_VIEWPORT,
    cookies = [],
    headers = {},
    sourcemapsDir,
    remoteSourcemaps = true,
    blockUrls = [],
    ignorePatterns = ['/api/live'],
    highLatencyMs = 562,
    settleMs = 1500,
    recordSettleMs = 2500,
    warmup = true,
    pyroscope,
    onProgress,
  } = options;

  const maps = createSourceMapRegistry();
  if (sourcemapsDir) await loadLocalSourceMaps(sourcemapsDir, maps);

  const chrome = await launchChrome({ chromePath });
  let cdp;
  try {
    cdp = await connectCDP(chrome.wsUrl);
    const baseOpts = { viewport, network, cpuSlowdown, cookies, headers, settleMs };

    // Warm up Chrome's V8/JIT/GPU pipeline so the first target isn't unfairly penalized.
    if (warmup && urls.length) {
      await recordPage(cdp, urls[0], { ...baseOpts, settleMs: 500 }).catch(() => {});
    }

    const results = [];
    const profiles = new Map();
    const pprofs = new Map();

    for (const targetUrl of urls) {
      const parsed = new URL(targetUrl);
      const label = urls.every((u) => new URL(u).origin === parsed.origin)
        ? parsed.pathname + parsed.search
        : targetUrl;

      const { median: measured, samples } = await measureLcp(cdp, targetUrl, { ...baseOpts, runs });
      const { median: fastNetwork } = await measureLcp(cdp, targetUrl, {
        ...baseOpts,
        runs: 1,
        slowNetwork: false,
      });
      const { median: fastPhone } = await measureLcp(cdp, targetUrl, {
        ...baseOpts,
        runs: 1,
        slowPhone: false,
      });
      const { median: longDelays } = await measureLcp(cdp, targetUrl, {
        ...baseOpts,
        runs: 1,
        latency: highLatencyMs,
      });

      let withBlocked;
      if (blockUrls.length) {
        ({ median: withBlocked } = await measureLcp(cdp, targetUrl, {
          ...baseOpts,
          runs: 1,
          blockUrls,
        }));
      }

      const recording = await recordPage(cdp, targetUrl, {
        ...baseOpts,
        settleMs: recordSettleMs,
      });

      if (remoteSourcemaps) {
        const scriptUrls = recording.profile.nodes.map((n) => n.callFrame?.url).filter(Boolean);
        await discoverRemoteSourceMaps(scriptUrls, maps, { headers });
      }

      const deminified = ownCode(recording.profile, maps);
      const tl = timeline({ ...recording, ignorePatterns }, deminified);
      const flame = flameTree(recording, deminified);

      const result = {
        url: targetUrl,
        path: label,
        measured,
        samples,
        fastNetwork,
        fastPhone,
        longDelays,
        ...(withBlocked !== undefined ? { withBlocked } : {}),
        ...tl,
        flame,
      };
      results.push(result);
      profiles.set(label, deminified);

      const pprofBuf = cpuProfileToPprof(deminified);
      pprofs.set(label, pprofBuf);

      if (pyroscope?.serverUrl) {
        await pushToPyroscope({
          ...pyroscope,
          pprofBuffer: pprofBuf,
          durationMs: Math.max(1000, result.shown || result.measured || 2000),
          labels: { ...pyroscope.labels, route: label },
        });
      }

      onProgress?.(result);
    }

    return { results, profiles, pprofs, html: report(results) };
  } finally {
    await cdp?.close().catch(() => {});
    await chrome.close();
  }
}
