const style = `
:root{color-scheme:light dark;--bg:#fff;--text:#191919;--dim:#666;--line:#e3e3e3;--js:#257de0;--layout:#f47230;--paint:#00b894;--other:#f2a600;--wait:#cfcfcf;--ttfb:#9ea7b3;--lib:#a9cdf5;--own:#257de0;--own-text:#fff;--lib-text:#191919}
@media (prefers-color-scheme:dark){:root{--bg:#191919;--text:#efefef;--dim:#9c9c9c;--line:#333;--js:#338ced;--layout:#e76624;--paint:#00a888;--other:#d28e05;--wait:#4a4a4a;--ttfb:#6c7582;--lib:#27496d;--own:#338ced;--own-text:#fff;--lib-text:#efefef}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:15px/1.5 system-ui,sans-serif}main{max-width:1200px;margin:auto;padding:24px 16px 80px}
h1{font-size:24px;margin:0 0 4px}h2{font-size:17px;margin:32px 0 4px}p{margin:0 0 12px;color:var(--dim);max-width:74ch}
nav{display:flex;gap:8px;flex-wrap:wrap;margin:20px 0}button{font:inherit;color:inherit;background:none;border:1px solid var(--line);border-radius:6px;padding:6px 12px;cursor:pointer}button[aria-pressed=true]{border-color:var(--js);box-shadow:inset 0 0 0 1px var(--js)}
.stats{display:flex;gap:32px;flex-wrap:wrap}.stats b{display:block;font-size:26px;font-variant-numeric:tabular-nums}.stats span{color:var(--dim)}
.phases{display:flex;height:14px;border-radius:4px;overflow:hidden;margin:14px 0 6px;background:var(--line)}.phases div{height:100%}
.legend{display:flex;gap:16px;flex-wrap:wrap;margin:8px 0;font-size:13px}.legend i{display:inline-block;width:11px;height:11px;border-radius:2px;margin-right:6px}
canvas{display:block;width:100%;touch-action:pan-y;cursor:grab}table{border-collapse:collapse;width:100%;font-size:14px}td,th{text-align:left;padding:5px 12px 5px 0;border-bottom:1px solid var(--line);overflow-wrap:anywhere}td:last-child,th:last-child{text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}
.two{display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:0 40px}#tip{position:fixed;pointer-events:none;background:var(--bg);border:1px solid var(--line);border-radius:6px;padding:6px 10px;font-size:13px;max-width:360px;overflow-wrap:anywhere;box-shadow:0 4px 16px #0003;white-space:pre-line}`;

