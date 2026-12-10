// Dev-only SB-001/SB-002 real-browser check against scripts/health-harness.
// Build: npx vite build scripts/health-harness --config vite.config.ts --outDir <dir> --emptyOutDir
// Usage: node scripts/health-check.mjs <url> [screenshotDir] [chromePath]
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { launch, resolveChrome, sleep } from './lib/cdp.mjs';

const url = process.argv[2] ?? 'http://127.0.0.1:4326/';
const shotDir = process.argv[3];
const b = await launch({ chrome: resolveChrome(process.argv[4]), port: 9344 });
let failed = 0;
const problems = [];
b.onEvent((m) => {
  if (m.method === 'Runtime.exceptionThrown' || (m.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(m.params.type))) problems.push(JSON.stringify(m.params).slice(0, 200));
});
const check = (name, pass, detail = '') => {
  if (!pass) failed++;
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
};
const view = () =>
  b.js(`(() => ({
    health: document.querySelector('[data-testid="telemetry-health"]')?.dataset.health,
    chip: document.querySelector('[data-testid="header-health"]')?.textContent,
    state: document.querySelector('[data-testid="supervisor-state"]')?.dataset.state,
    historical: document.querySelector('[data-testid="supervisor-state"]')?.dataset.historical,
    banner: document.querySelector('[data-testid="telemetry-health"]')?.textContent ?? '',
    staleTags: document.querySelectorAll('[data-testid="stale-tag"]').length,
    rejected: document.querySelector('[data-testid="header-rejected"]')?.textContent,
    seq: Number((document.querySelector('header')?.textContent ?? '').match(/Frame(\\d+)/)?.[1]),
  }))()`);
const shot = async (name) => {
  if (!shotDir) return;
  const { data } = await b.send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(join(shotDir, name), Buffer.from(data, 'base64'));
};
const h = (expr) => b.js(`window.__harness.${expr}`);

try {
  await b.send('Page.enable');
  await b.send('Runtime.enable');
  await b.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await b.send('Page.navigate', { url });
  // Startup readiness: wait (bounded) for the first LIVE instead of judging at a fixed 2 s (A03 first-run flake).
  const tStart = Date.now();
  let v = await view();
  while (Date.now() - tStart < 10_000 && v.health !== 'live') {
    await sleep(50);
    v = await view();
  }
  check('Streaming telemetry is LIVE and current', v.health === 'live' && v.chip === 'LIVE' && v.historical === 'false', JSON.stringify({ health: v.health, historical: v.historical, readyMs: Date.now() - tStart }));

  // SB-001: drive to SAFE STOP, then replay an early NORMAL frame.
  await b.js(`(() => { const btn = [...document.querySelectorAll('button')].find(x => x.textContent.includes('AI process termination')); btn.click(); })()`);
  await sleep(800);
  v = await view();
  check('Reaches SAFE STOP', v.state === 'SAFE_STOP', v.state);
  const replayed = await h('replay(5)');
  await sleep(300);
  v = await view();
  check('SB-001 replayed older NORMAL frame does not overwrite SAFE STOP', replayed === true && v.state === 'SAFE_STOP' && Number(v.rejected) >= 1, `state ${v.state}, rejected ${v.rejected}`);
  await shot('d01-ordering-safe-stop-kept.png');

  // SB-002: silence -> STALE, historical display, no fabricated state change.
  await h(`mode = 'silent'`);
  await sleep(900);
  v = await view();
  check('SB-002 silence beyond 500 ms shows STALE', v.health === 'stale' && v.chip === 'STALE', v.health);
  check('SB-002 last state shown as historical, not changed', v.state === 'SAFE_STOP' && v.historical === 'true' && /not current/.test(v.banner) && v.staleTags >= 4, `${v.state}/${v.historical}, tags ${v.staleTags}`);
  check('SB-002 banner shows last-update age', /Last valid frame received [\d.]+ s ago/.test(v.banner), v.banner.slice(0, 120));
  await shot('d01-telemetry-stale.png');

  // Resume, recover to NORMAL, then malformed frames only -> INVALID.
  await h(`mode = 'stream'`);
  await sleep(400);
  await b.js(`(() => { const btn = [...document.querySelectorAll('button')].find(x => x.textContent.trim().startsWith('Recover')); btn.click(); })()`);
  await sleep(2200);
  v = await view();
  check('Resumed stream is LIVE again and recovered to NORMAL', v.health === 'live' && v.state === 'NORMAL', `${v.health}/${v.state}`);
  await h(`mode = 'invalid'`);
  await sleep(900);
  v = await view();
  check('SB-002 only malformed frames -> INVALID, NORMAL shown as historical', v.health === 'invalid' && v.state === 'NORMAL' && v.historical === 'true', `${v.health}/${v.historical}`);
  await shot('d01-telemetry-invalid.png');

  // Disconnect -> DISCONNECTED immediately; reconnect + fresh frame -> LIVE.
  await h(`mode = 'stream'`);
  await sleep(300);
  await h('linkLost()');
  await sleep(150);
  v = await view();
  check('SB-002 link loss -> DISCONNECTED, state historical, no SAFE STOP fabricated', v.health === 'disconnected' && v.historical === 'true' && v.state === 'NORMAL', `${v.health}/${v.state}`);
  await shot('d01-telemetry-disconnected.png');
  await h('linkBack()');
  await sleep(400);
  v = await view();
  check('SB-002 reconnect with fresh frames -> LIVE', v.health === 'live' && v.historical === 'false', v.health);
  check('No browser errors or warnings', problems.length === 0, problems.slice(0, 3).join(' | '));
} finally {
  await b.close();
}
process.exit(failed ? 1 : 0);
