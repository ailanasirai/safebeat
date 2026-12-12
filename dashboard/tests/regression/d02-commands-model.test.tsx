/**
 * D02/D03 model-based test for the provider command lifecycle. Seeded random
 * sequences of command requests, acknowledgements (accept / reject / never),
 * clock advances, disconnects, reconnects, connection attempts that never
 * finish, session changes, frames, and delayed or duplicate lifecycle
 * callbacks from older connection scopes are applied to the real
 * TelemetryProvider with a scripted adapter.
 *
 * Expected lifecycle legality is derived from DR14.13 by a test-side phase
 * table, not from the production transition function. After every step the
 * test checks I4 to I8 and I11 to I13. A failure reports the seed and steps.
 */
import { act, render } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LifecycleEvent } from '@/domain/ordering';
import type { DashboardCommand, SupervisorState } from '@/domain/telemetry';
import { createPrng, type Prng } from '@/simulation/prng';
import type { CommandOutcome, CommandsApi } from '@/state/contexts';
import type { DashboardState } from '@/state/dashboardReducer';
import { useCommands, useDashboardState } from '@/state/hooks';
import { TelemetryProvider } from '@/state/TelemetryProvider';
import { makeFrame } from '../helpers/frames';
import { ScriptedAdapter } from '../helpers/lifecycle';

const TIMEOUT = 1000;
const STATES: SupervisorState[] = ['NORMAL', 'DEGRADED', 'SAFE_STOP', 'RECOVER'];
const COMMANDS: DashboardCommand[] = [
  { type: 'INJECT_FAULT', fault: 'CPU_OVERLOAD' },
  { type: 'INJECT_FAULT', fault: 'AI_DELAY' },
  { type: 'INJECT_FAULT', fault: 'AI_TERMINATION' },
  { type: 'CLEAR_FAULTS' },
  { type: 'REQUEST_RECOVERY' },
  { type: 'RESET_SCENARIO' },
];
const LIFECYCLE = ['CLEAR_FAULTS', 'REQUEST_RECOVERY', 'RESET_SCENARIO'];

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
const pick = <T,>(r: Prng, xs: readonly T[]): T => {
  const x = xs[Math.floor(r.next() * xs.length)];
  if (x === undefined) throw new Error('empty');
  return x;
};

type Phase = 'connecting' | 'open' | 'closed';
/** Test-side connection table derived from DR14.13. */
class ConnModel {
  phases = new Map<number, Phase>();
  cur = 0;
  session: string | null = null;
  legal(e: LifecycleEvent): boolean {
    const p = this.phases.get(e.connectionId);
    switch (e.type) {
      case 'connecting':
        return e.connectionId > this.cur;
      case 'connected':
        return e.connectionId === this.cur && p === 'connecting';
      case 'session':
        return e.connectionId === this.cur && p === 'open' && e.sessionId !== this.session;
      case 'disconnected':
        return e.connectionId === this.cur && (p === 'connecting' || p === 'open');
    }
  }
  apply(e: LifecycleEvent): void {
    if (!this.legal(e)) return;
    if (e.type === 'connecting') {
      this.cur = e.connectionId;
      this.phases.set(e.connectionId, 'connecting');
      this.session = null;
    } else if (e.type === 'connected') {
      this.phases.set(e.connectionId, 'open');
      this.session = null;
    } else if (e.type === 'session') this.session = e.sessionId;
    else {
      this.phases.set(e.connectionId, 'closed');
      this.session = null;
    }
  }
  get open(): boolean {
    return this.phases.get(this.cur) === 'open';
  }
}

interface Sent {
  cmd: DashboardCommand;
  at: number;
  outcome: CommandOutcome | null;
  ackIndex: number;
  connectionId: number;
  sessionId: string | null;
}

