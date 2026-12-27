# why-slow

Zero-dependency counterfactual LCP profiler, source-mapped flame chart, and `pprof` / Grafana Pyroscope exporter over raw Chrome DevTools Protocol.

Runs on **Node 22+** with **zero npm runtime dependencies** — talks directly to headless Chrome over Node's built-in `WebSocket`, deminifies V8 CPU profiles with Node's built-in `SourceMap`, and encodes standard gzipped `pprof` protobufs directly.

## Why this exists

Lighthouse's simulated throttling (Lantern) often misses real SPA `fetch()` waterfalls and hydration bottlenecks. Chrome DevTools gives you raw traces that are tedious to compare across commits.

`why-slow` measures **real browser LCP** under four counterfactual conditions:
1. **Baseline** — throttled mobile (1.6 Mbps, 150 ms RTT, 4× CPU slowdown)
2. **Instant network** — removes network throttling to isolate CPU/rendering cost
3. **Unthrottled CPU** — removes CPU throttling to isolate network/waterfall cost
4. **High RTT (562 ms)** — exposes serial request waterfalls
5. **Blocked URLs** *(optional `--block`)* — measures LCP with third-party scripts/fonts removed

Then it records one synchronized **CDP Tracing + V8 CPU Profiler + Network** pass and outputs:
- A **single self-contained HTML report** with an interactive pan/zoom `<canvas>` timeline (main-thread strip, collapsed-library flame chart, and network waterfall with TTFB + `Server-Timing` tooltips)
- Standard **`.cpuprofile`** files (for [speedscope](https://www.speedscope.app) or Chrome DevTools)
- Optional **`pprof` (`.pb.gz`)** files (for `go tool pprof`, Parca, Grafana) and direct **Grafana Pyroscope** push

## Usage

```sh
# Profile any live URL
npx why-slow https://example.com

# Profile a local build with hidden production source maps & auth cookie
why-slow http://127.0.0.1:4173/accounts http://127.0.0.1:4173/dashboard \
  --sourcemaps ./dist/assets \
  --cookie "session=dev" \
  --pprof \
  --out ./artifact/why-slow

# Test what happens if you drop third-party scripts
why-slow https://example.com --block "*googletagmanager.com*" --block "*.woff2"

# Compare two runs (e.g. main vs PR in CI)
why-slow diff base/report.json head/report.json --markdown
```

### Continuous frontend profiling with Grafana Pyroscope

Push source-mapped browser CPU profiles to Pyroscope on every PR or nightly CI run so you can diff frontend CPU flamegraphs across commits:

```sh
why-slow https://staging.example.com/dashboard \
  --sourcemaps ./dist/assets \
  --pyroscope https://pyroscope.internal:4040 \
  --pyroscope-app web-frontend \
  --pyroscope-label commit=$(git rev-parse --short HEAD) \
  --pyroscope-label branch=main
```

Set `PYROSCOPE_AUTH_TOKEN` (Bearer) or `PYROSCOPE_BASIC_AUTH` (`user:pass`) for Grafana Cloud or authenticated instances.

## How it works

- [`src/chrome.mjs`](src/chrome.mjs) — Auto-discovers Chrome/Chromium and launches an isolated headless instance (`--remote-debugging-port=0`, fresh temp profile).
- [`src/cdp.mjs`](src/cdp.mjs) — Minimal CDP client over Node 22's native `WebSocket` using flat-mode target sessions and isolated `BrowserContext`s per run.
- [`src/sourcemaps.mjs`](src/sourcemaps.mjs) — Loads local hidden `.js.map` files and discovers inline or remote `//# sourceMappingURL=` maps via `node:module` `SourceMap`.
- [`src/analysis.mjs`](src/analysis.mjs) — Aligns Network, Tracing, and V8 Profiler events onto one monotonic microsecond clock, computes the 4 Web Vitals LCP phases, parses `Server-Timing`, attributes idle gaps to the request that ended the wait, and collapses library call stacks.
- [`src/pprof.mjs`](src/pprof.mjs) & [`src/pyroscope.mjs`](src/pyroscope.mjs) — Encodes `google/pprof` (`profile.proto.gz`) without external protobuf dependencies and pushes to Pyroscope's `/ingest` API.
- [`src/report.mjs`](src/report.mjs) — Renders the standalone interactive `<canvas>` HTML report.
- [`src/diff.mjs`](src/diff.mjs) — Diffs two `report.json` runs into terminal or Markdown PR tables.

## Requirements

- Node.js `>= 22.0.0`
- Chrome or Chromium installed locally (or pass `--chrome /path/to/chrome` / `CHROME_PATH`)

## Development

```sh
npm test
```

## License

MIT
