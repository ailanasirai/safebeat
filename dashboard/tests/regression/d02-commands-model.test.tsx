/**
 * D02 model-based test for the provider command lifecycle. Seeded random
 * sequences of command requests, acknowledgements (accept / reject / never),
 * clock advances, disconnects, reconnects, session changes and frames are
 * applied to the real TelemetryProvider with a scripted adapter. After every
 * step invariants I4 to I8 are checked. A failure reports the seed and steps.
 */
import { act, render } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

interface Sent {
  cmd: DashboardCommand;
  at: number;
  outcome: CommandOutcome | null;
  ackIndex: number;
}

async function runSeed(seed: number, steps: number) {
  const r = createPrng(seed);
  const a = new ScriptedAdapter();
  a.autoAck = null;
  const ui = render(
    <TelemetryProvider adapter={a} commandTimeoutMs={TIMEOUT} staleAfterMs={500}>
      <Probe />
    </TelemetryProvider>,
  );
  let now = 0;
  let seq = 0;
  let t = 0;
  let sessionN = 1;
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
      await act(async () => {
        if (roll < 0.3) {
          const cmd = pick(r, COMMANDS);
          label = `send:${cmd.type}${cmd.type === 'INJECT_FAULT' ? ':' + cmd.fault : ''}`;
          const ackIndex = a.acks.length;
          const preState = st();
          const entry: Sent = { cmd, at: now, outcome: null, ackIndex };
          void probe.api?.send(cmd).then((o) => {
            entry.outcome = o;
          });
          if (a.acks.length > ackIndex) {
            sent.push(entry);
            // I5: Recover reaches the adapter only on a live, current SAFE STOP.
            if (cmd.type === 'REQUEST_RECOVERY') {
              expect(preState.health).toBe('live');
              expect(preState.latest?.supervisor.state).toBe('SAFE_STOP');
            }
          }
        } else if (roll < 0.45) {
          const open = sent.filter((s) => !settledAcks.has(s.ackIndex));
          if (open.length) {
            const target = pick(r, open);
            const ok = r.next() < 0.6;
            label = `ack#${target.ackIndex}:${ok ? 'ok' : 'reject'}`;
            settledAcks.add(target.ackIndex);
            a.acks[target.ackIndex]?.resolve(ok ? { ok: true } : { ok: false, reason: 'no' });
          } else label = 'ack:none';
        } else if (roll < 0.65) {
          const dt = Math.floor(r.next() * 700);
          label = `tick+${dt}`;
          now += dt;
          vi.advanceTimersByTime(dt);
        } else if (roll < 0.7) {
          label = 'lost';
          a.lost();
        } else if (roll < 0.75) {
          const fresh = r.next() < 0.5;
          label = fresh ? 'reconnect:new-session' : 'reconnect:same-session';
          if (fresh) {
            sessionN += 1;
            seq = 0;
            t = 0;
          }
          a.reconnect(fresh ? `session-${sessionN}` : a.sessionId, fresh ? 'restart' : 'initial');
        } else if (roll < 0.8) {
          sessionN += 1;
          seq = 0;
          t = 0;
          label = `authorize:session-${sessionN}`;
          a.authorize(`session-${sessionN}`, pick(r, ['restart', 'reset'] as const));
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
      // I4: a safety state change is visible immediately, even with commands pending.
      if (frameState && s.lifecycle.open && s.lifecycle.sessionId === a.sessionId && before.latest?.supervisor.state !== frameState) {
        expect(s.latest?.supervisor.state).toBe(frameState);
      }
      // I6: nothing stays pending past its timeout.
      for (const x of unsettled) expect(now - x.at).toBeLessThan(TIMEOUT);
      // I7 / consistency: displayed pending keys are exactly the unsettled commands.
      const keyOf = (c: DashboardCommand) => (c.type === 'INJECT_FAULT' ? `${c.type}:${c.fault}` : c.type);
      expect([...s.pending].sort()).toEqual([...new Set(unsettled.map((x) => keyOf(x.cmd)))].sort());
      // Conflict policy: a pending reset/recovery/clear excludes every other command.
      const lifecyclePending = unsettled.filter((x) => LIFECYCLE.includes(x.cmd.type));
      if (lifecyclePending.length) expect(unsettled).toHaveLength(1);
      // I8: bounded command tracking.
      expect(s.pending.length).toBeLessThanOrEqual(6);
      expect(s.events.length).toBeLessThanOrEqual(200);
    }
    // Every command eventually settles exactly once.
    await act(async () => {
      vi.advanceTimersByTime(TIMEOUT + 10);
    });
    for (const x of sent) expect(x.outcome).not.toBeNull();
  } catch (e) {
    throw new Error(`Command invariant failed: seed ${seed}\nRecent steps:\n  ${trail.join('\n  ')}\n${e instanceof Error ? e.message : String(e)}`, { cause: e });
  } finally {
    ui.unmount();
  }
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('D02 provider command lifecycle model (seeded)', () => {
  it.each([1, 101, 201, 301])('seed block starting at %i: 25 seeds x 120 steps', async (start) => {
    for (let seed = start; seed < start + 25; seed++) await runSeed(seed, 120);
  }, 120_000);
});
