/**
 * D02 regression tests for the Codex A02 acceptance blockers:
 * SB-007 unauthorized session transitions, SB-008 reconnect freshness,
 * SB-009 pending commands blocking telemetry. Deterministic: fake timers
 * (including performance.now) and deferred acknowledgements.
 */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { COMMAND_ACK_TIMEOUT_MS } from '@/domain/constants';
import type { DashboardCommand, TelemetryFrame } from '@/domain/telemetry';
import { dashboardReducer, type DashboardState } from '@/state/dashboardReducer';
import type { CommandOutcome, CommandsApi } from '@/state/contexts';
import { useCommands, useDashboardState } from '@/state/hooks';
import { TelemetryProvider } from '@/state/TelemetryProvider';
import { MockTelemetryAdapter } from '@/transport/MockTelemetryAdapter';
import { Dashboard } from '@/ui/Dashboard';
import { makeFrame } from '../helpers/frames';
import { authorize, batch, close, dItem, fItem, lc, liveState, open, ScriptedAdapter } from '../helpers/lifecycle';

const S = 'test-session-1';
const normal = (seq: number, tMs: number, sessionId = S) => makeFrame({ seq, tMs, sessionId });
const safeStop = (seq: number, tMs: number, sessionId = S) =>
  makeFrame({ seq, tMs, sessionId, supervisor: { state: 'SAFE_STOP', sinceMs: tMs, reason: 'AI heartbeat missing', activeRule: 'R5' } });
const recover = (seq: number, tMs: number, sessionId = S) =>
  makeFrame({ seq, tMs, sessionId, supervisor: { state: 'RECOVER', sinceMs: tMs, reason: 'AI restart', activeRule: null } });

/** Captures the provider API and the committed state. */
const probe: { api: CommandsApi | null; state: DashboardState | null } = { api: null, state: null };
function Probe() {
  const api = useCommands();
  const state = useDashboardState();
  useLayoutEffect(() => {
    probe.api = api;
    probe.state = state;
  });
  return null;
}

function mount(adapter: ScriptedAdapter | MockTelemetryAdapter, props: { staleAfterMs?: number; commandTimeoutMs?: number } = {}) {
  return render(
    <TelemetryProvider adapter={adapter} {...props}>
      <Dashboard />
      <Probe />
    </TelemetryProvider>,
  );
}
const shown = () => screen.getByTestId('supervisor-state').getAttribute('data-state');
const historical = () => screen.getByTestId('supervisor-state').getAttribute('data-historical');
const health = () => screen.getByTestId('telemetry-health').getAttribute('data-health');
const frameNo = () => Number(screen.getByText('Frame').nextSibling?.textContent);
const st = () => {
  if (!probe.state) throw new Error('no state');
  return probe.state;
};
const advance = (ms: number) =>
  act(() => {
    vi.advanceTimersByTime(ms);
  });
async function send(cmd: DashboardCommand): Promise<{ p: Promise<CommandOutcome>; done: () => CommandOutcome | null }> {
  let result: CommandOutcome | null = null;
  let p: Promise<CommandOutcome> = Promise.resolve({ outcome: 'blocked', reason: 'none', requestId: null });
  await act(async () => {
    if (!probe.api) throw new Error('no api');
    p = probe.api.send(cmd);
    void p.then((r) => {
      result = r;
    });
  });
  return { p, done: () => result };
}
const logText = () => screen.getByRole('log').textContent ?? '';
const push = (a: ScriptedAdapter, f: TelemetryFrame) =>
  act(() => {
    a.push(f);
  });

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

