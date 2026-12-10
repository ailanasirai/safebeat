// Dev-only: measures React root commits per second in steady normal operation.
// Usage: node scripts/measure-commits.mjs <url> [seconds] [chromePath]
import { COMMIT_COUNTER, launch, resolveChrome, sleep } from './lib/cdp.mjs';

const url = process.argv[2] ?? 'http://localhost:4317/';
const seconds = Number(process.argv[3] ?? 20);
const b = await launch({ chrome: resolveChrome(process.argv[4]), port: 9341 });
try {
  await b.send('Page.enable');
  await b.send('Page.addScriptToEvaluateOnNewDocument', { source: COMMIT_COUNTER });
  await b.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await b.send('Page.navigate', { url });
  await sleep(35_000); // fill the 600-sample window first
  const c0 = await b.js('({ c: window.__sbCommits, t: performance.now(), f: Number(document.querySelector("header").textContent.match(/Frame(\\d+)/)?.[1]) })');
  await sleep(seconds * 1000);
  const c1 = await b.js('({ c: window.__sbCommits, t: performance.now(), f: Number(document.querySelector("header").textContent.match(/Frame(\\d+)/)?.[1]) })');
  const wall = (c1.t - c0.t) / 1000;
  console.log(JSON.stringify({ url, seconds: +wall.toFixed(2), commits: c1.c - c0.c, commitsPerSecond: +((c1.c - c0.c) / wall).toFixed(2), framesPerSecond: +((c1.f - c0.f) / wall).toFixed(2) }));
} finally {
  await b.close();
}
