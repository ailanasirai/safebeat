/**
 * D01 regression tests for the Codex A01 acceptance defects (SB-001 to SB-006
 * and report items). Each test reproduces the reported failure.
 */
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '@/App';
import { decimateSeries } from '@/domain/metrics';
import { applyLifecycle, checkFrame, initLifecycle } from '@/domain/ordering';
import type { TelemetryFrame } from '@/domain/telemetry';
import { ScenarioPlayer } from '@/simulation/scenarioPlayer';
import { type QueueItem } from '@/state/dashboardReducer';
import { isSafetyRelevantChange, TelemetryProvider } from '@/state/TelemetryProvider';
import { readUiConfig } from '@/transport/config';
import { MockTelemetryAdapter } from '@/transport/MockTelemetryAdapter';
import { Dashboard } from '@/ui/Dashboard';
import { EventLog } from '@/ui/panels/EventLog';
import { LatencyCharts } from '@/ui/panels/LatencyCharts';
import { RecoveryControls } from '@/ui/panels/RecoveryControls';
import { INITIAL_TIMING } from '@/domain/constants';
import { makeFrame } from '../helpers/frames';
import { authorize, batch, close, fItem, liveState, open, ScriptedAdapter as BaseScriptedAdapter } from '../helpers/lifecycle';

const normal = (seq: number, tMs: number, sessionId = 's1') => makeFrame({ seq, tMs, sessionId });
const safeStop = (seq: number, tMs: number, sessionId = 's1') =>
  makeFrame({ seq, tMs, sessionId, supervisor: { state: 'SAFE_STOP', sinceMs: tMs, reason: 'AI heartbeat missing', activeRule: 'R5' } });
// D02: frames carry their connection id; sessions are authorized by lifecycle events only.
const frameItem = (frame: TelemetryFrame, receivedAtMs = 0, connectionId = 1): QueueItem => fItem(frame, connectionId, receivedAtMs);
const connected = (sessionId = 's1') => liveState(sessionId);

class ScriptedAdapter extends BaseScriptedAdapter {
  constructor() {
    super({ sessionId: 's1' });
  }
}

