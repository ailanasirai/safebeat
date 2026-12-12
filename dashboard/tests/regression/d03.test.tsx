/**
 * D03 regression tests for the Codex A03 blockers:
 * SB-010 a closed connection could reopen; SB-011 an obsolete lifecycle
 * callback settled a pending command of the current connection.
 * Deterministic: fake timers and deferred acknowledgements.
 */
import { act, render } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { COMMAND_ACK_TIMEOUT_MS } from '@/domain/constants';
import { applyLifecycle, initLifecycle, type LifecycleEvent } from '@/domain/ordering';
import type { DashboardCommand } from '@/domain/telemetry';
import type { CommandOutcome, CommandsApi } from '@/state/contexts';
import { dashboardReducer, type DashboardState } from '@/state/dashboardReducer';
import { useCommands, useDashboardState } from '@/state/hooks';
import { TelemetryProvider } from '@/state/TelemetryProvider';
import { makeFrame } from '../helpers/frames';
import { authorize, batch, close, fItem, lc, liveState, ScriptedAdapter } from '../helpers/lifecycle';

const frame = (sessionId: string, seq: number, tMs: number, state: 'NORMAL' | 'SAFE_STOP' = 'NORMAL') =>
  makeFrame({ sessionId, seq, tMs, supervisor: { state, sinceMs: tMs, reason: null, activeRule: null } });
