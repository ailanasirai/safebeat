import { describe, expect, it } from 'vitest';
import { parseFrame } from '@/domain/guards';
import type { SafetyEvent, SupervisorState, TelemetryFrame } from '@/domain/telemetry';
import { KEEP_OUT_ZONE, WAYPOINTS } from '@/simulation/armPath';
import { createPrng } from '@/simulation/prng';
import { DEGRADED_PERSISTENCE_MS, RECOVER_DURATION_MS, ScenarioPlayer } from '@/simulation/scenarioPlayer';
import { distance } from '@/domain/geometry';

const TICK = 50;

function run(p: ScenarioPlayer, ms: number) {
  const frames: TelemetryFrame[] = [];
  const events: SafetyEvent[] = [];
  for (let t = 0; t < ms; t += TICK) {
    const out = p.step();
    frames.push(out.frame);
    events.push(...out.events);
  }
  return { frames, events, last: frames[frames.length - 1] as TelemetryFrame };
}

function states(frames: TelemetryFrame[]): SupervisorState[] {
  const seq: SupervisorState[] = [];
  for (const f of frames) if (seq[seq.length - 1] !== f.supervisor.state) seq.push(f.supervisor.state);
  return seq;
}

const newPlayer = (seed = 1) => new ScenarioPlayer({ seed, tickMs: TICK });

describe('prng', () => {
  it('is deterministic per seed and in [0, 1)', () => {
    const a = createPrng(7);
    const b = createPrng(7);
    const xs = Array.from({ length: 50 }, () => a.next());
    expect(xs).toEqual(Array.from({ length: 50 }, () => b.next()));
    expect(xs.every((x) => x >= 0 && x < 1)).toBe(true);
    expect(createPrng(8).next()).not.toBe(xs[0]);
  });
});

describe('ScenarioPlayer: determinism and contract', () => {
  it('produces identical frames for the same seed and commands', () => {
    const script = (p: ScenarioPlayer) => {
      const a = run(p, 1000).frames;
      p.apply({ type: 'INJECT_FAULT', fault: 'AI_DELAY' });
      return a.concat(run(p, 3000).frames);
    };
    expect(script(newPlayer())).toEqual(script(newPlayer()));
  });

  it('differs for a different seed', () => {
    expect(run(newPlayer(1), 500).frames).not.toEqual(run(newPlayer(2), 500).frames);
  });

  it('every frame passes runtime validation and is labelled mock', () => {
    const p = newPlayer();
    const frames = [...run(p, 1000).frames];
    p.apply({ type: 'INJECT_FAULT', fault: 'CPU_OVERLOAD' });
    p.apply({ type: 'INJECT_FAULT', fault: 'AI_TERMINATION' });
    frames.push(...run(p, 2000).frames);
    for (const f of frames) {
      expect(parseFrame(JSON.parse(JSON.stringify(f))).ok).toBe(true);
      expect(f.source).toBe('mock');
    }
  });

  it('rejects a non-positive tick', () => {
    expect(() => new ScenarioPlayer({ seed: 1, tickMs: 0 })).toThrow();
  });

  it('waypoint path stays clear of the keep-out zone', () => {
    for (let i = 0; i < WAYPOINTS.length; i++) {
      const a = WAYPOINTS[i] ?? { x: 0, y: 0 };
      const b = WAYPOINTS[(i + 1) % WAYPOINTS.length] ?? a;
      for (let k = 0; k <= 20; k++) {
        const p = { x: a.x + ((b.x - a.x) * k) / 20, y: a.y + ((b.y - a.y) * k) / 20 };
        expect(distance(p, KEEP_OUT_ZONE.center)).toBeGreaterThan(KEEP_OUT_ZONE.radiusM);
      }
    }
  });
});

describe('S1 normal', () => {
  it('stays NORMAL with both loops near the 10 ms target and AI within 50 ms', () => {
    const { frames } = run(newPlayer(), 10_000);
    expect(states(frames)).toEqual(['NORMAL']);
    for (const f of frames) {
      expect(f.safebeat.loop.controlLoopPeriodMs).toBeGreaterThan(9);
      expect(f.safebeat.loop.controlLoopPeriodMs).toBeLessThan(11);
      expect(f.naive.loop.controlLoopPeriodMs).toBeLessThan(11);
      expect(f.ai.responseLatencyMs).toBeLessThan(50);
      expect(f.naive.insideKeepOut).toBe(false);
      expect(f.safebeat.insideKeepOut).toBe(false);
    }
    expect(frames.at(-1)?.safebeat.loop.deadlineMissCount).toBe(0);
  });

  it('timing targets come from the documentation parameters', () => {
    const { last } = run(newPlayer(), 50);
    expect(last.timing).toEqual({ controlLoopPeriodMs: 10, aiCommandValidityMs: 50, aiHeartbeatTimeoutMs: 100 });
  });
});

