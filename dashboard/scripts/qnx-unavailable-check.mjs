// Dev-only SB-002 browser check for an unavailable telemetry source.
// Build the QNX-configured app first (it uses the stub adapter, no network):
//   VITE_TELEMETRY_SOURCE=qnx npx vite build --outDir <dir> --emptyOutDir
// Usage: node scripts/qnx-unavailable-check.mjs <url> [outPng] [chromePath]
import { writeFileSync } from 'node:fs';
import { launch, resolveChrome, sleep } from './lib/cdp.mjs';

const url = process.argv[2] ?? 'http://127.0.0.1:4325/';
const out = process.argv[3];
const b = await launch({ chrome: resolveChrome(process.argv[4]), port: 9343 });
let failed = 0;
const problems = [];
b.onEvent((m) => {
  if (m.method === 'Runtime.exceptionThrown' || (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error')) problems.push(m.method);
});
const check = (name, pass, detail = '') => {
  if (!pass) failed++;
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
};
try {
  await b.send('Page.enable');
  await b.send('Runtime.enable');
  await b.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await b.send('Page.navigate', { url });
  await sleep(2500);
  const r = await b.js(`(() => ({
    health: document.querySelector('[data-testid="telemetry-health"]')?.dataset.health,
    banner: document.querySelector('[data-testid="telemetry-health"]')?.textContent ?? '',
    chip: document.querySelector('[data-testid="header-health"]')?.textContent,
    state: document.querySelector('[data-testid="supervisor-state"]')?.dataset.state ?? null,
    mockBanner: !!document.querySelector('[data-testid="mock-banner"]'),
    faultsDisabled: [...document.querySelectorAll('button')].filter(x => /CPU overload|AI delay|AI process/.test(x.textContent)).every(x => x.disabled),
  }))()`);
  check('Unavailable source reported as UNAVAILABLE', r.health === 'unavailable' && r.chip === 'UNAVAILABLE', `${r.health} / ${r.chip}`);
  check('Banner says current supervisor state is unknown', /current supervisor state is unknown/i.test(r.banner));
  check('No supervisor state fabricated', r.state === null, String(r.state));
  check('No mock banner for the QNX source', !r.mockBanner);
  check('Fault controls disabled', r.faultsDisabled);
  check('No browser errors', problems.length === 0, problems.join(','));
  if (out) {
    const { data } = await b.send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(out, Buffer.from(data, 'base64'));
  }
} finally {
  await b.close();
}
process.exit(failed ? 1 : 0);
