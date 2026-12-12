// Dev-only browser smoke test of mock mode and recorded QNX replay mode.
// Usage: node scripts/replay-smoke.mjs <url> [screenshot.png] [chromePath]
import { writeFileSync } from 'node:fs';
import { launch, resolveChrome, sleep } from './lib/cdp.mjs';

const url = process.argv[2] ?? 'http://127.0.0.1:4317/';
const out = process.argv[3];
const b = await launch({ chrome: resolveChrome(process.argv[4]), port: 9347 });
let failed = 0;
const problems = [];
b.onEvent((m) => {
  if (m.method === 'Runtime.exceptionThrown' || (m.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(m.params.type))) problems.push(JSON.stringify(m.params).slice(0, 200));
});
const check = (name, pass, detail = '') => {
  if (!pass) failed++;
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
};
const t = (id) => b.js(`document.querySelector('[data-testid="${id}"]')?.textContent ?? null`);
const click = (label) => b.js(`(() => { const x = [...document.querySelectorAll('button')].find(e => e.textContent.trim() === ${JSON.stringify(label)}); if (!x) return false; x.click(); return true; })()`);
async function until(fn, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await sleep(50);
  }
  return false;
}

try {
  await b.send('Page.enable');
  await b.send('Runtime.enable');
  await b.send('Emulation.setDeviceMetricsOverride', { width: 1600, height: 1000, deviceScaleFactor: 1, mobile: false });
  await b.send('Page.navigate', { url });
  check('Mock mode loads with the MOCK TELEMETRY banner', await until(async () => (await t('mock-banner'))?.includes('MOCK TELEMETRY'), 10_000));
  check('Mock telemetry is LIVE', await until(async () => (await b.js(`document.querySelector('[data-testid="telemetry-health"]')?.dataset.health`)) === 'live', 5000));
  await click('Recorded QNX replay');
  check('Replay banner shown', await until(async () => (await t('replay-banner'))?.includes('RECORDED QNX VM REPLAY — NOT LIVE DATA'), 5000));
  check('Recorded files loaded', await until(async () => (await t('naive-final')) !== null, 5000), (await t('replay-error')) ?? '');
  check('Mock banner and live controls hidden', (await t('mock-banner')) === null && !(await b.js(`[...document.querySelectorAll('button')].some(x => /CPU overload|Recover|Reset scenario/.test(x.textContent))`)));
  check('Final totals naive 46 / SafeBeat 0', (await t('naive-final'))?.includes('46 in keep-out') && (await t('safebeat-final'))?.includes('0 in keep-out'), `${await t('naive-final')} | ${await t('safebeat-final')}`);
  await b.js(`(() => { const s = document.querySelector('select[aria-label="Playback speed"]'); s.value = '4'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await click('Play');
  const t0 = Date.now();
  check('Playback reaches the end and stops', await until(async () => (await t('replay-time'))?.includes('end of recorded runs'), 10_000), `${Date.now() - t0} ms at 4x`);
  check('Cumulative counts at end 46 / 0', (await t('naive-so-far')) === '46' && (await t('safebeat-so-far')) === '0');
  check('Path and rectangular keep-out drawn', await b.js(`!!document.querySelector('[data-testid="workspace-naive"] polyline') && !!document.querySelector('[data-testid="workspace-naive-keepout"]')`));
  check('Hash records replay mode', (await b.js('location.hash')) === '#replay');
  if (out) {
    await sleep(300);
    const size = await b.js('({ h: document.documentElement.scrollHeight })');
    await b.send('Emulation.setDeviceMetricsOverride', { width: 1600, height: size.h, deviceScaleFactor: 1, mobile: false });
    await sleep(300);
    const { data } = await b.send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: 1600, height: size.h, scale: 1 }, captureBeyondViewport: true });
    writeFileSync(out, Buffer.from(data, 'base64'));
  }
  await click('Mock demo (simulated)');
  check('Back to mock mode', await until(async () => (await t('mock-banner')) !== null, 3000));
  check('No browser errors or warnings', problems.length === 0, problems.slice(0, 2).join(' | '));
} catch (e) {
  check('Script completed', false, e instanceof Error ? e.message : String(e));
} finally {
  await b.close();
}
process.exit(failed ? 1 : 0);