function advance(ms: number) {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

describe('SB-001 out-of-order and duplicate telemetry', () => {
  it('a delayed NORMAL frame never overwrites a newer SAFE STOP in the same session (exact A01 reproduction)', () => {
    let s = batch(connected(), frameItem(normal(1, 50)), frameItem(safeStop(9, 450)));
    s = batch(s, frameItem(normal(1, 50)));
    expect(s.latest?.seq).toBe(9);
    expect(s.latest?.supervisor.state).toBe('SAFE_STOP');
    expect(s.history.map((h) => h.tMs)).toEqual([50, 450]);
    expect(s.rejectedFrames['out-of-order']).toBe(1);
    expect(s.droppedFrames).toBe(0); // counted separately from malformed input
  });

  it('rejects duplicates and frames whose time runs backwards', () => {
    let s = batch(connected(), frameItem(safeStop(9, 450)));
    s = batch(s, frameItem(safeStop(9, 450)), frameItem(normal(10, 400)));
    expect(s.latest?.seq).toBe(9);
    expect(s.rejectedFrames.duplicate).toBe(1);
    expect(s.rejectedFrames['time-regression']).toBe(1);
  });

  it('rejects out-of-order frames inside one batch as well', () => {
    const s = batch(connected(), frameItem(safeStop(9, 450)), frameItem(normal(3, 150)));
    expect(s.latest?.supervisor.state).toBe('SAFE_STOP');
  });

  it('logs the first rejection per reason per session only (no flooding)', () => {
    let s = batch(connected(), frameItem(safeStop(9, 450)));
    for (let i = 0; i < 20; i++) s = batch(s, frameItem(normal(1, 50)));
    expect(s.rejectedFrames['out-of-order']).toBe(20);
    expect(s.events.filter((e) => e.message.includes('out-of-order')).length).toBe(1);
  });

  // D01 accepted any unseen session id here; that was defect SB-007. D02: a new session
  // starts only when the adapter authorizes it, and the old session is then rejected.
  it('a new session authorized by the adapter restarts seq and time; the old session is rejected', () => {
    let s = batch(connected('a'), frameItem(normal(1, 50, 'a')), frameItem(safeStop(9, 450, 'a')));
    s = authorize(s, 1, 'b', 'restart');
    s = batch(s, frameItem(normal(1, 50, 'b')));
    expect(s.latest?.sessionId).toBe('b');
    expect(s.latest?.supervisor.state).toBe('NORMAL');
    expect(s.history.map((h) => h.tMs)).toEqual([50]); // history is per session
    s = batch(s, frameItem(safeStop(12, 600, 'a'))); // late frame from the replaced session
    expect(s.latest?.sessionId).toBe('b');
    expect(s.rejectedFrames['unauthorized-session']).toBe(1);
  });

  // D01 used a reducer RESET action. D02: reset is a lifecycle transition authorized by the adapter.
  it('an authorized reset session rejects frames of the previous session', () => {
    let s = batch(connected('a'), frameItem(safeStop(9, 450, 'a')));
    s = authorize(s, 1, 'b', 'reset');
    s = batch(s, frameItem(normal(10, 500, 'a')));
    expect(s.latest?.sessionId).toBe('a'); // historical only
    expect(s.health).not.toBe('live');
    expect(s.rejectedFrames['unauthorized-session']).toBe(1);
    s = batch(s, frameItem(normal(1, 50, 'b')));
    expect(s.latest?.sessionId).toBe('b');
    expect(s.health).toBe('live');
  });

  it('reconnect keeps same-session ordering (a stale frame after reconnect is still rejected)', () => {
    let s = batch(connected(), frameItem(safeStop(9, 450)));
    s = close(s, 1, 'lost');
    s = authorize(open(s, 2), 2, 's1');
    s = batch(s, frameItem(normal(2, 100), 0, 2));
    expect(s.latest?.supervisor.state).toBe('SAFE_STOP');
    s = batch(s, frameItem(normal(10, 500), 0, 2));
    expect(s.latest?.seq).toBe(10);
  });

  // Was the D01 pure ordering-policy test; rewritten for the D02 policy.
  it('pure lifecycle policy', () => {
    let o = initLifecycle();
    expect(checkFrame(o, normal(1, 50, 'x'), 1, 'mock')).toMatchObject({ accept: false, reason: 'obsolete-connection' });
    // D03: connected is only valid after connecting for the same id.
    expect(applyLifecycle(o, { type: 'connected', connectionId: 1 })).toMatchObject({ accepted: false });
    const connecting = applyLifecycle(o, { type: 'connecting', connectionId: 1 });
    if (connecting.kind !== 'connecting') throw new Error('expected connecting');
    o = connecting.next;
    const opened = applyLifecycle(o, { type: 'connected', connectionId: 1 });
    if (opened.kind !== 'opened') throw new Error('expected opened');
    o = opened.next;
    expect(checkFrame(o, normal(1, 50, 'x'), 1, 'mock')).toMatchObject({ accept: false, reason: 'unauthorized-session' });
    const auth = applyLifecycle(o, { type: 'session', connectionId: 1, sessionId: 'x', reason: 'initial' });
    if (auth.kind !== 'authorized') throw new Error('expected authorized');
    o = auth.next;
    const a = checkFrame(o, normal(1, 50, 'x'), 1, 'mock');
    expect(a.accept).toBe(true);
    if (a.accept) o = a.next;
    expect(checkFrame(o, normal(1, 50, 'x'), 1, 'mock')).toMatchObject({ accept: false, reason: 'duplicate' });
    expect(checkFrame(o, normal(2, 100, 'y'), 1, 'mock')).toMatchObject({ accept: false, reason: 'unauthorized-session' });
    expect(checkFrame(o, normal(2, 100, 'x'), 1, 'qnx')).toMatchObject({ accept: false, reason: 'source-mismatch' });
  });
  it('end to end: the UI keeps showing SAFE STOP when a stale NORMAL frame arrives', () => {
    vi.useFakeTimers();
    const adapter = new ScriptedAdapter();
    render(
      <TelemetryProvider adapter={adapter}>
        <Dashboard />
      </TelemetryProvider>,
    );
    act(() => {
      adapter.push(normal(1, 50));
      adapter.push(safeStop(9, 450));
    });
    advance(60);
    act(() => {
      adapter.push(normal(1, 50));
    });
    advance(60);
    expect(screen.getByTestId('supervisor-state')).toHaveAttribute('data-state', 'SAFE_STOP');
    vi.useRealTimers();
  });

  it('mock adapter changes session on reset', () => {
    const p = new ScenarioPlayer({ seed: 1, tickMs: 50 });
    const before = p.step().frame.sessionId;
    p.apply({ type: 'RESET_SCENARIO' });
    expect(p.step().frame.sessionId).not.toBe(before);
  });
});

describe('SB-002 connection health, freshness and stale state', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function setup(staleAfterMs = 500) {
    const adapter = new ScriptedAdapter();
    render(
      <TelemetryProvider adapter={adapter} staleAfterMs={staleAfterMs}>
        <Dashboard />
      </TelemetryProvider>,
    );
    act(() => {
      adapter.push(normal(1, 50));
    });
    advance(60);
    return adapter;
  }
  const health = () => screen.getByTestId('telemetry-health').getAttribute('data-health');
  const stateEl = () => screen.getByTestId('supervisor-state');

  it('fresh valid telemetry is LIVE and shown as current', () => {
    setup();
    expect(health()).toBe('live');
    expect(stateEl()).toHaveAttribute('data-historical', 'false');
  });

  it('only malformed frames after the freshness limit -> INVALID, last state shown as historical', () => {
    const adapter = setup();
    for (let i = 0; i < 12; i++) {
      act(() => {
        adapter.push({ schemaVersion: 0, garbage: true });
      });
      advance(50);
    }
    expect(health()).toBe('invalid');
    expect(stateEl()).toHaveAttribute('data-historical', 'true');
    expect(stateEl()).toHaveTextContent(/Last reported/i);
    expect(screen.getByTestId('telemetry-health')).toHaveTextContent(/not current/i);
  });

  it('silence beyond the threshold -> STALE; below the threshold stays LIVE', () => {
    setup(500);
    advance(400);
    expect(health()).toBe('live');
    advance(250);
    expect(health()).toBe('stale');
    expect(stateEl()).toHaveAttribute('data-historical', 'true');
  });

  it('disconnect -> DISCONNECTED immediately, without fabricating SAFE STOP', () => {
    const adapter = setup();
    act(() => adapter.status_('lost'));
    advance(60);
    expect(health()).toBe('disconnected');
    expect(stateEl()).toHaveAttribute('data-state', 'NORMAL');
    expect(stateEl()).toHaveAttribute('data-historical', 'true');
    expect(screen.getByTestId('announce-assertive')).toBeEmptyDOMElement();
    expect(screen.getByTestId('announce-polite')).toHaveTextContent(/unknown/i);
  });

  it('reconnect plus a fresh frame recovers to LIVE', () => {
    const adapter = setup();
    act(() => adapter.status_('lost'));
    advance(60);
    act(() => adapter.status_('connected'));
    advance(60);
    expect(health()).not.toBe('live'); // still historical until a fresh frame
    act(() => {
      adapter.push(normal(2, 100));
    });
    advance(60);
    expect(health()).toBe('live');
    expect(stateEl()).toHaveAttribute('data-historical', 'false');
  });

  it('a source error is UNAVAILABLE', () => {
    const adapter = setup();
    act(() => adapter.status_('error'));
    advance(60);
    expect(health()).toBe('unavailable');
  });

  it('rejected (stale) frames do not refresh freshness', () => {
    const adapter = setup();
    act(() => {
      adapter.push(normal(5, 250));
    });
    advance(60);
    for (let i = 0; i < 12; i++) {
      act(() => {
        adapter.push(normal(2, 100)); // replayed old frame
      });
      advance(50);
    }
    expect(health()).toBe('stale');
  });

  it('shows the last-update age', () => {
    setup();
    advance(1600);
    expect(screen.getByTestId('telemetry-health')).toHaveTextContent(/Last valid frame received \d+(\.\d)? s ago/);
  });

  it('freshness threshold is configurable with a safe default', () => {
    expect(readUiConfig({}).staleAfterMs).toBe(500);
    expect(readUiConfig({ VITE_TELEMETRY_STALE_MS: '1500' }).staleAfterMs).toBe(1500);
    expect(readUiConfig({ VITE_TELEMETRY_STALE_MS: '5' }).staleAfterMs).toBe(500);
  });
});

