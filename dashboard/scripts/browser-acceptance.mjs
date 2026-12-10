// Dev-only real-browser acceptance run for the mock dashboard.
// Drives headless Chrome/Chromium over the DevTools Protocol, exercises every
// control, asserts reported states, collects console errors, checks bounded
// buffers, heap growth and the UI commit budget, and captures screenshots.
// The original P05 checks are unchanged; D01 checks are marked "D01".
//
// Requirements: Node >= 22 (global WebSocket/fetch; the app itself needs only
// Node >= 20) and Chrome or Chromium. The browser is found from the optional
// argument, then CHROME_PATH, then common install paths (scripts/lib/cdp.mjs).
//
// Usage: npm run build && npx vite preview --port 4317 --strictPort
//        node scripts/browser-acceptance.mjs [url] [chromePath]
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { COMMIT_COUNTER, launch, resolveChrome, sleep } from './lib/cdp.mjs';

const url = process.argv[2] ?? 'http://localhost:4317/';
const shotDir = join(process.cwd(), 'docs', 'screenshots');
mkdirSync(shotDir, { recursive: true });

const checks = [];
const consoleProblems = [];
function check(name, pass, detail = '') {
  checks.push({ name, pass: Boolean(pass), detail: String(detail) });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}

const b = await launch({ chrome: resolveChrome(process.argv[3]), port: 9334 });
const { send, js } = b;
b.onEvent((msg) => {
  if (msg.method === 'Runtime.consoleAPICalled' && ['error', 'warning', 'assert'].includes(msg.params.type)) {
    consoleProblems.push(`${msg.params.type}: ${msg.params.args.map((a) => a.value ?? a.description ?? '').join(' ')}`);
  } else if (msg.method === 'Runtime.exceptionThrown') {
    consoleProblems.push(`exception: ${msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text}`);
  } else if (msg.method === 'Log.entryAdded' && ['error', 'warning'].includes(msg.params.entry.level)) {
    consoleProblems.push(`log ${msg.params.entry.level}: ${msg.params.entry.text} ${msg.params.entry.url ?? ''}`);
  }
});

const click = (label) =>
  js(`(() => { const b = [...document.querySelectorAll('button')].find(x => x.textContent.trim().includes(${JSON.stringify(label)})); if (!b) throw new Error('button not found: ${label}'); if (b.disabled) throw new Error('button disabled: ${label}'); b.click(); return true; })()`);
const state = () => js(`document.querySelector('[data-testid="supervisor-state"]')?.dataset.state ?? null`);
const text = (testId) => js(`document.querySelector('[data-testid="${testId}"]')?.textContent ?? ''`);
const viewport = (width, height) => send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 768 });

async function waitForState(target, timeoutMs) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if ((await state()) === target) return true;
    await sleep(50);
  }
  return false;
}

async function waitFor(expression, timeoutMs) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await js(expression)) return true;
    await sleep(50);
  }
  return false;
}

async function axisLabelsOk(label) {
  const r = await js(`(() => {
    const out = [];
    for (const wrap of document.querySelectorAll('[data-testid="latency-charts"] .recharts-wrapper')) {
      const box = wrap.getBoundingClientRect();
      for (const t of wrap.querySelectorAll('.recharts-yAxis-tick-labels text')) {
        const b = t.getBoundingClientRect();
        out.push({ text: t.textContent, clipped: b.left < box.left - 0.5 });
      }
    }
    return out;
  })()`);
  const bad = r.filter((t) => t.clipped || !/^\d+$/.test(t.text));
  check(`Y-axis tick labels integer and unclipped at ${label}`, r.length >= 8 && bad.length === 0, `${r.length} ticks: ${r.map((t) => t.text).join(',')}${bad.length ? ` BAD ${JSON.stringify(bad)}` : ''}`);
}

async function shoot(name, width, height, fullPage = true) {
  await viewport(width, height);
  await sleep(700);
  // Measure after layout has settled (two equal readings 100 ms apart, at most 3 s). The first reading is reported too,
  // so a transient overflow during viewport reconfiguration (A03 first run) stays visible in the detail.
  const read = () => js('({ w: document.documentElement.scrollWidth, h: document.documentElement.scrollHeight })');
  const first = await read();
  let size = first;
  for (let i = 0; i < 30; i++) {
    await sleep(100);
    const next = await read();
    if (next.w === size.w && next.h === size.h) break;
    size = next;
  }
  check(`No horizontal overflow at ${width}px (${name})`, size.w <= width, `scrollWidth ${size.w}${first.w !== size.w ? ` (first reading ${first.w}, settled)` : ''}`);
  if (fullPage) {
    await viewport(width, size.h);
    await sleep(400);
  }
  const clip = { x: 0, y: 0, width, height: fullPage ? size.h : height, scale: 1 };
  const { data } = await send('Page.captureScreenshot', { format: 'png', clip, captureBeyondViewport: true });
  writeFileSync(join(shotDir, `${name}.png`), Buffer.from(data, 'base64'));
  await viewport(1920, 1080);
}

