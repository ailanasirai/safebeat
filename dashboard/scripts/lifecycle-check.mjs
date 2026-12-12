// Dev-only D02 real-browser lifecycle checks against scripts/health-harness
// (production TelemetryProvider + Dashboard, scripted adapter, TEST FIXTURE overlay).
// Build: npx vite build scripts/health-harness --config vite.config.ts --outDir ../../.tmp-health --emptyOutDir
// Usage: node scripts/lifecycle-check.mjs <url> [screenshotDir] [chromePath]
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { launch, resolveChrome, sleep } from './lib/cdp.mjs';

const url = process.argv[2] ?? 'http://127.0.0.1:4326/';
const shotDir = process.argv[3];
const b = await launch({ chrome: resolveChrome(process.argv[4]), port: 9345 });
let failed = 0;
const results = [];
const problems = [];
b.onEvent((m) => {
  if (m.method === 'Runtime.exceptionThrown' || (m.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(m.params.type))) problems.push(JSON.stringify(m.params).slice(0, 200));
});
const check = (name, pass, detail = '') => {
  if (!pass) failed++;
  results.push({ name, pass: Boolean(pass), detail: String(detail) });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
};
const view = () =>
  b.js(`(() => ({
    health: document.querySelector('[data-testid="telemetry-health"]')?.dataset.health,
    state: document.querySelector('[data-testid="supervisor-state"]')?.dataset.state,
    historical: document.querySelector('[data-testid="supervisor-state"]')?.dataset.historical,
    rejected: Number(document.querySelector('[data-testid="header-rejected"]')?.textContent),
    seq: Number((document.querySelector('header')?.textContent ?? '').match(/Frame(\\d+)/)?.[1]),
    log: document.querySelector('[data-testid="event-log"]')?.textContent ?? '',
    recoverDisabled: [...document.querySelectorAll('button')].find(x => x.textContent.trim().startsWith('Recover'))?.disabled,
    faultsDisabled: [...document.querySelectorAll('button')].filter(x => /CPU overload|AI delay|AI process/.test(x.textContent)).every(x => x.disabled),
    overlay: !!document.querySelector('[data-testid="fixture-overlay"]'),
  }))()`);
const h = (expr) => b.js(`window.__harness.${expr}`);
const click = (label) => b.js(`(() => { const x = [...document.querySelectorAll('button')].find(e => e.textContent.trim().startsWith(${JSON.stringify(label)})); if (!x) return 'missing'; if (x.disabled) return 'disabled'; x.click(); return 'clicked'; })()`);
const shot = async (name) => {
  if (!shotDir) return;
  const { data } = await b.send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(join(shotDir, name), Buffer.from(data, 'base64'));
};
async function until(pred, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pred(await view())) return true;
    await sleep(25);
  }
  return false;
}

