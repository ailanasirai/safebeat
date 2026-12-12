// Dev-only production soak. Alternates normal operation with fault/clear/recover
// cycles and samples React commits/s, heap (post-GC), DOM nodes, listeners,
// history and event caps, and scenario-time drift.
// Usage: node scripts/soak.mjs <url> [minutes] [outJson] [chromePath]
import { writeFileSync } from 'node:fs';
import { COMMIT_COUNTER, launch, resolveChrome, sleep } from './lib/cdp.mjs';

const url = process.argv[2] ?? 'http://127.0.0.1:4317/';
const minutes = Number(process.argv[3] ?? 10);
const out = process.argv[4];
const b = await launch({ chrome: resolveChrome(process.argv[5]), port: 9346 });
const problems = [];
b.onEvent((m) => {
  if (m.method === 'Runtime.exceptionThrown' || (m.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(m.params.type))) problems.push(JSON.stringify(m.params).slice(0, 200));
});
const click = (label) => b.js(`(() => { const x = [...document.querySelectorAll('button')].find(e => e.textContent.trim().startsWith(${JSON.stringify(label)})); if (x && !x.disabled) { x.click(); return true; } return false; })()`);
const sample = async () => {
  await b.send('HeapProfiler.collectGarbage');
  await sleep(200);
  const { metrics } = await b.send('Performance.getMetrics');
  const g = (n) => metrics.find((x) => x.name === n)?.value ?? 0;
  const ui = await b.js(`({ t: performance.now(), commits: window.__sbCommits, frame: Number(document.querySelector('header').textContent.match(/Frame(\\d+)/)?.[1]), samples: Number(document.querySelector('[data-testid="latency-charts"]').textContent.match(/(\\d+) samples/)?.[1]), events: document.querySelectorAll('[data-testid="event-log"] li').length, health: document.querySelector('[data-testid="telemetry-health"]').dataset.health })`);
  return { ...ui, heapMB: +(g('JSHeapUsedSize') / 1048576).toFixed(2), nodes: g('Nodes'), listeners: g('JSEventListeners') };
};

const records = [];
try {
  await b.send('Page.enable');
  await b.send('Runtime.enable');
  await b.send('Performance.enable');
  await b.send('Page.addScriptToEvaluateOnNewDocument', { source: COMMIT_COUNTER });
  await b.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await b.send('Page.navigate', { url });
  await sleep(35_000);
  const start = await sample();
  records.push({ phase: 'start', ...start });
  const end = Date.now() + minutes * 60_000;
  let phase = 'normal';
  let phaseStart = await sample();
  const phases = { normal: { commits: 0, secs: 0 }, faults: { commits: 0, secs: 0 } };
  while (Date.now() < end) {
    // 60 s of one phase, then switch.
    const until = Math.min(end, Date.now() + 60_000);
    while (Date.now() < until) {
      if (phase === 'faults') {
        await click('AI process termination');
        await sleep(3000);
        await click('Clear faults');
        await sleep(500);
        await click('Recover');
        await sleep(3500);
      } else await sleep(5000);
    }
    const s = await sample();
    records.push({ phase, ...s });
    phases[phase].commits += s.commits - phaseStart.commits;
    phases[phase].secs += (s.t - phaseStart.t) / 1000;
    phaseStart = s;
    phase = phase === 'normal' ? 'faults' : 'normal';
  }
  const last = records[records.length - 1];
  const wall = (last.t - start.t) / 1000;
  const summary = {
    url,
    windowSeconds: +wall.toFixed(1),
    commitsPerSecond: +((last.commits - start.commits) / wall).toFixed(2),
    normalCommitsPerSecond: +(phases.normal.commits / phases.normal.secs).toFixed(2),
    faultCommitsPerSecond: +(phases.faults.commits / phases.faults.secs).toFixed(2),
    framesPerSecond: +((last.frame - start.frame) / wall).toFixed(2),
    heapMB: { start: start.heapMB, end: last.heapMB, max: Math.max(...records.map((r) => r.heapMB)) },
    nodes: { start: start.nodes, end: last.nodes, max: Math.max(...records.map((r) => r.nodes)) },
    listeners: { min: Math.min(...records.map((r) => r.listeners)), max: Math.max(...records.map((r) => r.listeners)) },
    maxSamples: Math.max(...records.map((r) => r.samples)),
    maxEvents: Math.max(...records.map((r) => r.events)),
    consoleProblems: problems.length,
  };
  console.log(JSON.stringify(summary, null, 2));
  if (out) writeFileSync(out, JSON.stringify({ summary, records, problems }, null, 2));
} finally {
  await b.close();
}