// Runs inside the standalone HTML report.
function view(pages) {
  const $ = (id) => document.getElementById(id);
  const colour = (name) => getComputedStyle(document.documentElement).getPropertyValue('--' + name);
  const kinds = {
    'Waiting for the network': 'wait',
    JavaScript: 'js',
    'Layout and styles': 'layout',
    Painting: 'paint',
    'Browser work': 'other',
    'Reading JavaScript': 'other',
    'Reading HTML and CSS': 'other',
  };
  let page = pages[0];
  let from = 0;
  let to = 1;
  let boxes = [];

  const rows = (id, list) =>
    $(id).replaceChildren(
      ...list.map(({ name, label, ms }) => {
        const row = document.createElement('tr');
        for (const text of [name ?? label, ms + ' ms'])
          row.append(Object.assign(document.createElement('td'), { textContent: text }));
        return row;
      }),
    );

  function renderPhases(lcp) {
    const bar = $('phases');
    const note = $('phases-note');
    if (!lcp) {
      bar.replaceChildren();
      note.textContent = '';
      return;
    }
    const items = [
      { label: 'TTFB', ms: lcp.ttfb, color: 'var(--ttfb)' },
      { label: 'Load delay', ms: lcp.resourceLoadDelay, color: 'var(--other)' },
      { label: 'Load time', ms: lcp.resourceLoadDuration, color: 'var(--paint)' },
      { label: 'Render delay', ms: lcp.renderDelay, color: 'var(--js)' },
    ].filter((i) => i.ms > 0);
    const total = items.reduce((sum, i) => sum + i.ms, 0) || 1;
    bar.replaceChildren(
      ...items.map((item) => {
        const div = document.createElement('div');
        div.style.width = `${(item.ms / total) * 100}%`;
        div.style.background = item.color;
        div.title = `${item.label}: ${item.ms} ms`;
        return div;
      }),
    );
    note.textContent =
      'LCP phases: ' + items.map((i) => `${i.label} ${i.ms} ms`).join(' · ');
  }

  function draw() {
    const canvas = $('chart');
    const width = canvas.clientWidth;
    const requests = page.requests.filter((r) => (r.to ?? to) >= from && r.from <= to);
    const depth = Math.max(0, ...page.flame.map((b) => b.depth)) + 1;
    const stripAt = 24;
    const flameAt = stripAt + 48;
    const netAt = flameAt + depth * 19 + 32;
    const height = netAt + requests.length * 17 + 8;
    canvas.style.height = height + 'px';
    canvas.width = width * devicePixelRatio;
    canvas.height = height * devicePixelRatio;
    const g = canvas.getContext('2d');
    g.scale(devicePixelRatio, devicePixelRatio);
    g.font = '12px system-ui, sans-serif';
    g.textBaseline = 'middle';
    const x = (ms) => ((ms - from) / (to - from)) * width;
    boxes = [];
    const box = (a, b, y, h, fill, text, ink, tip) => {
      const left = Math.max(0, x(a));
      const right = Math.min(width, x(b));
      if (right <= 0 || left >= width) return;
      const w = Math.max(1, right - left - (right - left > 3 ? 1 : 0));
      g.fillStyle = colour(fill);
      g.fillRect(left, y, w, h);
      boxes.push({ left, right: left + w, top: y, bottom: y + h, tip });
      if (!text || w < 30) return;
      g.save();
      g.beginPath();
      g.rect(left, y, w - 3, h);
      g.clip();
      g.fillStyle = colour(ink);
      g.fillText(text, left + 4, y + h / 2 + 0.5);
      g.restore();
    };
    const span = to - from;
    const step =
      [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000].find((s) => (s / span) * width > 60) ?? 2000;
    for (let t = Math.ceil(from / step) * step; t <= to; t += step) {
      g.fillStyle = colour('line');
      g.fillRect(x(t), 18, 1, height);
      g.fillStyle = colour('dim');
      g.fillText(t + ' ms', x(t) + 3, 9);
    }
    for (const p of page.parts)
      box(
        p.from,
        p.to,
        stripAt,
        22,
        kinds[p.kind] ?? 'other',
        '',
        '',
        `${p.label}\n${p.to - p.from} ms, from ${p.from} ms`,
      );
    g.fillStyle = colour('dim');
    g.fillText('Code that ran (dark: app code, light: libraries)', 0, flameAt - 11);
    for (const b of page.flame)
      box(
        b.from,
        b.from + b.ms,
        flameAt + b.depth * 19,
        18,
        b.place ? 'own' : 'lib',
        b.name,
        b.place ? 'own-text' : 'lib-text',
        `${b.name}\n${b.place ? b.place + '\n' : ''}${b.ms} ms, from ${b.from} ms`,
      );
    g.fillStyle = colour('dim');
    g.fillText('Downloads', 0, netAt - 11);
    requests.forEach((r, i) => {
      const end = r.to ?? to;
      const y = netAt + i * 17;
      const timingNote = r.serverTiming?.length
        ? '\nServer-Timing: ' +
          r.serverTiming.map((t) => `${t.name}${t.dur !== null ? '=' + t.dur + 'ms' : ''}`).join(', ')
        : '';
      const ttfbNote = r.ttfb !== null && r.ttfb !== undefined ? `, TTFB ${r.ttfb} ms` : '';
      box(
        r.from,
        end,
        y,
        15,
        'wait',
        '',
        '',
        `${r.name}\n${r.kb} KB${ttfbNote}, ${r.to === null ? 'stays open' : r.to - r.from + ' ms'}, from ${r.from} ms${timingNote}`,
      );
      if (r.ttfb && r.ttfb > 0) {
        const ttfbRight = Math.min(x(end), x(r.from + r.ttfb));
        const ttfbLeft = Math.max(0, x(r.from));
        if (ttfbRight > ttfbLeft) {
          g.fillStyle = colour('ttfb');
          g.fillRect(ttfbLeft, y, ttfbRight - ttfbLeft, 15);
        }
      }
      g.fillStyle = colour('text');
      g.fillText(`${r.name}  ${r.kb} KB`, Math.max(4, Math.min(x(r.from) + 4, width - 190)), y + 8);
    });
    if (page.shown >= from && page.shown <= to) {
      g.fillStyle = colour('text');
      g.fillRect(x(page.shown), 18, 2, height);
      g.textAlign = 'right';
      g.fillText('main content shown (LCP)', x(page.shown) - 5, netAt - 11);
      g.textAlign = 'left';
    }
  }

  function open(next) {
    page = next;
    from = 0;
    to = page.shown + 200;
    for (const button of $('pages').children)
      button.setAttribute('aria-pressed', button.textContent === page.path);
    $('measured').textContent = page.measured + ' ms';
    $('network').textContent = page.fastNetwork + ' ms';
    $('phone').textContent = page.fastPhone + ' ms';
    $('delays').textContent = page.longDelays + ' ms';
    const blockedWrap = $('blocked-wrap');
    if (page.withBlocked !== undefined) {
      blockedWrap.hidden = false;
      $('blocked').textContent = page.withBlocked + ' ms';
    } else {
      blockedWrap.hidden = true;
    }
    renderPhases(page.lcp);
    rows('reasons', page.reasons);
    rows('code', page.code);
    draw();
  }

  const zoom = (factor, at = 0.5) => {
    const centre = from + (to - from) * at;
    const span = Math.min(page.shown + 2000, Math.max(5, (to - from) * factor));
    from = Math.max(0, centre - span * at);
    to = from + span;
    draw();
  };
  $('in').onclick = () => zoom(0.5);
  $('out').onclick = () => zoom(2);
  $('all').onclick = () => open(page);
  const chart = $('chart');
  chart.onwheel = (e) => {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    zoom(e.deltaY > 0 ? 1.25 : 0.8, e.offsetX / chart.clientWidth);
  };
  let held;
  chart.onpointerdown = (e) => {
    held = { x: e.clientX, from, span: to - from };
    chart.setPointerCapture(e.pointerId);
  };
  chart.onpointerup = chart.onpointercancel = () => (held = undefined);
  chart.onpointermove = (e) => {
    const tip = $('tip');
    if (held && Math.abs(e.clientX - held.x) > 3) {
      from = Math.max(0, held.from - ((e.clientX - held.x) / chart.clientWidth) * held.span);
      to = from + held.span;
      tip.hidden = true;
      draw();
      return;
    }
    const hit = boxes.findLast(
      (b) =>
        e.offsetX >= b.left - 2 &&
        e.offsetX <= b.right + 2 &&
        e.offsetY >= b.top &&
        e.offsetY <= b.bottom,
    );
    tip.hidden = !hit;
    if (!hit) return;
    tip.innerText = hit.tip;
    tip.style.left = Math.min(e.clientX + 14, innerWidth - 370) + 'px';
    tip.style.top = e.clientY + 14 + 'px';
  };
  chart.onpointerleave = () => ($('tip').hidden = true);
  for (const p of pages) {
    const button = Object.assign(document.createElement('button'), { textContent: p.path });
    button.onclick = () => open(p);
    $('pages').append(button);
  }
  addEventListener('resize', draw);
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', draw);
  open(page);
}