try {
  await b.send('Page.enable');
  await b.send('Runtime.enable');
  await b.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await b.send('Page.navigate', { url });
  // Startup readiness: wait (bounded) for the first LIVE instead of judging at a fixed 2 s (A03 first-run flake).
  const tStart = Date.now();
  const ready = await until((x) => x.health === 'live', 10_000);
  let v = await view();
  check('Harness is labelled as a TEST FIXTURE and starts LIVE', v.overlay && ready, ` after ${Date.now() - tStart} ms`);

  // SB-007: unexpected session while SAFE STOP.
  await h(`injectDirect('AI_TERMINATION')`);
  check('Reaches SAFE STOP', await until((x) => x.state === 'SAFE_STOP' && x.health === 'live', 1500));
  v = await view();
  const r0 = v.rejected;
  await h(`unauthorized('never-seen', 'NORMAL')`);
  await sleep(300);
  v = await view();
  check('SB-007 unexpected-session NORMAL does not replace SAFE STOP', v.state === 'SAFE_STOP' && v.health === 'live' && v.rejected === r0 + 1, `state ${v.state}, rejected ${v.rejected}`);
  await shot('d02-unauthorized-session-rejected.png');

  // SB-007: 40 authorized transitions, then replay of the first session.
  await h('churnSessions(40)');
  check('SB-007 after 40 session transitions the old session is no longer current', await until((x) => x.health !== 'live', 1500));
  v = await view();
  const r1 = v.rejected;
  await h('replay(5)');
  await sleep(300);
  v = await view();
  check('SB-007 replay of the first session after 40 transitions is rejected (no cache eviction replay)', v.health !== 'live' && v.historical === 'true' && v.rejected > r1, `health ${v.health}, rejected ${r1} -> ${v.rejected}`);
  await h('restoreSession()');
  check('SB-007 explicit re-authorization restores LIVE', await until((x) => x.health === 'live', 1500));

  // SB-008: reconnect within 100 ms with no new frame.
  await h(`mode = 'silent'`);
  await h('linkLost()');
  await sleep(60);
  await h('linkBack()');
  let everLive = false;
  for (let i = 0; i < 12; i++) {
    v = await view();
    if (v.health === 'live') everLive = true;
    await sleep(50);
  }
  check('SB-008 quick reconnect without a new frame never shows LIVE', !everLive && v.historical === 'true', `health ${v.health}`);
  check('SB-008 historical SAFE STOP does not enable Recover', v.recoverDisabled === true);
  await shot('d02-reconnect-no-data.png');
  await h(`mode = 'stream'`);
  check('SB-008 first valid frame on the new connection restores LIVE', await until((x) => x.health === 'live', 1500));

  // D03 SB-010: delayed callbacks from a closed connection cannot reopen it.
  const seqBefore = (await view()).seq;
  const rejBefore = (await view()).rejected;
  await h('replayClosedConnection(0)'); // connection 1 is closed; connection 2 is current
  await sleep(300);
  v = await view();
  check('D03 SB-010 delayed connected/session/frame of a closed connection are rejected while LIVE', v.health === 'live' && v.rejected > rejBefore && v.seq < seqBefore + 4000, `rejected ${rejBefore} -> ${v.rejected}, frame ${v.seq}`);
  await h('linkLost()'); // close connection 2
  await h('replayClosedConnection(1)');
  let reopened = false;
  for (let i = 0; i < 12; i++) {
    v = await view();
    if (v.health === 'live') reopened = true;
    await sleep(50);
  }
  check('D03 SB-010 after disconnect, delayed callbacks of that connection never restore LIVE', !reopened && v.health === 'disconnected', `health ${v.health}`);
  await shot('d03-closed-connection-stays-closed.png');
  await h('linkBack()'); // connection 3
  check('D03 SB-010 legitimate reconnection with a higher id restores LIVE', await until((x) => x.health === 'live', 1500));

  // D03 SB-011: an obsolete session callback must not settle a pending command.
  await h('holdAcks = true');
  const logLen = await h('commandLog.length');
  await click('CPU overload');
  await sleep(150);
  await h('obsoleteSession(0)');
  await h('obsoleteSession(1)');
  await sleep(150);
  v = await view();
  const stillPending = await b.js(`[...document.querySelectorAll('button')].some(x => x.textContent.includes('CPU overload') && x.textContent.includes('Sending'))`);
  check('D03 SB-011 command still pending after obsolete session callbacks', (await h('commandLog.length')) === logLen + 1 && !/outcome unknown/.test(v.log) && stillPending, `pending shown: ${stillPending}, log has unknown: ${/outcome unknown/.test(v.log)}`);
  await h('releaseAcks(true)');
  await h('holdAcks = false');
  await sleep(300);
  v = await view();
  check('D03 SB-011 the real acknowledgement is accepted (no unknown, no late-ack entry)', !/CPU overload: outcome unknown/.test(v.log) && !/Late acknowledgement for CPU overload/.test(v.log), 'log clean');
  await click('Clear faults');
  await until((x) => x.state === 'NORMAL' || x.state === 'DEGRADED', 2500);

  // SB-009: held reset acknowledgement must not block telemetry.
  await h('holdAcks = true');
  let c = await click('Reset scenario');
  if (c === 'clicked') {
    await sleep(100);
    c = await click('Confirm reset');
  }
  await sleep(150);
  v = await view();
  const lastCmd = await h('commandLog.at(-1)');
  check('SB-009 reset sent and pending', lastCmd === 'RESET_SCENARIO' && v.faultsDisabled === true, `last command ${lastCmd}, confirm ${c}, faults disabled ${v.faultsDisabled}`);
  const seqA = v.seq;
  await sleep(600);
  v = await view();
  check('SB-009 routine telemetry keeps publishing while reset is pending', v.seq > seqA && v.health === 'live', `frame ${seqA} -> ${v.seq}`);
  await h(`injectDirect('AI_DELAY')`);
  const t0 = Date.now();
  const reached = await until((x) => x.state === 'DEGRADED' || x.state === 'SAFE_STOP', 1500);
  check('SB-009 urgent safety change visible while reset is pending', reached, `${Date.now() - t0} ms after injection`);
  const cmdsBefore = await h('commandLog.length');
  await click('Recover');
  await click('CPU overload');
  check('SB-009 Recover and fault injection are blocked while reset is pending', (await h('commandLog.length')) === cmdsBefore);
  await shot('d02-reset-pending-telemetry-live.png');
  check('SB-009 pending reset times out within the bound', await until((x) => /Reset: no acknowledgement within 5\.0 s/.test(x.log), 7000));
  v = await view();
  check('SB-009 controls usable again after the timeout', v.faultsDisabled === false || v.health !== 'live', `faults disabled ${v.faultsDisabled}`);
  const released = await h('releaseAcks(true)');
  check('SB-009 late acknowledgement is ignored and logged', released >= 1 && (await until((x) => /Late acknowledgement for Reset ignored/.test(x.log), 1500)));

  // Recovery while stale.
  await h(`injectDirect('AI_TERMINATION')`);
  await until((x) => x.state === 'SAFE_STOP', 1500);
  await h(`mode = 'silent'`);
  await sleep(800);
  v = await view();
  const before = await h('commandLog.length');
  const rc = await click('Recover');
  check('Recovery blocked while telemetry is stale (historical SAFE STOP)', v.health === 'stale' && rc === 'disabled' && (await h('commandLog.length')) === before, `health ${v.health}, ${rc}`);
  check('No browser errors or warnings', problems.length === 0, problems.slice(0, 3).join(' | '));
} catch (e) {
  check('Script completed', false, e instanceof Error ? e.message : String(e));
} finally {
  if (shotDir) writeFileSync(join(shotDir, 'lifecycle-check.json'), JSON.stringify({ url, ranAt: new Date().toISOString(), passed: results.filter((r) => r.pass).length, failed, results }, null, 2));
  await b.close();
}
process.exit(failed ? 1 : 0);
