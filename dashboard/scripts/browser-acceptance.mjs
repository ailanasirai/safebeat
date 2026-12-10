// Dev-only real-browser acceptance run for the mock dashboard.
// Drives headless Chrome over the DevTools Protocol (no npm dependencies, Node >= 22),
// exercises every control, asserts reported states, collects console errors,
// checks bounded buffers and heap growth, and captures screenshots.
//
// Usage: npm run build && npx vite preview --port 4317 --strictPort
//        node scripts/browser-acceptance.mjs [url] [chromePath]
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const url = process.argv[2] ?? 'http://localhost:4317/';
const chrome = process.argv[3] ?? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const shotDir = join(process.cwd(), 'docs', 'screenshots');
const port = 9334;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

mkdirSync(shotDir, { recursive: true });
const profile = mkdtempSync(join(tmpdir(), 'sb-chrome-'));
const proc = spawn(chrome, ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, '--hide-scrollbars', '--force-device-scale-factor=1', 'about:blank'], { stdio: 'ignore' });

const checks = [];
const consoleProblems = [];
function check(name, pass, detail = '') {
  checks.push({ name, pass: Boolean(pass), detail: String(detail) });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}

async function pageTarget() {
  for (let i = 0; i < 50; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const page = list.find((t) => t.type === 'page');
      if (page) return page.webSocketDebuggerUrl;
    } catch {
      /* not ready */
    }
    await sleep(200);
  }
  throw new Error('Chrome did not start');
}

const ws = new WebSocket(await pageTarget());
await new Promise((r) => ws.addEventListener('open', r, { once: true }));
let id = 0;
const pending = new Map();
ws.addEventListener('message', (m) => {
  const msg = JSON.parse(m.data);
  if (msg.id && pending.has(msg.id)) {
    pending.get(msg.id)(msg);
    pending.delete(msg.id);
    return;
  }
  if (msg.method === 'Runtime.consoleAPICalled' && ['error', 'warning', 'assert'].includes(msg.params.type)) {
    consoleProblems.push(`${msg.params.type}: ${msg.params.args.map((a) => a.value ?? a.description ?? '').join(' ')}`);
  } else if (msg.method === 'Runtime.exceptionThrown') {
    consoleProblems.push(`exception: ${msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text}`);
  } else if (msg.method === 'Log.entryAdded' && ['error', 'warning'].includes(msg.params.entry.level)) {
    consoleProblems.push(`log ${msg.params.entry.level}: ${msg.params.entry.text} ${msg.params.entry.url ?? ''}`);
  }
});
const send = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const n = ++id;
    pending.set(n, (msg) => (msg.error ? reject(new Error(`${method}: ${msg.error.message}`)) : resolve(msg.result)));
    ws.send(JSON.stringify({ id: n, method, params }));
  });
async function js(expression) {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? 'evaluate failed');
  return r.result.value;
}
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
  const size = await js('({ w: document.documentElement.scrollWidth, h: document.documentElement.scrollHeight })');
  check(`No horizontal overflow at ${width}px (${name})`, size.w <= width, `scrollWidth ${size.w}`);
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

let exitCode = 0;
try {
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Log.enable');
  await send('Performance.enable');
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

  // Bounds and leaks. Fill the 600-sample window (30 s at 20 Hz) under a fault,
  // take a warm baseline, then run 60 s more and compare.
  await click('CPU overload');
  await sleep(35_000);
  const samples = Number(((await text('latency-charts')).match(/(\d+) samples/) ?? [])[1]);
  check('Latency history bounded at 600 samples', samples === 600, `${samples} samples after 35 s`);
  const before = await metrics();
  const t0 = await js('performance.now()');
  const frame0 = Number(((await js(`document.querySelector('header')?.textContent ?? ''`)).match(/Frame(\d+)/) ?? [])[1]);
  await sleep(30_000);
  await click('Clear faults');
  await sleep(30_000);
  const after = await metrics();
  const wallS = ((await js('performance.now()')) - t0) / 1000;
  const frame1 = Number(((await js(`document.querySelector('header')?.textContent ?? ''`)).match(/Frame(\d+)/) ?? [])[1]);
  const scenarioS = ((frame1 - frame0) * 50) / 1000; // 50 ms per frame
  check('Scenario time keeps pace with wall clock', Math.abs(scenarioS - wallS) / wallS < 0.05, `${scenarioS.toFixed(1)} s scenario over ${wallS.toFixed(1)} s wall`);
  const logItems = await js(`document.querySelectorAll('[data-testid="event-log"] li').length`);
  check('Event log bounded at 200', logItems <= 200, `${logItems} items`);
  check('DOM node count does not grow (warm)', after.nodes - before.nodes < 500, `${before.nodes} -> ${after.nodes}`);
  check('Event listener count stable', after.listeners - before.listeners < 50, `${before.listeners} -> ${after.listeners}`);
  check('JS heap growth below 10 MB over 60 s (warm)', after.heapMB - before.heapMB < 10, `${before.heapMB} MB -> ${after.heapMB} MB`);

  check('No browser console errors, warnings or exceptions', consoleProblems.length === 0, consoleProblems.slice(0, 5).join(' | '));
} catch (e) {
  check('Script completed', false, e instanceof Error ? e.message : String(e));
} finally {
  const failed = checks.filter((c) => !c.pass);
  writeFileSync(join(shotDir, 'browser-acceptance.json'), JSON.stringify({ url, ranAt: new Date().toISOString(), passed: checks.length - failed.length, failed: failed.length, checks, consoleProblems }, null, 2));
  console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
  if (failed.length) exitCode = 1;
  ws.close();
  proc.kill();
  await sleep(500);
  try {
    rmSync(profile, { recursive: true, force: true });
  } catch {
    /* profile may still be locked on Windows */
  }
  process.exit(exitCode);
}