const inert = (s: DashboardState, before: DashboardState) => {
  expect({ ...s, ignoredLifecycleEvents: 0 }).toEqual({ ...before, ignoredLifecycleEvents: 0 });
  expect(s.ignoredLifecycleEvents).toBeGreaterThan(before.ignoredLifecycleEvents);
};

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
const st = () => probe.state as DashboardState;
function mount(a: ScriptedAdapter) {
  return render(
    <TelemetryProvider adapter={a}>
      <Probe />
    </TelemetryProvider>,
  );
}
async function send(cmd: DashboardCommand) {
  let result: CommandOutcome | null = null;
  await act(async () => {
    void probe.api?.send(cmd).then((r) => {
      result = r;
    });
  });
  return () => result as CommandOutcome | null;
}
/** Connection 2 open, session authorized, one frame accepted; command acks deferred. */
function onSecondConnection() {
  const a = new ScriptedAdapter();
  a.autoAck = null;
  const ui = mount(a);
  act(() => a.lost());
  act(() => a.reconnect());
  act(() => {
    a.push(frame(a.sessionId, 1, 50));
  });
  expect(st().lifecycle).toMatchObject({ connectionId: 2, phase: 'open' });
  expect(st().health).toBe('live');
  return { a, ui };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

// ------------------------------------------------------------------ SB-010
describe('SB-010 a closed connection is terminal', () => {
  it('1. connect, authorize, accept, disconnect, delayed connected(1): stays closed, not LIVE (A03-01)', () => {
    let s = batch(liveState('A'), fItem(frame('A', 1, 50)));
    s = close(s, 1);
    const before = s;
    s = batch(s, lc({ type: 'connected', connectionId: 1 }));
    inert(s, before);
    expect(s.lifecycle.phase).toBe('closed');
    expect(s.health).toBe('disconnected');
  });

  it('2. ... plus delayed session(1) and telemetry from connection 1: all rejected, never LIVE (exact A03 sequence)', () => {
    let s = close(liveState('A'), 1);
    s = batch(s, lc({ type: 'connected', connectionId: 1 }));
    s = authorize(s, 1, 'A');
    s = batch(s, fItem(frame('A', 9, 900), 1, 900));
    expect(s.health).not.toBe('live');
    expect(s.latest).toBeNull();
    expect(s.lifecycle.phase).toBe('closed');
    expect(s.rejectedFrames['obsolete-connection']).toBe(1);
  });

  it('3. disconnect while CONNECTING, then delayed connected: ignored', () => {
    let s = batch(liveState('A'), lc({ type: 'connecting', connectionId: 2 }));
    expect(s.lifecycle.phase).toBe('connecting');
    s = close(s, 2, 'lost');
    expect(s.lifecycle.phase).toBe('closed');
    const before = s;
    s = batch(s, lc({ type: 'connected', connectionId: 2 }), lc({ type: 'session', connectionId: 2, sessionId: 'A', reason: 'initial' }));
    inert(s, before);
    expect(s.ignoredLifecycleEvents).toBe(before.ignoredLifecycleEvents + 2);
  });

  it('4. duplicate connected and disconnected notifications are ignored', () => {
    let s = liveState('A');
    const before = s;
    s = batch(s, lc({ type: 'connected', connectionId: 1 }));
    inert(s, before);
    s = close(s, 1);
    const closed = s;
    s = close(s, 1);
    inert(s, closed);
    expect(s.events.filter((e) => e.message === 'Telemetry connection lost')).toHaveLength(1);
  });

  it('5. connected callback from an older connection is ignored', () => {
    let s = authorize(batch(close(liveState('A'), 1), lc({ type: 'connecting', connectionId: 2 }), lc({ type: 'connected', connectionId: 2 })), 2, 'A');
    const before = s;
    s = batch(s, lc({ type: 'connected', connectionId: 1 }), lc({ type: 'connecting', connectionId: 1 }));
    inert(s, before);
    expect(s.lifecycle).toMatchObject({ connectionId: 2, phase: 'open', sessionId: 'A' });
  });

  it('6. unexpected connected for an unestablished connection id is ignored', () => {
    let s = liveState('A');
    const before = s;
    s = batch(s, lc({ type: 'connected', connectionId: 5 }));
    inert(s, before);
    expect(applyLifecycle(initLifecycle(), { type: 'connected', connectionId: 1 })).toMatchObject({ accepted: false, reason: 'stale-connection' });
  });

  it('7. legitimate reconnection with a higher id works and keeps the producer session', () => {
    let s = batch(liveState('A'), fItem(frame('A', 1, 50)));
    s = close(s, 1);
    s = batch(s, lc({ type: 'connecting', connectionId: 2 }), lc({ type: 'connected', connectionId: 2 }));
    s = authorize(s, 2, 'A');
    s = batch(s, fItem(frame('A', 2, 100), 2, 10));
    expect(s.health).toBe('live');
    expect(s.history.map((h) => h.tMs)).toEqual([50, 100]); // same session continued
  });

  it('8. error during establishment: UNAVAILABLE; that id can never open', () => {
    let s = batch(liveState('A'), fItem(frame('A', 1, 50)));
    s = close(s, 1);
    s = batch(s, lc({ type: 'connecting', connectionId: 2 }));
    s = close(s, 2, 'error');
    expect(s.health).toBe('unavailable');
    const before = s;
    s = batch(s, lc({ type: 'connected', connectionId: 2 }));
    inert(s, before);
  });

  it('9. adapter replacement: the old adapter cannot reopen or feed the new binding', () => {
    const a = new ScriptedAdapter();
    const { rerender } = mount(a);
    act(() => {
      a.push(frame(a.sessionId, 1, 50, 'SAFE_STOP'));
    });
    const b = new ScriptedAdapter({ sessionId: 'b-session' });
    rerender(
      <TelemetryProvider adapter={b}>
        <Probe />
      </TelemetryProvider>,
    );
    act(() => {
      b.push(frame('b-session', 1, 10));
    });
    const before = st();
    act(() => {
      a.scopeOf(1).markConnected();
      a.scopeOf(1).authorize(a.sessionId, 'initial');
      a.scopeOf(1).ingestFrame(frame(a.sessionId, 2, 100, 'SAFE_STOP'));
    });
    expect(st()).toBe(before);
    expect(st().latest?.sessionId).toBe('b-session');
    expect(st().health).toBe('live');
  });

  it('10. rapid repeated transitions with delayed replays never reopen a closed id; metadata stays bounded', () => {
    let s = liveState('A');
    for (let id = 2; id <= 60; id++) {
      s = close(s, id - 1);
      s = batch(s, lc({ type: 'connecting', connectionId: id }), lc({ type: 'connected', connectionId: id }));
      s = authorize(s, id, 'A');
      // Replay every lifecycle callback of an older connection.
      for (const old of [id - 1, Math.max(1, id - 5)]) {
        const replays: LifecycleEvent[] = [
          { type: 'connecting', connectionId: old },
          { type: 'connected', connectionId: old },
          { type: 'session', connectionId: old, sessionId: 'evil', reason: 'restart' },
          { type: 'disconnected', connectionId: old, status: 'lost' },
        ];
        const before = s;
        s = batch(s, ...replays.map(lc));
        inert(s, before);
      }
      expect(s.lifecycle).toMatchObject({ connectionId: id, phase: 'open', sessionId: 'A' });
      expect(Object.keys(s.lifecycle)).toHaveLength(6);
    }
  });

  it('adapter scopes attribute late callbacks to their own connection (DR14.17)', () => {
    const a = new ScriptedAdapter();
    mount(a);
    act(() => {
      a.push(frame(a.sessionId, 1, 50));
    });
    const old = a.scopeOf(1);
    act(() => a.lost());
    act(() => a.reconnect());
    act(() => {
      old.ingestFrame(frame(a.sessionId, 2, 100, 'SAFE_STOP')); // late, async delivery from connection 1
    });
    expect(st().latest?.seq).toBe(1);
    expect(st().rejectedFrames['obsolete-connection']).toBe(1);
    expect(st().health).not.toBe('live');
  });
});

// ------------------------------------------------------------------ SB-011
describe('SB-011 ignored lifecycle events never settle commands', () => {
  it('1. pending on connection 2, obsolete session(1), success ack on 2: accepted (A03-02)', async () => {
    const { a } = onSecondConnection();
    const r = await send({ type: 'INJECT_FAULT', fault: 'CPU_OVERLOAD' });
    expect(a.acks).toHaveLength(1);
    await act(async () => {
      a.rawLifecycle({ type: 'session', connectionId: 1, sessionId: 'obsolete', reason: 'restart' });
    });
    expect(r()).toBeNull();
    expect(st().pending).toEqual(['INJECT_FAULT:CPU_OVERLOAD']);
    await act(async () => a.acks[0]?.resolve({ ok: true }));
    expect(r()).toMatchObject({ outcome: 'accepted' });
    expect(st().pending).toEqual([]);
  });

  it('2. duplicate session authorization does not settle a pending command', async () => {
    const { a } = onSecondConnection();
    const r = await send({ type: 'CLEAR_FAULTS' });
    await act(async () => a.rawLifecycle({ type: 'session', connectionId: 2, sessionId: a.sessionId, reason: 'initial' }));
    expect(r()).toBeNull();
    await act(async () => a.acks[0]?.resolve({ ok: true }));
    expect(r()).toMatchObject({ outcome: 'accepted' });
  });

  it('3. an ignored connected callback does not settle a pending command', async () => {
    const { a } = onSecondConnection();
    const r = await send({ type: 'INJECT_FAULT', fault: 'AI_DELAY' });
    await act(async () => {
      a.rawLifecycle({ type: 'connected', connectionId: 2 }); // duplicate
      a.rawLifecycle({ type: 'connected', connectionId: 1 }); // closed id
    });
    expect(r()).toBeNull();
    expect(st().pending).toEqual(['INJECT_FAULT:AI_DELAY']);
    await act(async () => a.acks[0]?.resolve({ ok: true }));
    expect(r()).toMatchObject({ outcome: 'accepted' });
  });

  it('4. an ignored disconnect callback does not settle a pending command', async () => {
    const { a } = onSecondConnection();
    const r = await send({ type: 'INJECT_FAULT', fault: 'AI_DELAY' });
    await act(async () => a.scopeOf(1).end('lost'));
    expect(r()).toBeNull();
    expect(st().lifecycle.phase).toBe('open');
    await act(async () => a.acks[0]?.resolve({ ok: false, reason: 'busy' }));
    expect(r()).toMatchObject({ outcome: 'rejected', reason: 'busy' });
  });

  it('5. a legitimate connection replacement settles it as unknown', async () => {
    const { a } = onSecondConnection();
    const r = await send({ type: 'INJECT_FAULT', fault: 'AI_DELAY' });
    await act(async () => {
      a.startConnecting();
    });
    expect(r()).toMatchObject({ outcome: 'unknown', reason: 'connection replaced before acknowledgement' });
    await act(async () => a.acks[0]?.resolve({ ok: true }));
    expect(r()).toMatchObject({ outcome: 'unknown' });
  });

  it('6. a legitimate session replacement settles it as unknown', async () => {
    const { a } = onSecondConnection();
    const r = await send({ type: 'INJECT_FAULT', fault: 'AI_DELAY' });
    await act(async () => a.authorize('replacement', 'restart'));
    expect(r()).toMatchObject({ outcome: 'unknown', reason: 'telemetry session changed before acknowledgement' });
  });

  it('7. reset with authorized new-session telemetry before its acknowledgement: accepted', async () => {
    const { a } = onSecondConnection();
    const r = await send({ type: 'RESET_SCENARIO' });
    await act(async () => {
      a.authorize('after-reset', 'reset');
      a.push(frame('after-reset', 1, 10, 'SAFE_STOP'));
    });
    expect(st().latest?.supervisor.state).toBe('SAFE_STOP');
    expect(r()).toBeNull();
    await act(async () => a.acks[0]?.resolve({ ok: true }));
    expect(r()).toMatchObject({ outcome: 'accepted' });
    expect(st().latest?.sessionId).toBe('after-reset');
  });

  it('8. acknowledgement after the timeout: timed-out, late ack ignored', async () => {
    const { a } = onSecondConnection();
    const r = await send({ type: 'INJECT_FAULT', fault: 'AI_DELAY' });
    await act(async () => {
      vi.advanceTimersByTime(COMMAND_ACK_TIMEOUT_MS);
    });
    expect(r()).toMatchObject({ outcome: 'timed-out' });
    await act(async () => a.acks[0]?.resolve({ ok: true }));
    expect(r()).toMatchObject({ outcome: 'timed-out' });
    expect(st().events.some((e) => e.message.startsWith('Late acknowledgement for AI delay 200 ms ignored'))).toBe(true);
  });

  it('9. many obsolete callbacks during one pending command leave it pending; the real ack is accepted', async () => {
    const { a } = onSecondConnection();
    const r = await send({ type: 'INJECT_FAULT', fault: 'CPU_OVERLOAD' });
    const ignoredBefore = st().ignoredLifecycleEvents;
    await act(async () => {
      for (let i = 0; i < 25; i++) {
        a.scopeOf(1).markConnected();
        a.scopeOf(1).authorize(`obsolete-${i}`, 'restart');
        a.scopeOf(1).end('lost');
        a.rawLifecycle({ type: 'connecting', connectionId: 1 });
      }
    });
    expect(r()).toBeNull();
    expect(st().pending).toEqual(['INJECT_FAULT:CPU_OVERLOAD']);
    expect(st().ignoredLifecycleEvents).toBe(ignoredBefore + 100);
    expect(st().health).toBe('live');
    await act(async () => a.acks[0]?.resolve({ ok: true }));
    expect(r()).toMatchObject({ outcome: 'accepted' });
  });

  it('10. obsolete callbacks after adapter replacement or unmount have no effect', async () => {
    const { a, ui } = onSecondConnection();
    const r = await send({ type: 'INJECT_FAULT', fault: 'CPU_OVERLOAD' });
    const b = new ScriptedAdapter({ sessionId: 'b-session' });
    b.autoAck = null;
    ui.rerender(
      <TelemetryProvider adapter={b}>
        <Probe />
      </TelemetryProvider>,
    );
    await act(async () => undefined);
    expect(r()).toMatchObject({ outcome: 'unknown', reason: 'dashboard disconnected from the adapter' });
    act(() => {
      b.push(frame('b-session', 1, 10));
    });
    const rb = await send({ type: 'INJECT_FAULT', fault: 'AI_DELAY' });
    const before = st();
    await act(async () => {
      a.scopeOf(2).end('lost');
      a.rawLifecycle({ type: 'session', connectionId: 1, sessionId: 'obsolete', reason: 'restart' });
      a.acks[0]?.resolve({ ok: true });
    });
    expect(st()).toBe(before);
    expect(rb()).toBeNull();
    await act(async () => b.acks[0]?.resolve({ ok: true }));
    expect(rb()).toMatchObject({ outcome: 'accepted' });
    ui.unmount();
    await act(async () => {
      b.rawLifecycle({ type: 'disconnected', connectionId: 1, status: 'lost' });
    });
  });

  it('I13: without an authorized session every command is blocked', async () => {
    const a = new ScriptedAdapter();
    a.autoAck = null;
    mount(a);
    act(() => a.lost());
    act(() => a.reconnectUnauthorized());
    const r = await send({ type: 'RESET_SCENARIO' });
    expect(r()).toMatchObject({ outcome: 'blocked', reason: 'no authorized telemetry session' });
    expect(a.commands).toHaveLength(0);
  });

  it('ignored events in the reducer are inert even with a pending command', () => {
    let s = dashboardReducer(liveState('A'), { type: 'COMMAND_PENDING', requestId: 'r1', key: 'CLEAR_FAULTS' });
    const before = s;
    s = batch(s, lc({ type: 'session', connectionId: 0, sessionId: 'x', reason: 'restart' }));
    inert(s, before);
    expect(s.pending).toEqual(['CLEAR_FAULTS']);
  });
});