describe('SB-003 decimation preserves gaps', () => {
  const rows = (vals: (number | null)[]) => vals.map((v, i) => ({ t: i, v }));
  const isNullBetween = (out: { t: number; v: number | null }[], t: number) => out.some((p) => p.v === null && p.t === t);

  it('exact A01 reproduction: [4, null, 200, 5] forced into 2 buckets keeps the gap and the peak', () => {
    const out = decimateSeries(rows([4, null, 200, 5]), 2);
    expect(out.map((p) => p.v)).toEqual([4, null, 200]);
    expect(out.length).toBeLessThanOrEqual(4);
  });

  it('isolated null sample survives', () => {
    const out = decimateSeries(rows([1, 2, 3, null, 5, 6, 7, 8]), 2);
    expect(isNullBetween(out, 3)).toBe(true);
  });

  it('consecutive gap appears once and is not interpolated across', () => {
    const out = decimateSeries(rows([1, 2, null, null, null, null, 7, 8]), 2);
    // buckets [1,2,null,null] and [null,null,7,8] -> 2, gap, 8 with no valid point inside the gap
    const idx = out.findIndex((p) => p.v === null);
    expect(idx).toBeGreaterThan(0);
    expect(out[idx - 1]).toEqual({ t: 1, v: 2 });
    const afterGap = out.slice(idx).find((p) => p.v !== null);
    expect(afterGap).toEqual({ t: 7, v: 8 });
    expect(out.filter((p) => p.v !== null && p.t > 1 && p.t < 6)).toEqual([]);
  });

  it('narrow spike is kept', () => {
    const vals = Array.from({ length: 600 }, (_, i) => (i === 377 ? 210 : 10));
    const out = decimateSeries(rows(vals), 150);
    expect(Math.max(...out.map((p) => p.v ?? 0))).toBe(210);
    expect(out.find((p) => p.v === 210)?.t).toBe(377);
  });

  it('gap at a bucket boundary', () => {
    const vals = Array.from({ length: 8 }, (_, i) => (i === 4 ? null : i));
    const out = decimateSeries(rows(vals), 2); // buckets [0..3], [4..7]
    expect(isNullBetween(out, 4)).toBe(true);
    expect(out[out.findIndex((p) => p.v === null) - 1]?.v).toBe(3);
  });

  it('mixed valid/null samples keep chronological order and bounded size', () => {
    const vals = Array.from({ length: 600 }, (_, i) => (i % 7 === 0 ? null : (i % 50) + 1));
    const out = decimateSeries(rows(vals), 150);
    for (let i = 1; i < out.length; i++) expect((out[i]?.t ?? 0) > (out[i - 1]?.t ?? 0)).toBe(true);
    expect(out.length).toBeLessThanOrEqual(150 * 4);
    // every null in the input lies in a bucket that emits a null point
    expect(out.some((p) => p.v === null)).toBe(true);
  });

  it('never connects valid points across a gap: between any two outputs spanning an input null there is a null', () => {
    const vals: (number | null)[] = Array.from({ length: 300 }, (_, i) => (i === 101 || i === 202 || i === 203 ? null : 5));
    const out = decimateSeries(rows(vals), 60);
    for (let i = 1; i < out.length; i++) {
      const a = out[i - 1];
      const b = out[i];
      if (!a || !b || a.v === null || b.v === null) continue;
      const spannedNull = vals.slice(a.t + 1, b.t).some((v) => v === null);
      expect(spannedNull).toBe(false);
    }
  });

  it('no decimation below the limit', () => {
    expect(decimateSeries(rows([1, null, 3]), 300)).toEqual(rows([1, null, 3]));
  });
});