async function runSeed(seed: number, steps: number): Promise<{ ignoredWhilePending: number }> {
  const r = createPrng(seed);
  const a = new ScriptedAdapter();
  a.autoAck = null;
  const cm = new ConnModel();
  // Observe every lifecycle event in emission order (the same stream the provider sees).
  a.onLifecycle((e) => {
    lastLegal.push(cm.legal(e));
    cm.apply(e);
  });
  const lastLegal: boolean[] = [];
  const ui = render(
    <TelemetryProvider adapter={a} commandTimeoutMs={TIMEOUT} staleAfterMs={500}>
      <Probe />
    </TelemetryProvider>,
  );
  let now = 0;
  let seq = 0;
  let t = 0;
  let sessionN = 1;
  let ignoredWhilePending = 0;
  const sent: Sent[] = [];
  const settledAcks = new Set<number>();
  const trail: string[] = [];
  const st = () => probe.state as DashboardState;

  const pushFrame = (state: SupervisorState) => {
    seq += 1;
    t += 50;
    a.push(makeFrame({ sessionId: a.sessionId, seq, tMs: t, supervisor: { state, sinceMs: t, reason: null, activeRule: null } }));
  };

  try {
    await act(async () => pushFrame('NORMAL'));
    for (let i = 0; i < steps; i++) {
      const roll = r.next();
      let label = '';
      let frameState: SupervisorState | null = null;
      const before = st();
      const unsettledBefore = sent.filter((x) => x.outcome === null).length;
      lastLegal.length = 0;
      await act(async () => {
        if (roll < 0.26) {
          const cmd = pick(r, COMMANDS);
          label = `send:${cmd.type}${cmd.type === 'INJECT_FAULT' ? ':' + cmd.fault : ''}`;
          const ackIndex = a.acks.length;
          const pre = st();
          const entry: Sent = { cmd, at: now, outcome: null, ackIndex, connectionId: pre.lifecycle.connectionId, sessionId: pre.lifecycle.sessionId };
          void probe.api?.send(cmd).then((o) => {
            entry.outcome = o;
          });
          if (a.acks.length > ackIndex) {
            sent.push(entry);
            // I13: every command sent has a context: open connection and authorized session.
            expect(pre.lifecycle.phase).toBe('open');
            expect(pre.lifecycle.sessionId).not.toBeNull();
            expect(cm.open).toBe(true);
            // I5: Recover reaches the adapter only on a live, current SAFE STOP.
            if (cmd.type === 'REQUEST_RECOVERY') {
              expect(pre.health).toBe('live');
              expect(pre.latest?.supervisor.state).toBe('SAFE_STOP');
            }
          }
        } else if (roll < 0.38) {
          const open = sent.filter((s) => !settledAcks.has(s.ackIndex));
          if (open.length) {
            const target = pick(r, open);
            const ok = r.next() < 0.7;
            label = `ack#${target.ackIndex}:${ok ? 'ok' : 'reject'}`;
            settledAcks.add(target.ackIndex);
            a.acks[target.ackIndex]?.resolve(ok ? { ok: true } : { ok: false, reason: 'no' });
          } else label = 'ack:none';
        } else if (roll < 0.53) {
          const dt = Math.floor(r.next() * 700);
          label = `tick+${dt}`;
          now += dt;
          vi.advanceTimersByTime(dt);
        } else if (roll < 0.57) {
          label = 'lost';
          a.lost();
        } else if (roll < 0.61) {
          const fresh = r.next() < 0.5;
          label = fresh ? 'reconnect:new-session' : 'reconnect:same-session';
          if (fresh) {
            sessionN += 1;
            seq = 0;
            t = 0;
          }
          a.reconnect(fresh ? `session-${sessionN}` : a.sessionId, fresh ? 'restart' : 'initial');
        } else if (roll < 0.64) {
          sessionN += 1;
          seq = 0;
          t = 0;
          label = `authorize:session-${sessionN}`;
          a.authorize(`session-${sessionN}`, pick(r, ['restart', 'reset'] as const));
        } else if (roll < 0.67) {
          label = 'start-connecting';
          a.startConnecting();
        } else if (roll < 0.79) {
          // Delayed / duplicate / illegal lifecycle callbacks, mostly from older connection scopes.
          const ids = a.scopes.length;
          const k = r.next();
          if (ids >= 2 && k < 0.55) {
            const old = a.scopeOf(1 + Math.floor(r.next() * (ids - 1)));
            const what = pick(r, ['connected', 'session', 'end', 'frame'] as const);
            label = `old-scope#${old.connectionId}:${what}`;
            if (what === 'connected') old.markConnected();
            else if (what === 'session') old.authorize(pick(r, ['obsolete', a.sessionId]), 'restart');
            else if (what === 'end') old.end('lost');
            else old.ingestFrame(makeFrame({ sessionId: a.sessionId, seq: seq + 1000, tMs: t + 1, supervisor: { state: 'NORMAL', sinceMs: 0, reason: null, activeRule: null } }));
          } else {
            const cur = cm.cur;
            const e = pick<LifecycleEvent>(r, [
              { type: 'connected', connectionId: cur },
              { type: 'session', connectionId: cur, sessionId: cm.session ?? a.sessionId, reason: 'initial' },
              { type: 'disconnected', connectionId: cur, status: 'lost' },
              { type: 'connected', connectionId: cur + 3 },
              { type: 'connecting', connectionId: Math.max(0, cur - 1) },
            ]);
            label = `raw:${e.type}#${e.connectionId}`;
            a.rawLifecycle(e);
          }
        } else if (roll < 0.82) {
          // Finish a pending connection attempt legitimately, or lose it during establishment.
          const scope = a.scopes[a.scopes.length - 1];
          if (scope && cm.phases.get(cm.cur) === 'connecting') {
            if (r.next() < 0.6) {
              label = 'finish-connecting';
              scope.markConnected();
              scope.authorize(a.sessionId, 'initial');
            } else {
              label = 'error-during-connecting';
              scope.end('error');
            }
          } else label = 'finish:none';
        } else {
          frameState = pick(r, STATES);
          label = `frame:${frameState}`;
          pushFrame(frameState);
        }
      });
      trail.push(label);
      if (trail.length > 30) trail.shift();
      const s = st();
      const unsettled = sent.filter((x) => x.outcome === null);
      // I12: a step made only of ignored lifecycle events settles no command and changes no pending state.
      if (lastLegal.length > 0 && lastLegal.every((l) => !l)) {
        if (unsettledBefore > 0) ignoredWhilePending++;
        expect(unsettled.length).toBe(unsettledBefore);
        expect(s.pending).toEqual(before.pending);
        // Queued routine frames from before the event may be flushed first (that advances lastSeq),
        // so compare connection and session identity only; the reducer model checks full inertness.
        const id = (l: DashboardState['lifecycle']) => [l.connectionId, l.phase, l.sessionId, l.lastAuthorizedSessionId];
        expect(id(s.lifecycle)).toEqual(id(before.lifecycle));
      }
      // I11: the reducer never shows a closed id as active.
      if (cm.phases.get(s.lifecycle.connectionId) === 'closed') expect(s.lifecycle.phase).toBe('closed');
      expect(s.lifecycle.connectionId).toBe(cm.cur);
      // I4: a safety state change is visible immediately, even with commands pending.
      if (frameState && cm.open && s.lifecycle.sessionId === a.sessionId && before.latest?.supervisor.state !== frameState) {
        expect(s.latest?.supervisor.state).toBe(frameState);
      }
      // I6: nothing stays pending past its timeout.
      for (const x of unsettled) expect(now - x.at).toBeLessThan(TIMEOUT);
      // I7 / I13: a still-pending command's connection is the current one and has not closed.
      for (const x of unsettled) {
        expect(x.connectionId).toBe(cm.cur);
        expect(cm.phases.get(x.connectionId)).toBe('open');
      }
      // Displayed pending keys are exactly the unsettled commands.
      const keyOf = (c: DashboardCommand) => (c.type === 'INJECT_FAULT' ? `${c.type}:${c.fault}` : c.type);
      expect([...s.pending].sort()).toEqual([...new Set(unsettled.map((x) => keyOf(x.cmd)))].sort());
      // Conflict policy: a pending reset/recovery/clear excludes every other command.
      if (unsettled.some((x) => LIFECYCLE.includes(x.cmd.type))) expect(unsettled).toHaveLength(1);
      // I8: bounded.
      expect(s.pending.length).toBeLessThanOrEqual(6);
      expect(s.events.length).toBeLessThanOrEqual(200);
    }
    await act(async () => {
      vi.advanceTimersByTime(TIMEOUT + 10);
    });
    for (const x of sent) expect(x.outcome).not.toBeNull();
  } catch (e) {
    throw new Error(`Command invariant failed: seed ${seed}\nRecent steps:\n  ${trail.join('\n  ')}\n${e instanceof Error ? e.message : String(e)}`, { cause: e });
  } finally {
    ui.unmount();
  }
  return { ignoredWhilePending };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('D02/D03 provider command lifecycle model (seeded)', () => {
  it.each([1, 101, 201, 301])(
    'seed block starting at %i: 25 seeds x 120 steps',
    async (start) => {
      let ignoredWhilePending = 0;
      for (let seed = start; seed < start + 25; seed++) ignoredWhilePending += (await runSeed(seed, 120)).ignoredWhilePending;
      // The generator must exercise ignored lifecycle events while a command is pending.
      expect(ignoredWhilePending).toBeGreaterThan(20);
    },
    120_000,
  );
});