describe('S2 CPU overload', () => {
  it('goes DEGRADED via R1 and never reaches SAFE STOP', () => {
    const p = newPlayer();
    const pre = run(p, 1000).frames;
    expect(p.apply({ type: 'INJECT_FAULT', fault: 'CPU_OVERLOAD' }).result.ok).toBe(true);
    const { frames, last } = run(p, 30_000);
    expect(states([...pre, ...frames])).toEqual(['NORMAL', 'DEGRADED']);
    expect(frames.some((f) => f.supervisor.state === 'SAFE_STOP')).toBe(false);
    expect(last.supervisor.activeRule).toBe('R1');
    expect(last.ai.link).toBe('LATE');
    expect(last.ai.responseLatencyMs).toBeGreaterThan(50);
  });

  it('keeps the SafeBeat loop near 10 ms while the naive loop degrades', () => {
    const p = newPlayer();
    p.apply({ type: 'INJECT_FAULT', fault: 'CPU_OVERLOAD' });
    const { frames, last } = run(p, 5000);
    for (const f of frames) {
      expect(Math.abs((f.safebeat.loop.controlLoopPeriodMs ?? 0) - 10)).toBeLessThan(1);
    }
    expect(last.safebeat.loop.deadlineMissCount).toBe(0);
    expect(last.naive.loop.deadlineMissCount).toBeGreaterThan(0);
    expect(last.naive.loop.controlLoopPeriodMs).toBeGreaterThan(15);
    expect(last.naive.status).toBe('ACTING_ON_STALE_COMMAND');
    expect(last.safebeat.status).toBe('HOLDING_LAST_SAFE');
  });

  it('naive arm drifts into the keep-out zone; SafeBeat arm does not', () => {
    const p = newPlayer();
    p.apply({ type: 'INJECT_FAULT', fault: 'CPU_OVERLOAD' });
    const { frames, events } = run(p, 15_000);
    expect(frames.some((f) => f.naive.insideKeepOut)).toBe(true);
    expect(frames.every((f) => !f.safebeat.insideKeepOut)).toBe(true);
    expect(events.some((e) => e.source === 'naive' && e.severity === 'critical')).toBe(true);
  });

  it('returns to NORMAL after faults are cleared', () => {
    const p = newPlayer();
    p.apply({ type: 'INJECT_FAULT', fault: 'CPU_OVERLOAD' });
    run(p, 3000);
    p.apply({ type: 'CLEAR_FAULTS' });
    const { last } = run(p, 1500);
    expect(last.supervisor.state).toBe('NORMAL');
    expect(last.activeFaults).toEqual([]);
  });
});

describe('S3 AI delay 200 ms', () => {
  it('DEGRADED (R1) then SAFE STOP after the persistence window', () => {
    const p = newPlayer();
    run(p, 500);
    p.apply({ type: 'INJECT_FAULT', fault: 'AI_DELAY' });
    const first = run(p, 100);
    expect(first.last.supervisor.state).toBe('DEGRADED');
    expect(first.last.ai.responseLatencyMs).toBeGreaterThanOrEqual(200);
    const { frames, last } = run(p, DEGRADED_PERSISTENCE_MS + 500);
    expect(states([...first.frames, ...frames])).toEqual(['DEGRADED', 'SAFE_STOP']);
    expect(last.supervisor.activeRule).toBe('R1');
    expect(last.safebeat.status).toBe('STOPPED');
    expect(last.naive.loop.controlLoopPeriodMs).toBeGreaterThanOrEqual(200);
  });

  it('recovery with the delay still active fails re-validation', () => {
    const p = newPlayer();
    p.apply({ type: 'INJECT_FAULT', fault: 'AI_DELAY' });
    run(p, 3000);
    expect(p.apply({ type: 'REQUEST_RECOVERY' }).result.ok).toBe(true);
    const { frames } = run(p, RECOVER_DURATION_MS + 100);
    expect(states(frames)).toEqual(['RECOVER', 'SAFE_STOP']);
  });

  it('clear faults then recover returns to NORMAL', () => {
    const p = newPlayer();
    p.apply({ type: 'INJECT_FAULT', fault: 'AI_DELAY' });
    run(p, 3000);
    p.apply({ type: 'CLEAR_FAULTS' });
    run(p, 500);
    expect(p.supervisorState).toBe('SAFE_STOP');
    p.apply({ type: 'REQUEST_RECOVERY' });
    const { frames } = run(p, RECOVER_DURATION_MS + 100);
    expect(states(frames)).toEqual(['RECOVER', 'NORMAL']);
  });
});