async function metrics() {
  await send('HeapProfiler.collectGarbage');
  await sleep(300);
  const { metrics: m } = await send('Performance.getMetrics');
  const get = (n) => m.find((x) => x.name === n)?.value ?? 0;
  return { heapMB: +(get('JSHeapUsedSize') / 1048576).toFixed(2), nodes: get('Nodes'), listeners: get('JSEventListeners') };
}

function contrast(rgbA, rgbB) {
  const lum = (s) => {
    const [r, g, bl] = s.match(/\d+(\.\d+)?/g).slice(0, 3).map(Number);
    return [r, g, bl].map((v) => {
      const c = v / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    }).reduce((acc, c, i) => acc + c * [0.2126, 0.7152, 0.0722][i], 0);
  };
  const [hi, lo] = [lum(rgbA), lum(rgbB)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

let exitCode = 0;
try {
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Log.enable');
  await send('Performance.enable');
  await send('Page.addScriptToEvaluateOnNewDocument', { source: COMMIT_COUNTER });
  await viewport(1920, 1080);
  await send('Page.navigate', { url });
  await sleep(3000);

  // Baseline
  check('Mock banner visible', (await text('mock-banner')).includes('MOCK TELEMETRY: simulated data, not measured QNX results'));
  check('Header link status Connected', (await text('header-status')) === 'Connected');
  check('Initial supervisor state NORMAL', (await state()) === 'NORMAL');
  check('MOCK tags on data panels', (await js(`[...document.querySelectorAll('span')].filter(s => s.textContent === 'MOCK').length`)) >= 5);
  await axisLabelsOk('1920px');
  await shoot('01-desktop-1920-normal', 1920, 1080);
  await shoot('02-desktop-1280-normal', 1280, 800);

  // S2 CPU overload: must not reach SAFE STOP
  await click('CPU overload');
  const seen = new Set();
  for (let i = 0; i < 60; i++) {
    seen.add(await state());
    await sleep(250);
  }
  check('S2 CPU overload reaches DEGRADED', seen.has('DEGRADED'), [...seen].join(' -> '));
  check('S2 CPU overload never reaches SAFE STOP (15 s observed)', !seen.has('SAFE_STOP'), [...seen].join(','));
  check('S2 rule R1 reported', (await text('active-rule')).startsWith('R1'));
  check('S2 SafeBeat keep-out clear', (await text('verdict-safebeat')).includes('clear'));
  check('S2 naive keep-out violation shown', (await text('verdict-naive')).includes('KEEP-OUT VIOLATION'));
  check('Mock banner still visible under fault', (await text('mock-banner')).includes('MOCK TELEMETRY'));
  // D01: the keep-out label must not be covered by the naive arm marker inside the zone.
  const overlap = await js(`(() => {
    const label = [...document.querySelectorAll('[data-testid="keep-out"] text')].find(t => t.textContent.includes('PATIENT KEEP-OUT'));
    const tip = [...document.querySelectorAll('g[aria-label="Naive arm"] circle')].pop();
    if (!label || !tip) return { ok: false, why: 'missing elements' };
    const a = label.getBoundingClientRect(), b = tip.getBoundingClientRect();
    const hit = a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
    return { ok: !hit, why: hit ? 'intersects' : 'separate' };
  })()`);
  check('D01 keep-out label not covered by the naive arm marker', overlap.ok, overlap.why);
  await shoot('03-desktop-1920-cpu-overload-degraded', 1920, 1080);
  await click('Clear faults');
  check('S2 back to NORMAL after Clear faults', await waitForState('NORMAL', 2000));

  // S3 AI delay 200 ms
  await sleep(1000);
  await click('AI delay 200 ms');
  check('S3 AI delay enters DEGRADED', await waitForState('DEGRADED', 500));
  check('S3 AI delay escalates to SAFE STOP', await waitForState('SAFE_STOP', 3000));
  check('S3 assertive announcement', (await text('announce-assertive')).includes('SAFE STOP'));
  await sleep(1500);
  await shoot('04-desktop-1920-ai-delay-safe-stop', 1920, 1080);
  await click('Clear faults');
  await sleep(200);
  await click('Recover');
  check('S3 RECOVER shown after Recover', await waitForState('RECOVER', 500));
  await shoot('05-desktop-1920-recover', 1920, 1080, false);
  check('S3 returns to NORMAL after re-validation', await waitForState('NORMAL', 2500));

  // S4 AI process termination
  await sleep(1500);
  await click('AI process termination');
  check('S4 AI termination reaches SAFE STOP', await waitForState('SAFE_STOP', 500));
  check('S4 rule R5 reported', (await text('active-rule')).startsWith('R5'));
  await sleep(3000);
  check('S4 naive loop down or violation shown', /CONTROL LOOP DOWN|KEEP-OUT VIOLATION/.test(await text('verdict-naive')));
  await shoot('06-desktop-1920-ai-termination-safe-stop', 1920, 1080);
  for (const [w, h, label] of [
    [768, 1024, 'tablet-768'],
    [390, 844, 'mobile-390'],
    [360, 740, 'mobile-360'],
  ]) {
    await viewport(w, h);
    await sleep(700);
    await axisLabelsOk(`${w}px`);
    check(`Mock banner visible at ${w}px`, await js(`(() => { const b = document.querySelector('[data-testid="mock-banner"]'); const r = b.getBoundingClientRect(); return r.width > 0 && r.height > 0; })()`));
    await shoot(`07-${label}-ai-termination`, w, h);
  }
  await shoot('08-mobile-390-viewport-top', 390, 844, false);

  // Reset with confirmation
  await click('Reset scenario');
  await sleep(100);
  await click('Confirm reset');
  check('Reset returns to NORMAL', await waitForState('NORMAL', 800));
  await sleep(300);
  check('Reset clears active faults', (await text('active-faults')) === 'None');
  const log = await text('event-log');
  check('Reset clears the log and records the reset', log.includes('Scenario reset') && !log.includes('Fault injected'));
  await shoot('09-desktop-1920-after-reset', 1920, 1080);

  // ---------------- D01 defect-specific checks ----------------
  await sleep(1500);
  check('D01 SB-002 mock telemetry reported LIVE, no stale banner', (await text('header-health')) === 'LIVE' && (await js(`document.querySelector('[data-testid="telemetry-health"]').dataset.health`)) === 'live');
  check('D01 SB-002 supervisor state shown as current when live', (await js(`document.querySelector('[data-testid="supervisor-state"]').dataset.historical`)) === 'false');

  const sbStats = (await text('stats-safebeat')).replace(/\s+/g, '');
  const peak = Number((sbStats.match(/Peak([\d.]+)ms/) ?? [])[1]);
  const over = Number((sbStats.match(/Over10ms(\d+)/) ?? [])[1]);
  check('D01 SB-004 "Over 10 ms" consistent with the 10 ms target', Number.isFinite(peak) && Number.isFinite(over) && (peak > 10 ? over >= 1 : over === 0), `peak ${peak} ms, over ${over}`);

  // SB-006: 40 synchronous clicks before React can disable the control.
  await js(`(() => { const b = [...document.querySelectorAll('button')].find(x => x.textContent.includes('AI process termination')); for (let i = 0; i < 40; i++) b.click(); })()`);
  await sleep(600);
  const burst = await js(`(() => { const items = [...document.querySelectorAll('[data-testid="event-log"] li')].map(li => li.textContent); return { injected: items.filter(t => t.includes('Fault injected: AI process termination')).length, failed: items.filter(t => t.includes('failed')).length }; })()`);
  check('D01 SB-006 40 rapid clicks inject one fault and log no duplicate rejections', burst.injected === 1 && burst.failed === 0, `injected ${burst.injected}, failure entries ${burst.failed}`);
  check('D01 SB-006 burst still reaches SAFE STOP', await waitForState('SAFE_STOP', 1000));

  await click('CPU overload');
  await sleep(300);
  const hint = await text('recovery-hint');
  check('D01 recovery hint matches mock behaviour (termination + CPU)', /restarts the AI/i.test(hint) && /CPU overload stays active/.test(hint) && !/Clear faults first/.test(hint), hint);
  await click('Recover');
  check('D01 Recover with CPU still active re-validates to DEGRADED', await waitForState('DEGRADED', 2500));
  check('D01 naive loop not restarted by SafeBeat recovery', (await text('comparison-panel')).includes('Control loop down'));
  await click('Clear faults');
  check('D01 Clear faults restarts the naive controller', await waitFor(`!document.querySelector('[data-testid="comparison-panel"]').textContent.includes('Control loop down')`, 1000));
  check('D01 back to NORMAL', await waitForState('NORMAL', 2000));

  const contrastProbe = await js(`(() => {
    const el = document.querySelector('[data-testid="supervisor-panel"] dt');
    const panel = document.querySelector('[data-testid="supervisor-panel"]');
    return { fg: getComputedStyle(el).color, bg: getComputedStyle(panel).backgroundColor };
  })()`);
  const cr = contrast(contrastProbe.fg, contrastProbe.bg);
  check('D01 small label text contrast >= 4.5:1 (computed colours)', cr >= 4.5, `${contrastProbe.fg} on ${contrastProbe.bg} = ${cr.toFixed(2)}:1`);

  await viewport(360, 740);
  await sleep(600);
  const targets = await js(`[...document.querySelectorAll('[data-testid="event-log"] [role="group"] button')].map(b => { const r = b.getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height)]; })`);
  check('D01 event log filter buttons >= 44x44 px at 360 px', targets.length === 4 && targets.every(([w, h]) => w >= 44 && h >= 44), JSON.stringify(targets));
  await viewport(1920, 1080);
  await sleep(300);
  await click('Reset scenario');
  check('D01 reset before soak', await waitForState('NORMAL', 800));

  // Bounds and leaks. Fill the 600-sample window (30 s at 20 Hz) under a fault,
  // take a warm baseline, then run 60 s more and compare.
  await click('CPU overload');
  await sleep(35_000);
  const samples = Number(((await text('latency-charts')).match(/(\d+) samples/) ?? [])[1]);
  check('Latency history bounded at 600 samples', samples === 600, `${samples} samples after 35 s`);
  const before = await metrics();
  const t0 = await js('performance.now()');
  const c0 = await js('window.__sbCommits');
  const frame0 = Number(((await js(`document.querySelector('header')?.textContent ?? ''`)).match(/Frame(\d+)/) ?? [])[1]);
  await sleep(30_000);
  await click('Clear faults');
  await sleep(30_000);
  const after = await metrics();
  const wallS = ((await js('performance.now()')) - t0) / 1000;
  const c1 = await js('window.__sbCommits');
  const frame1 = Number(((await js(`document.querySelector('header')?.textContent ?? ''`)).match(/Frame(\d+)/) ?? [])[1]);
  const scenarioS = ((frame1 - frame0) * 50) / 1000; // 50 ms per frame
  check('Scenario time keeps pace with wall clock', Math.abs(scenarioS - wallS) / wallS < 0.05, `${scenarioS.toFixed(1)} s scenario over ${wallS.toFixed(1)} s wall`);
  const logItems = await js(`document.querySelectorAll('[data-testid="event-log"] li').length`);
  check('Event log bounded at 200', logItems <= 200, `${logItems} items`);
  check('DOM node count does not grow (warm)', after.nodes - before.nodes < 500, `${before.nodes} -> ${after.nodes}`);
  check('Event listener count stable', after.listeners - before.listeners < 50, `${before.listeners} -> ${after.listeners}`);
  check('JS heap growth below 10 MB over 60 s (warm)', after.heapMB - before.heapMB < 10, `${before.heapMB} MB -> ${after.heapMB} MB`);
  const cps = (c1 - c0) / wallS;
  check('D01 SB-005 React commits <= 20/s during telemetry (production build)', cps <= 20, `${cps.toFixed(2)} commits/s, ${((frame1 - frame0) / wallS).toFixed(2)} frames/s over ${wallS.toFixed(1)} s`);

  check('No browser console errors, warnings or exceptions', consoleProblems.length === 0, consoleProblems.slice(0, 5).join(' | '));
} catch (e) {
  check('Script completed', false, e instanceof Error ? e.message : String(e));
} finally {
  const failed = checks.filter((c) => !c.pass);
  writeFileSync(join(shotDir, 'browser-acceptance.json'), JSON.stringify({ url, ranAt: new Date().toISOString(), passed: checks.length - failed.length, failed: failed.length, checks, consoleProblems }, null, 2));
  console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
  if (failed.length) exitCode = 1;
  await b.close();
  process.exit(exitCode);
}
