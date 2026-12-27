import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';
import { profilePages } from '../src/index.mjs';

test('profiles a real local page over raw CDP with Server-Timing, inline sourcemap, and Pyroscope push', async () => {
  const pyroscopePushes = [];

  // Mock Pyroscope server to verify end-to-end pprof push.
  const pyroServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      pyroscopePushes.push({ url: req.url, body: Buffer.concat(chunks) });
      res.writeHead(200);
      res.end('ok');
    });
  });

  // Minimal target app with a real JS workload, inline source map, and Server-Timing header.
  const mapJson = JSON.stringify({
    version: 3,
    sources: ['src/heavyWidget.js'],
    sourcesContent: ['function heavyWidget() { let s = 0; for (let i = 0; i < 4e6; i++) s += i; return s; }\n'],
    names: ['heavyWidget'],
    mappings: 'AAAA,SAASA,YAAY',
  });
  const inlineMap = Buffer.from(mapJson).toString('base64');
  const appJs = `function heavyWidget(){let s=0;for(let i=0;i<4e6;i++)s+=i;return s;}
document.getElementById('out').textContent='Loaded '+heavyWidget();
//# sourceMappingURL=data:application/json;base64,${inlineMap}
`;

  const appServer = http.createServer((req, res) => {
    if (req.url === '/app.js') {
      res.writeHead(200, {
        'content-type': 'application/javascript',
        'server-timing': 'bundle;dur=4.2',
      });
      res.end(appJs);
      return;
    }
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'server-timing': 'db;dur=15.5;desc="Query", render;dur=3.1',
    });
    res.end(`<!doctype html><html><body><h1 id="out" style="font-size:48px">Loading...</h1><script src="/app.js"></script></body></html>`);
  });

  await new Promise((r) => pyroServer.listen(0, '127.0.0.1', r));
  await new Promise((r) => appServer.listen(0, '127.0.0.1', r));
  const appPort = appServer.address().port;
  const pyroPort = pyroServer.address().port;

  try {
    const { results, pprofs, html } = await profilePages([`http://127.0.0.1:${appPort}/`], {
      runs: 1,
      settleMs: 300,
      recordSettleMs: 500,
      warmup: false,
      pyroscope: {
        serverUrl: `http://127.0.0.1:${pyroPort}`,
        appName: 'demo-web',
        labels: { commit: 'test123' },
      },
    });

    assert.equal(results.length, 1);
    const page = results[0];
    assert.ok(page.measured > 0, `expected positive LCP, got ${page.measured}`);
    assert.ok(page.fastNetwork > 0);
    assert.ok(page.fastPhone > 0);
    assert.ok(page.longDelays > 0);
    assert.ok(page.lcp && typeof page.lcp.ttfb === 'number');

    const docReq = page.requests.find((r) => r.url === '/');
    assert.ok(docReq?.serverTiming?.some((t) => t.name === 'db' && t.dur === 15.5));

    assert.ok(html.includes('<!doctype html>'));
    assert.ok(html.includes('why-slow report'));

    const pprofGz = pprofs.get('/');
    assert.ok(pprofGz && pprofGz.length > 20);
    assert.ok(gunzipSync(pprofGz).length > 20);

    assert.equal(pyroscopePushes.length, 1);
    assert.ok(pyroscopePushes[0].url.includes('commit%3D%22test123%22'));
    assert.ok(pyroscopePushes[0].body.length > 20);
  } finally {
    await new Promise((r) => appServer.close(r));
    await new Promise((r) => pyroServer.close(r));
  }
});