// ------------------------------------------------------------------ SB-007
describe('SB-007 session authorization', () => {
  it('SAFE STOP followed by an unexpected-session NORMAL: rejected; state, history and freshness unchanged; no later authorization', () => {
    let s = batch(liveState(S), fItem(safeStop(9, 450), 1, 100));
    const before = s;
    s = batch(s, fItem(normal(1, 10, 'never-seen'), 1, 200));
    expect(s.latest).toBe(before.latest);
    expect(s.history).toBe(before.history);
    expect(s.lastValidAtMs).toBe(100);
    expect(s.rejectedFrames['unauthorized-session']).toBe(1);
    s = batch(s, fItem(normal(2, 20, 'never-seen'), 1, 300)); // still not authorized
    expect(s.latest?.supervisor.state).toBe('SAFE_STOP');
    expect(s.lifecycle.sessionId).toBe(S);
  });

  it('in the UI: unexpected-session NORMAL never replaces SAFE STOP', () => {
    const a = new ScriptedAdapter();
    mount(a);
    push(a, safeStop(9, 450));
    push(a, normal(1, 10, 'never-seen'));
    advance(150);
    expect(shown()).toBe('SAFE_STOP');
    expect(screen.getByTestId('header-rejected')).toHaveTextContent('1');
  });

  it('more than 32 authorized transitions, then a replay of the first session, is rejected', () => {
    let s = batch(liveState('first'), fItem(safeStop(5, 50, 'first')));
    for (let i = 0; i < 40; i++) s = batch(authorize(s, 1, `restart-${i}`, 'restart'), fItem(normal(1, 10, `restart-${i}`)));
    const before = s;
    s = batch(s, fItem(normal(99, 9999, 'first')));
    expect(s.latest).toBe(before.latest);
    expect(s.latest?.sessionId).toBe('restart-39');
    expect(s.rejectedFrames['unauthorized-session']).toBe(1);
  });

  it('1,000 session transitions keep session metadata bounded (constant size)', () => {
    let s = liveState('s-0');
    const sizes: number[] = [];
    for (let i = 1; i <= 1000; i++) {
      s = batch(authorize(s, 1, `s-${i}`, 'restart'), fItem(normal(i, i, `s-${i}`)));
      if (i % 100 === 0) sizes.push(JSON.stringify(s.lifecycle).length);
    }
    expect(Math.max(...sizes) - Math.min(...sizes)).toBeLessThanOrEqual(4); // only digit growth of the id
    expect(JSON.stringify(s).length).toBeLessThan(200_000);
    expect(s.events.length).toBeLessThanOrEqual(200);
    expect(s.history.length).toBeLessThanOrEqual(600);
  });

  it('a legitimate, explicitly authorized restart is accepted with restarted seq and time', () => {
    const a = new ScriptedAdapter();
    mount(a);
    push(a, safeStop(9, 450));
    act(() => a.authorize('producer-restart-2', 'restart'));
    push(a, normal(1, 10, 'producer-restart-2'));
    expect(shown()).toBe('NORMAL');
    expect(health()).toBe('live');
    expect(logText()).toContain('producer-restart-2 authorized (restart)');
  });

  it('delayed frames after a reset are rejected (mock adapter)', async () => {
    const a = new MockTelemetryAdapter({ seed: 1, tickMs: 50 });
    const frames: TelemetryFrame[] = [];
    a.onFrame((f) => frames.push(f));
    mount(a);
    advance(600);
    const old = frames[frames.length - 1];
    await send({ type: 'RESET_SCENARIO' });
    advance(200);
    const rejectedBefore = st().rejectedFrames['unauthorized-session'];
    // Re-deliver a pre-reset frame as if late.
    act(() => {
      (a as unknown as { ingestFrame(f: unknown): boolean }).ingestFrame(old);
    });
    advance(150);
    expect(st().latest?.sessionId).not.toBe(old?.sessionId);
    expect(st().rejectedFrames['unauthorized-session']).toBe(rejectedBefore + 1);
  });

  it('delayed frames after a reconnect (earlier connection id) are rejected', () => {
    let s = batch(liveState(S), fItem(normal(1, 50), 1, 100));
    s = authorize(open(close(s, 1), 2), 2, S);
    const before = s;
    s = batch(s, fItem(normal(2, 100), 1, 300)); // arrived on connection 1
    expect(s.latest).toBe(before.latest);
    expect(s.lastValidAtMs).toBe(100);
    expect(s.rejectedFrames['obsolete-connection']).toBe(1);
  });

  it('delayed lifecycle callbacks from an obsolete connection are ignored', () => {
    let s = authorize(open(close(liveState(S), 1), 2), 2, S);
    const before = s;
    s = batch(s, lc({ type: 'disconnected', connectionId: 1, status: 'lost' }), lc({ type: 'session', connectionId: 1, sessionId: 'evil', reason: 'restart' }), lc({ type: 'connected', connectionId: 1 }));
    // D03: ignored events only increment the diagnostic counter (DR14.14).
    expect({ ...s, ignoredLifecycleEvents: 0 }).toEqual({ ...before, ignoredLifecycleEvents: 0 });
    expect(s.ignoredLifecycleEvents).toBe(before.ignoredLifecycleEvents + 3);
    expect(s.lifecycle).toMatchObject({ connectionId: 2, phase: 'open', sessionId: S });
  });

  it('duplicate lifecycle notifications are idempotent and do not reset ordering', () => {
    let s = batch(liveState(S), fItem(safeStop(9, 450)));
    const events = s.events.length;
    s = batch(s, lc({ type: 'connected', connectionId: 1 }), lc({ type: 'session', connectionId: 1, sessionId: S, reason: 'initial' }));
    expect(s.events.length).toBe(events);
    s = batch(s, fItem(normal(1, 50)));
    expect(s.latest?.supervisor.state).toBe('SAFE_STOP');
    expect(s.rejectedFrames['out-of-order']).toBe(1);
    s = close(close(s, 1), 1);
    expect(s.events.filter((e) => e.message === 'Telemetry connection lost')).toHaveLength(1);
  });

  it('unauthorized frames before session initialization are rejected and do not establish data', () => {
    let s = open(liveState(S), 2);
    s = { ...s, latest: null, history: [] };
    s = batch(s, fItem(normal(1, 50), 2, 100));
    expect(s.latest).toBeNull();
    expect(s.health).toBe('no-data');
    expect(s.rejectedFrames['unauthorized-session']).toBe(1);
  });

  it('a session transition while a command is pending settles it as unknown; a later ack is ignored', async () => {
    const a = new ScriptedAdapter();
    a.autoAck = null;
    mount(a);
    push(a, normal(1, 50));
    const cmd = await send({ type: 'INJECT_FAULT', fault: 'CPU_OVERLOAD' });
    act(() => a.authorize('new-session', 'restart'));
    await act(async () => undefined);
    expect(cmd.done()).toMatchObject({ outcome: 'unknown', reason: 'telemetry session changed before acknowledgement' });
    expect(logText()).toContain('CPU overload: outcome unknown (telemetry session changed before acknowledgement)');
    await act(async () => a.acks[0]?.resolve({ ok: true }));
    expect(logText()).toContain('Late acknowledgement for CPU overload ignored (already recorded as unknown)');
    expect(st().pending).toEqual([]);
  });

  it('frames whose source does not match the adapter are rejected', () => {
    const s = batch(liveState(S, 'qnx'), fItem(normal(1, 50)));
    expect(s.latest).toBeNull();
    expect(s.rejectedFrames['source-mismatch']).toBe(1);
  });
});