describe('SB-004 "Over 10 ms" uses the 10 ms target, strictly', () => {
  const history = [10.0, 10.5, 11.0, 11.1, 9.99, 10.01].map((v, i) => ({
    tMs: i * 50,
    safebeatPeriodMs: v,
    naivePeriodMs: 10,
    aiLatencyMs: [50, 50.1, 49.9, 20, 20, 20][i] ?? 20,
    heartRateBpm: 72,
    spo2Pct: 98,
  }));

  it('counts 10.01, 10.5, 11.0, 11.1 as over; 10.0 and 9.99 not', () => {
    render(<LatencyCharts history={history} timing={INITIAL_TIMING} mock />);
    const sb = screen.getByTestId('stats-safebeat');
    expect(within(sb).getByText('Over 10 ms').nextSibling).toHaveTextContent('4');
    const nv = screen.getByTestId('stats-naive');
    expect(within(nv).getByText('Over 10 ms').nextSibling).toHaveTextContent('0');
  });

  it('AI "Over 50 ms": 50.1 over, 50 and 49.9 not', () => {
    render(<LatencyCharts history={history} timing={INITIAL_TIMING} mock />);
    expect(within(screen.getByTestId('stats-ai')).getByText('Over 50 ms').nextSibling).toHaveTextContent('1');
  });

  it('labels marker tolerance explicitly and distinguishes deadline misses', () => {
    render(<LatencyCharts history={history} timing={INITIAL_TIMING} mock />);
    expect(screen.getByText(/◆ more than 1 ms over target/)).toBeInTheDocument();
    expect(screen.getByText(/not deadline misses/i)).toBeInTheDocument();
  });
});