/** Generate one self-contained interactive HTML report for a list of profiled pages. */
export function report(pages, { subtitle = 'Each page opened on a throttled mobile profile (1.6 Mbps, 150 ms RTT, 4× slower CPU).' } = {}) {
  const data = JSON.stringify(pages).replaceAll('<', '\\u003c');
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>why-slow report</title><style>${style}</style>
<main><h1>Why is it slow?</h1><p>${subtitle}</p>
<nav id="pages"></nav>
<div class="stats"><div><b id="measured"></b><span>until main content shows (LCP)</span></div><div><b id="network"></b><span>if the network were instant</span></div><div><b id="phone"></b><span>if the CPU were unthrottled</span></div><div><b id="delays"></b><span>with 562 ms request RTT</span></div><div id="blocked-wrap" hidden><b id="blocked"></b><span>with blocked URLs removed</span></div></div>
<div class="phases" id="phases"></div><p id="phases-note" style="font-size:13px"></p>
<h2>Millisecond by millisecond</h2><p>Drag to pan, zoom with the buttons or Ctrl+wheel, and hover any bar for details. Recording adds slight overhead, so the vertical LCP line sits later than the uninstrumented median above.</p>
<div class="legend"><span><i style="background:var(--wait)"></i>Waiting for the network</span><span><i style="background:var(--js)"></i>JavaScript</span><span><i style="background:var(--layout)"></i>Layout and styles</span><span><i style="background:var(--paint)"></i>Painting</span><span><i style="background:var(--other)"></i>Other browser work</span></div>
<nav><button id="in">Zoom in</button><button id="out">Zoom out</button><button id="all">Show all</button></nav><canvas id="chart"></canvas>
<div class="two"><section><h2>Where the time went</h2><table><tbody id="reasons"></tbody></table></section><section><h2>Which code used the processor</h2><table><tbody id="code"></tbody></table></section></div>
<div id="tip" hidden></div></main><script>(${view})(${data})</script></html>`;
}