// ------------------------------------------------------------------ SB-008
describe('SB-008 reconnect freshness', () => {
  it('disconnect right after NORMAL, reconnect before 500 ms: historical, never LIVE without a new frame', () => {
    const a = new ScriptedAdapter();
    mount(a, { staleAfterMs: 500 });
    push(a, normal(1, 50));
    expect(health()).toBe('live');
    act(() => a.lost());
    expect(health()).toBe('disconnected');
    advance(50);
    act(() => a.reconnect());
    for (let i = 0; i < 4; i++) {
      advance(100); // health timer runs before any post-reconnect frame
      expect(health()).not.toBe('live');
      expect(historical()).toBe('true');
    }
  });

  it('health check before any valid post-reconnect frame (exact A02 reducer replay)', () => {
    let s = batch(liveState(S), fItem(safeStop(9, 450), 1, 100));
    s = authorize(open(close(s, 1), 2), 2, S);
    s = dashboardReducer(s, { type: 'HEALTH_CHECK', nowMs: 150, staleAfterMs: 500 });
    expect(s.health).toBe('stale');
    expect(s.latest?.supervisor.state).toBe('SAFE_STOP');
  });

  it('reconnect after SAFE STOP: shown as last reported, no assertive announcement, no fabricated state', () => {
    const a = new ScriptedAdapter();
    mount(a);
    push(a, safeStop(1, 50));
    act(() => a.lost());
    act(() => a.reconnect());
    advance(200);
    expect(shown()).toBe('SAFE_STOP');
    expect(historical()).toBe('true');
    expect(screen.getByTestId('announce-assertive')).toBeEmptyDOMElement();
  });

  it('reconnect with invalid frames only -> INVALID', () => {
    const a = new ScriptedAdapter();
    mount(a);
    push(a, normal(1, 50));
    act(() => a.lost());
    act(() => a.reconnect());
    for (let i = 0; i < 6; i++) {
      push(a, { garbage: true } as unknown as TelemetryFrame);
      advance(100);
    }
    expect(health()).toBe('invalid');
  });

  it('reconnect with duplicate or out-of-order frames only -> never LIVE', () => {
    const a = new ScriptedAdapter();
    mount(a);
    push(a, normal(5, 250));
    act(() => a.lost());
    act(() => a.reconnect());
    for (let i = 0; i < 6; i++) {
      push(a, normal(5, 250));
      push(a, normal(2, 100));
      advance(100);
      expect(health()).not.toBe('live');
    }
  });

  it('reconnect with a valid current-session frame -> LIVE', () => {
    const a = new ScriptedAdapter();
    mount(a);
    push(a, normal(1, 50));
    act(() => a.lost());
    act(() => a.reconnect());
    push(a, normal(2, 100));
    expect(health()).toBe('live');
    expect(historical()).toBe('false');
  });

  it('reconnect with an authorized new producer session -> LIVE on its frames, history restarted', () => {
    const a = new ScriptedAdapter();
    mount(a);
    push(a, normal(1, 50));
    act(() => a.lost());
    act(() => a.reconnect('producer-2', 'restart'));
    push(a, normal(1, 10, 'producer-2'));
    expect(health()).toBe('live');
    expect(st().history.map((h) => h.tMs)).toEqual([10]);
  });

  it('delayed callbacks from the previous connection do not refresh freshness', () => {
    let s = batch(liveState(S), fItem(normal(1, 50), 1, 100));
    s = authorize(open(close(s, 1), 2), 2, S);
    s = batch(s, fItem(normal(2, 100), 1, 400), dItem('x', 1, 1, 400));
    s = dashboardReducer(s, { type: 'HEALTH_CHECK', nowMs: 450, staleAfterMs: 500 });
    expect(s.health).toBe('stale');
    expect(s.lastValidAtMs).toBe(100);
    expect(s.invalidSinceValid).toBe(0);
  });

  it('rapid disconnect/reconnect cycles never show LIVE without a new frame; connection ids increase', () => {
    const a = new ScriptedAdapter();
    mount(a);
    push(a, normal(1, 50));
    for (let i = 0; i < 25; i++) {
      act(() => a.lost());
      act(() => a.reconnect());
      advance(20);
      expect(health()).not.toBe('live');
    }
    expect(st().lifecycle.connectionId).toBe(26);
  });

  it('disconnect and reconnect while a routine batch is queued: the queued frame stays historical', () => {
    const a = new ScriptedAdapter();
    mount(a);
    push(a, normal(1, 50)); // urgent (first frame)
    push(a, normal(2, 100)); // routine: queued, not yet flushed
    act(() => {
      a.lost();
      a.push(normal(3, 150)); // delivered while down: obsolete connection
      a.reconnect();
    });
    advance(300);
    expect(st().latest?.seq).toBe(2);
    expect(health()).not.toBe('live');
    expect(st().rejectedFrames['obsolete-connection']).toBe(1);
  });

  it('receipt timestamps are monotonic even if the clock goes backwards', () => {
    const a = new ScriptedAdapter();
    let t = 1000;
    render(
      <TelemetryProvider adapter={a} now={() => t}>
        <Probe />
      </TelemetryProvider>,
    );
    push(a, normal(1, 50));
    const first = st().lastValidAtMs ?? 0;
    t = 10;
    push(a, safeStop(2, 100));
    expect(st().lastValidAtMs).toBeGreaterThanOrEqual(first);
  });
});

