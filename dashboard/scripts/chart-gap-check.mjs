// Dev-only SB-003 browser check: builds nothing; expects the harness to be served.
// Build: npx vite build scripts/chart-harness --config vite.config.ts --outDir <dir> --emptyOutDir
// Usage: node scripts/chart-gap-check.mjs <url> [outPng] [chromePath]
import { writeFileSync } from 'node:fs';
import { launch, resolveChrome, sleep } from './lib/cdp.mjs';

const url = process.argv[2] ?? 'http://127.0.0.1:4324/';
const out = process.argv[3];
const b = await launch({ chrome: resolveChrome(process.argv[4]), port: 9342 });
let failed = 0;
const check = (name, pass, detail) => {
  if (!pass) failed++;
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}  (${detail})`);
};
try {
  await b.send('Page.enable');
  await b.send('Emulation.setDeviceMetricsOverride', { width: 1600, height: 700, deviceScaleFactor: 1, mobile: false });
  await b.send('Page.navigate', { url });
  await sleep(2500);
  const r = await b.js(`(() => {
    const curves = [...document.querySelectorAll('.recharts-line-curve')].map((p) => ({ stroke: p.getAttribute('stroke'), d: p.getAttribute('d') || '' }));
    const seg = (d) => (d.match(/M/g) || []).length;
    const byColor = (c) => curves.find((x) => x.stroke === c);
    const ai = byColor('#a78bfa'), sb = byColor('#2dd4bf');
    const diamonds = document.querySelectorAll('.recharts-line-dots path').length;
    const text = document.querySelector('[data-testid="latency-charts"]').textContent;
    return { expected: window.__expected, aiSegments: ai ? seg(ai.d) : -1, sbSegments: sb ? seg(sb.d) : -1, aiPoints: ai ? (ai.d.match(/[ML]/g) || []).length : 0, diamonds,
      aiPeakText: /Peak210\\.0ms/.test(text.replace(/\\s+/g, '')), loopPeakText: /Peak60\\.0ms/.test(text.replace(/\\s+/g, '')) };
  })()`);
  check('AI line has one drawn segment per valid run (every gap kept)', r.aiSegments === r.expected.aiSegments, `drawn ${r.aiSegments}, expected ${r.expected.aiSegments}`);
  check('SafeBeat line keeps its isolated gap', r.sbSegments === r.expected.safebeatSegments, `drawn ${r.sbSegments}, expected ${r.expected.safebeatSegments}`);
  check('AI series is downsampled (bounded)', r.aiPoints > 0 && r.aiPoints <= 300 * 4, `${r.aiPoints} drawn points for 600 samples`);
  check('Narrow AI spike (210 ms) kept', r.aiPeakText, 'peak readout');
  check('Narrow loop spike (60 ms) kept and marked', r.loopPeakText && r.diamonds > 0, `${r.diamonds} diamonds`);
  if (out) {
    const { data } = await b.send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(out, Buffer.from(data, 'base64'));
  }
} finally {
  await b.close();
}
process.exit(failed ? 1 : 0);