describe('S4 AI process termination', () => {
  it('reaches SAFE STOP via R5 at the heartbeat timeout', () => {
    const p = newPlayer();
    run(p, 500);
    const out = p.apply({ type: 'INJECT_FAULT', fault: 'AI_TERMINATION' });
    expect(out.events.some((e) => e.source === 'naive')).toBe(true);
    const { frames, last } = run(p, 1000);
    const firstStop = frames.find((f) => f.supervisor.state === 'SAFE_STOP');
    expect(firstStop).toBeDefined();
    expect(firstStop?.ai.heartbeatAgeMs).toBeGreaterThan(100);
    expect((firstStop?.tMs ?? Infinity) - 500).toBeLessThanOrEqual(100 + 2 * TICK);
    expect(last.supervisor.activeRule).toBe('R5');
    expect(last.ai.link).toBe('LOST');
    expect(last.ai.responseLatencyMs).toBeNull();
  });

  it('naive control loop goes down and the arm enters the keep-out zone', () => {
    const p = newPlayer();
    p.apply({ type: 'INJECT_FAULT', fault: 'AI_TERMINATION' });
    const { last } = run(p, 5000);
    expect(last.naive.status).toBe('CONTROL_LOOP_DOWN');
    expect(last.naive.loop.controlLoopPeriodMs).toBeNull();
    expect(last.naive.insideKeepOut).toBe(true);
    expect(last.safebeat.insideKeepOut).toBe(false);
    expect(last.safebeat.loop.controlLoopPeriodMs).not.toBeNull();
  });

  it('recovery restarts the AI and returns to NORMAL', () => {
    const p = newPlayer();
    p.apply({ type: 'INJECT_FAULT', fault: 'AI_TERMINATION' });
    run(p, 1000);
    const out = p.apply({ type: 'REQUEST_RECOVERY' });
    expect(out.result.ok).toBe(true);
    expect(p.activeFaults).toEqual([]);
    const { frames, last } = run(p, RECOVER_DURATION_MS + 100);
    expect(states(frames)).toEqual(['RECOVER', 'NORMAL']);
    expect(last.ai.link).toBe('RESPONDING');
  });
});

describe('commands', () => {
  it('rejects duplicate faults, recovery outside SAFE STOP and clearing with no faults', () => {
    const p = newPlayer();
    expect(p.apply({ type: 'REQUEST_RECOVERY' }).result.ok).toBe(false);
    expect(p.apply({ type: 'CLEAR_FAULTS' }).result.ok).toBe(false);
    p.apply({ type: 'INJECT_FAULT', fault: 'CPU_OVERLOAD' });
    expect(p.apply({ type: 'INJECT_FAULT', fault: 'CPU_OVERLOAD' }).result.ok).toBe(false);
  });

  it('reset restores the deterministic initial sequence', () => {
    const fresh = run(newPlayer(), 1000).frames;
    const p = newPlayer();
    p.apply({ type: 'INJECT_FAULT', fault: 'AI_TERMINATION' });
    run(p, 2000);
    const out = p.apply({ type: 'RESET_SCENARIO' });
    expect(out.events[0]?.message).toBe('Scenario reset');
    const after = run(p, 1000).frames;
    // Same deterministic content; a reset deliberately starts a new telemetry session (SB-001).
    const strip = (fs: TelemetryFrame[]) => fs.map((f) => ({ ...f, sessionId: '' }));
    expect(strip(after)).toEqual(strip(fresh));
    expect(after[0]?.sessionId).not.toBe(fresh[0]?.sessionId);
  });

  it('transition events carry state, rule and severity', () => {
    const p = newPlayer();
    p.apply({ type: 'INJECT_FAULT', fault: 'AI_TERMINATION' });
    const { events } = run(p, 500);
    const stop = events.find((e) => e.source === 'supervisor' && e.severity === 'critical');
    expect(stop?.message).toMatch(/^SAFE STOP \[R5\]/);
  });
});
