import { readdir, readFile } from 'node:fs/promises';
import { SourceMap } from 'node:module';
import { basename, join, relative, sep } from 'node:path';

async function walkMaps(dir, rootDir, out) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkMaps(full, rootDir, out);
    } else if (entry.name.endsWith('.js.map') || entry.name.endsWith('.mjs.map')) {
      const rel = '/' + relative(rootDir, full).split(sep).join('/').slice(0, -4);
      try {
        const raw = JSON.parse(await readFile(full, 'utf8'));
        const map = new SourceMap(raw);
        out.byPath.set(rel, map);
        const base = basename(rel);
        if (out.byBase.has(base)) {
          out.byBase.set(base, null); // ambiguous basename
        } else {
          out.byBase.set(base, map);
        }
      } catch {
        // Skip unreadable or malformed map files.
      }
    }
  }
}

/** Create an empty source-map registry. */
export function createSourceMapRegistry() {
  return { byUrl: new Map(), byPath: new Map(), byBase: new Map() };
}

/** Load hidden or local `.js.map` files from a build directory (e.g. `dist/` or `dist/assets/`). */
export async function loadLocalSourceMaps(dir, registry = createSourceMapRegistry()) {
  if (!dir) return registry;
  await walkMaps(dir, dir, registry);
  return registry;
}

function parseSourceMappingUrl(jsText) {
  // Search from the end since sourceMappingURL comments sit at the tail of bundles.
  const tail = jsText.length > 2048 ? jsText.slice(-2048) : jsText;
  const match = /\/\/[#@]\s*sourceMappingURL=(\S+)\s*$/m.exec(tail);
  return match ? match[1].trim() : null;
}

/** Best-effort discovery of public/inline source maps from fetched script URLs. */
export async function discoverRemoteSourceMaps(
  scriptUrls,
  registry = createSourceMapRegistry(),
  { headers = {}, timeoutMs = 4000 } = {},
) {
  const unique = [...new Set(scriptUrls)].filter((u) => u && /^https?:\/\//.test(u));
  await Promise.all(
    unique.map(async (scriptUrl) => {
      if (resolveSourceMap(registry, scriptUrl)) return;
      try {
        const res = await fetch(scriptUrl, {
          headers,
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) return;
        let mapRef = res.headers.get('sourcemap') || res.headers.get('x-sourcemap');
        if (!mapRef) {
          const text = await res.text();
          mapRef = parseSourceMappingUrl(text);
        }
        if (!mapRef) return;

        let mapJson;
        if (mapRef.startsWith('data:')) {
          const comma = mapRef.indexOf(',');
          if (comma === -1) return;
          const meta = mapRef.slice(0, comma);
          const body = mapRef.slice(comma + 1);
          const decoded = meta.includes(';base64')
            ? Buffer.from(body, 'base64').toString('utf8')
            : decodeURIComponent(body);
          mapJson = JSON.parse(decoded);
        } else {
          const resolvedUrl = new URL(mapRef, scriptUrl).href;
          const mapRes = await fetch(resolvedUrl, {
            headers,
            signal: AbortSignal.timeout(timeoutMs),
          });
          if (!mapRes.ok) return;
          mapJson = await mapRes.json();
        }
        registry.byUrl.set(scriptUrl, new SourceMap(mapJson));
      } catch {
        // Ignore network/CORS/parse failures when probing optional remote source maps.
      }
    }),
  );
  return registry;
}

/** Look up a loaded SourceMap for a script URL (supports Map<pathname, SourceMap> or registry). */
export function resolveSourceMap(maps, scriptUrl) {
  if (!maps || !scriptUrl) return undefined;
  if (maps instanceof Map) {
    if (maps.has(scriptUrl)) return maps.get(scriptUrl);
    if (/^https?:\/\//.test(scriptUrl)) {
      const pathname = new URL(scriptUrl).pathname;
      return maps.get(pathname);
    }
    return undefined;
  }
  if (maps.byUrl?.has(scriptUrl)) return maps.byUrl.get(scriptUrl);
  if (/^https?:\/\//.test(scriptUrl)) {
    const pathname = new URL(scriptUrl).pathname;
    if (maps.byPath?.has(pathname)) return maps.byPath.get(pathname);
    const base = basename(pathname);
    if (maps.byBase?.get(base)) return maps.byBase.get(base);
    // Match suffix when local dir is `dist/assets` and URL is `/assets/foo.js`
    for (const [rel, map] of maps.byPath ?? []) {
      if (pathname.endsWith(rel)) return map;
    }
  }
  return undefined;
}