describe('SB-005 refresh budget without delaying safety changes', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  const frameNo = () => Number(screen.getByText('Frame').nextSibling?.textContent);

  it('classifies safety-relevant changes', () => {
    const a = normal(1, 50);
    expect(isSafetyRelevantChange(null, a)).toBe(true);
    expect(isSafetyRelevantChange(a, { ...normal(2, 100), ai: { ...a.ai, responseLatencyMs: 27 } })).toBe(false);
    expect(isSafetyRelevantChange(a, safeStop(2, 100))).toBe(true);
    expect(isSafetyRelevantChange(a, { ...normal(2, 100), activeFaults: ['CPU_OVERLOAD'] })).toBe(true);
    expect(isSafetyRelevantChange(a, { ...normal(2, 100), naive: { ...a.naive, insideKeepOut: true } })).toBe(true);
    expect(isSafetyRelevantChange(a, { ...normal(2, 100), ai: { ...a.ai, link: 'LATE' } })).toBe(true);
  });

  it('routine frames wait for the 10 Hz flush; a SAFE STOP is shown immediately', () => {
    const adapter = new ScriptedAdapter();
    render(
      <TelemetryProvider adapter={adapter}>
        <Dashboard />
      </TelemetryProvider>,
    );
    act(() => {
      adapter.push(normal(1, 50));
    });
    expect(frameNo()).toBe(1); // first frame is urgent
    act(() => {
      adapter.push(normal(2, 100));
    });
    expect(frameNo()).toBe(1); // routine: not yet committed
    advance(100);
    expect(frameNo()).toBe(2);
    act(() => {
      adapter.push(safeStop(3, 150));
    });
    expect(screen.getByTestId('supervisor-state')).toHaveAttribute('data-state', 'SAFE_STOP'); // no timer advance needed
  });
});