// ------------------------------------------------------------------ SB-009
describe('SB-009 commands never block telemetry', () => {
  function pendingReset() {
    const a = new ScriptedAdapter();
    a.autoAck = null;
    mount(a);
    push(a, normal(1, 50));
    return a;
  }

  it('reset never resolves; an urgent SAFE STOP is still visible immediately', async () => {
    const a = pendingReset();
    await send({ type: 'RESET_SCENARIO' });
    push(a, safeStop(2, 100)); // no timer advance
    expect(shown()).toBe('SAFE_STOP');
    expect(health()).toBe('live');
  });

  it('routine frames keep publishing during a pending reset', async () => {
    const a = pendingReset();
    await send({ type: 'RESET_SCENARIO' });
    for (let i = 2; i <= 6; i++) {
      push(a, normal(i, i * 50));
      advance(100);
      expect(frameNo()).toBe(i);
    }
  });

  it('Recover while reset is pending is blocked and not sent', async () => {
    const a = pendingReset();
    push(a, safeStop(2, 100));
    await send({ type: 'RESET_SCENARIO' });
    const r = await send({ type: 'REQUEST_RECOVERY' });
    expect(r.done()).toMatchObject({ outcome: 'blocked' });
    expect(a.commands.map((c) => c.type)).toEqual(['RESET_SCENARIO']);
  });

  it('Reset while recovery is pending is blocked', async () => {
    const a = pendingReset();
    push(a, safeStop(2, 100));
    await send({ type: 'REQUEST_RECOVERY' });
    const r = await send({ type: 'RESET_SCENARIO' });
    expect(r.done()).toMatchObject({ outcome: 'blocked', reason: 'another command is in progress' });
    expect(a.commands.map((c) => c.type)).toEqual(['REQUEST_RECOVERY']);
  });

  it('repeated reset clicks send one command (synchronous guard, before React re-renders)', async () => {
    const a = pendingReset();
    await act(async () => {
      for (let i = 0; i < 40; i++) void probe.api?.send({ type: 'RESET_SCENARIO' });
    });
    expect(a.commands).toHaveLength(1);
  });

  it('fault injection during a pending reset is blocked', async () => {
    const a = pendingReset();
    await send({ type: 'RESET_SCENARIO' });
    const r = await send({ type: 'INJECT_FAULT', fault: 'AI_DELAY' });
    expect(r.done()).toMatchObject({ outcome: 'blocked', reason: 'a reset, recovery or clear is in progress' });
    expect(a.commands).toHaveLength(1);
  });

  it('a command rejected by the adapter is recorded as rejected', async () => {
    const a = pendingReset();
    const r = await send({ type: 'INJECT_FAULT', fault: 'CPU_OVERLOAD' });
    await act(async () => a.acks[0]?.resolve({ ok: false, reason: 'busy' }));
    expect(r.done()).toMatchObject({ outcome: 'rejected', reason: 'busy' });
    expect(logText()).toContain('CPU overload failed: busy');
  });

  it('acknowledgement timeout: timed-out, outcome unknown, guard released, not retried', async () => {
    const a = pendingReset();
    const r = await send({ type: 'RESET_SCENARIO' });
    advance(COMMAND_ACK_TIMEOUT_MS - 1);
    expect(r.done()).toBeNull();
    advance(1);
    await act(async () => undefined);
    expect(r.done()).toMatchObject({ outcome: 'timed-out' });
    expect(logText()).toContain('Reset: no acknowledgement within 5.0 s. Outcome unknown; not retried.');
    expect(st().pending).toEqual([]);
    advance(20_000);
    expect(a.commands).toHaveLength(1);
  });

  it('a late successful acknowledgement after the timeout is ignored', async () => {
    const a = pendingReset();
    const r = await send({ type: 'CLEAR_FAULTS' });
    advance(COMMAND_ACK_TIMEOUT_MS);
    await act(async () => a.acks[0]?.resolve({ ok: true }));
    expect(r.done()).toMatchObject({ outcome: 'timed-out' });
    expect(logText()).toContain('Late acknowledgement for Clear faults ignored (already recorded as timed-out)');
  });

  it('a late acknowledgement from a previous connection generation is ignored', async () => {
    const a = pendingReset();
    const r = await send({ type: 'INJECT_FAULT', fault: 'CPU_OVERLOAD' });
    act(() => a.lost());
    await act(async () => undefined);
    expect(r.done()).toMatchObject({ outcome: 'unknown', reason: 'connection closed before acknowledgement' });
    act(() => a.reconnect());
    push(a, normal(2, 100));
    await act(async () => a.acks[0]?.resolve({ ok: false, reason: 'stale' }));
    expect(logText()).not.toContain('CPU overload failed: stale');
    expect(logText()).toContain('Late acknowledgement for CPU overload ignored');
  });

  it('reset acknowledgement after new-session telemetry: new data is kept, not cleared', async () => {
    const a = pendingReset();
    push(a, safeStop(2, 100));
    const r = await send({ type: 'RESET_SCENARIO' });
    act(() => a.authorize('after-reset', 'reset'));
    push(a, normal(1, 10, 'after-reset'));
    push(a, recover(2, 60, 'after-reset'));
    await act(async () => a.acks[0]?.resolve({ ok: true }));
    expect(r.done()).toMatchObject({ outcome: 'accepted' });
    expect(shown()).toBe('RECOVER');
    expect(health()).toBe('live');
    expect(st().latest?.sessionId).toBe('after-reset');
  });

  it('reset acknowledgement before new-session telemetry does not clear the display', async () => {
    const a = pendingReset();
    push(a, safeStop(2, 100));
    const r = await send({ type: 'RESET_SCENARIO' });
    await act(async () => a.acks[0]?.resolve({ ok: true }));
    expect(r.done()).toMatchObject({ outcome: 'accepted' });
    expect(shown()).toBe('SAFE_STOP'); // still the authorized session's latest data
    act(() => a.authorize('after-reset', 'reset'));
    expect(historical()).toBe('true'); // old session is now historical
    push(a, normal(1, 10, 'after-reset'));
    expect(shown()).toBe('NORMAL');
  });

  it('disconnect during a pending command settles it as unknown and releases the guard', async () => {
    const a = pendingReset();
    const r = await send({ type: 'RESET_SCENARIO' });
    act(() => a.lost());
    await act(async () => undefined);
    expect(r.done()).toMatchObject({ outcome: 'unknown' });
    expect(st().pending).toEqual([]);
  });

  it('explicit unmount and adapter replacement while commands are pending', async () => {
    const a = new ScriptedAdapter();
    a.autoAck = null;
    const { rerender, unmount } = render(
      <TelemetryProvider adapter={a}>
        <Probe />
      </TelemetryProvider>,
    );
    push(a, normal(1, 50));
    const r1 = await send({ type: 'INJECT_FAULT', fault: 'AI_DELAY' });
    const b = new ScriptedAdapter({ sessionId: 'b-session' });
    b.autoAck = null;
    rerender(
      <TelemetryProvider adapter={b}>
        <Probe />
      </TelemetryProvider>,
    );
    await act(async () => undefined);
    expect(r1.done()).toMatchObject({ outcome: 'unknown', reason: 'dashboard disconnected from the adapter' });
    act(() => {
      a.push(safeStop(2, 100)); // late frame from the replaced adapter
    });
    await act(async () => a.acks[0]?.resolve({ ok: true }));
    expect(st().latest?.supervisor.state).not.toBe('SAFE_STOP');
    expect(st().pending).toEqual([]);
    act(() => {
      b.push(normal(1, 10, 'b-session'));
    });
    expect(st().health).toBe('live');
    const r2 = await send({ type: 'INJECT_FAULT', fault: 'AI_DELAY' });
    unmount();
    await act(async () => undefined);
    expect(r2.done()).toMatchObject({ outcome: 'unknown' });
    await act(async () => b.acks[0]?.resolve({ ok: true })); // no error after unmount
  });

  it('recovery is blocked while telemetry is stale or unavailable (historical SAFE STOP)', async () => {
    const a = new ScriptedAdapter();
    mount(a, { staleAfterMs: 500 });
    push(a, safeStop(1, 50));
    advance(700);
    expect(health()).toBe('stale');
    expect(screen.getByRole('button', { name: 'Recover' })).toBeDisabled();
    const r = await send({ type: 'REQUEST_RECOVERY' });
    expect(r.done()).toMatchObject({ outcome: 'blocked' });
    act(() => a.error());
    const r2 = await send({ type: 'REQUEST_RECOVERY' });
    expect(r2.done()).toMatchObject({ outcome: 'blocked', reason: 'telemetry source unavailable' });
    expect(a.commands).toHaveLength(0);
  });

  it('Recover works on a live, current SAFE STOP (mock end to end)', async () => {
    const a = new MockTelemetryAdapter({ seed: 1, tickMs: 50 });
    mount(a);
    advance(500);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /AI process termination/ }));
    });
    advance(300);
    expect(shown()).toBe('SAFE_STOP');
    const r = await send({ type: 'REQUEST_RECOVERY' });
    expect(r.done()).toMatchObject({ outcome: 'accepted' });
    advance(200);
    expect(shown()).toBe('RECOVER');
  });
});