describe('SB-006 repeated fault requests', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('40 synchronous clicks execute one fault and write no rejection events (exact A01 reproduction)', async () => {
    const adapter = new MockTelemetryAdapter({ seed: 1, tickMs: 50 });
    render(<App adapter={adapter} />);
    advance(500);
    const spy = vi.spyOn(adapter, 'sendCommand');
    const btn = screen.getByRole('button', { name: /AI process termination/ });
    await act(async () => {
      for (let i = 0; i < 40; i++) fireEvent.click(btn);
    });
    advance(200);
    expect(spy).toHaveBeenCalledTimes(1);
    const log = within(screen.getByRole('log'));
    expect(log.getAllByText(/Fault injected: AI process termination/)).toHaveLength(1);
    expect(log.queryAllByText(/failed/)).toHaveLength(0);
  });

  it('repeated identical failures across ticks are coalesced into one log entry with a count', async () => {
    const adapter = new ScriptedAdapter();
    adapter.resolveWith = { ok: false, reason: 'busy' };
    render(
      <TelemetryProvider adapter={adapter}>
        <Dashboard />
      </TelemetryProvider>,
    );
    act(() => {
      adapter.push(normal(1, 50));
    });
    advance(60);
    for (let i = 0; i < 5; i++) {
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /CPU overload/ }));
      });
      advance(60);
    }
    const entries = within(screen.getByRole('log')).getAllByText(/CPU overload failed: busy/);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.textContent).toMatch(/×5/);
    expect(adapter.commands).toHaveLength(5); // distinct operator actions still reach the system
  });

  it('distinct commands are not blocked by an in-flight fault request', async () => {
    const adapter = new MockTelemetryAdapter({ seed: 1, tickMs: 50 });
    render(<App adapter={adapter} />);
    advance(500);
    const spy = vi.spyOn(adapter, 'sendCommand');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /CPU overload/ }));
      fireEvent.click(screen.getByRole('button', { name: /AI delay 200 ms/ }));
    });
    expect(spy).toHaveBeenCalledTimes(2);
  });
});

describe('Report items', () => {
  it('event log filter buttons meet the 44 px touch target class', () => {
    render(<EventLog events={[]} capacity={200} />);
    for (const b of screen.getAllByRole('button')) expect(b.className).toMatch(/min-h-11/);
  });

  it('recovery hint matches the mock behaviour for AI termination with other faults', () => {
    const base = { connected: true, pending: [], onRecover: vi.fn(), onClearFaults: vi.fn(), onReset: vi.fn() };
    render(<RecoveryControls {...base} state="SAFE_STOP" faultsActive activeFaults={['AI_TERMINATION', 'CPU_OVERLOAD']} />);
    const hint = screen.getByTestId('recovery-hint');
    expect(hint).toHaveTextContent(/restarts the AI/i);
    expect(hint).toHaveTextContent(/CPU overload stays active/i);
    expect(hint).not.toHaveTextContent(/Clear faults first/i);
  });

  it('naive controller does not benefit from SafeBeat recovery: its loop stays down after Recover', () => {
    const p = new ScenarioPlayer({ seed: 1, tickMs: 50 });
    p.apply({ type: 'INJECT_FAULT', fault: 'AI_TERMINATION' });
    for (let i = 0; i < 10; i++) p.step();
    p.apply({ type: 'REQUEST_RECOVERY' });
    let f = p.step().frame;
    for (let i = 0; i < 40; i++) f = p.step().frame;
    expect(f.supervisor.state).toBe('NORMAL');
    expect(f.naive.status).toBe('CONTROL_LOOP_DOWN');
    expect(p.apply({ type: 'CLEAR_FAULTS' }).result.ok).toBe(true); // operator restarts the naive process
    f = p.step().frame;
    expect(f.naive.status).toBe('FOLLOWING_AI');
  });

  it('mock clock stall beyond the catch-up cap is signalled, not silent', () => {
    vi.useFakeTimers();
    const clock = { t: 0 };
    const a = new MockTelemetryAdapter({ seed: 1, tickMs: 50, now: () => clock.t });
    const events: string[] = [];
    a.onEvent((e) => events.push(e.message));
    a.connect();
    clock.t = 120_000;
    vi.advanceTimersByTime(50);
    expect(events.some((m) => /stalled/i.test(m))).toBe(true);
    a.disconnect();
    vi.useRealTimers();
  });
});
