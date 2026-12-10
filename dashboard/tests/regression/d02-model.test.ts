// @vitest-environment node
/**
 * D02 model-based lifecycle test for the reducer. Seeded random sequences of
 * connection events, session authorizations (new, same, previously used),
 * stale and duplicate lifecycle notifications, valid / duplicate / older /
 * unauthorized / obsolete-connection / wrong-source / malformed frames and
 * clock advances with health checks. After every step the reducer is checked
 * against an independent reference model and invariants I1 to I3, I8 and I9.
 * A failure reports the seed and the recent steps.
 */
import { describe, expect, it } from 'vitest';
import type { LifecycleEvent } from '@/domain/ordering';
import type { SupervisorState, TelemetryFrame } from '@/domain/telemetry';
import { createPrng, type Prng } from '@/simulation/prng';
import { dashboardReducer, initDashboardState, type DashboardState, type QueueItem } from '@/state/dashboardReducer';
import { makeFrame } from '../helpers/frames';

const STALE_MS = 500;
const STATES: SupervisorState[] = ['NORMAL', 'DEGRADED', 'SAFE_STOP', 'RECOVER'];

interface Model {
  conn: number;
  open: boolean;
  error: boolean;
  session: string | null;
  lastAuth: string | null;
  lastSeq: number;
  lastT: number;
  sessionsUsed: string[];
  now: number;
  /** Last frame accepted and the connection/session/time it was accepted on. */
  accepted: { frame: TelemetryFrame; conn: number; at: number } | null;
}

function pick<T>(r: Prng, xs: readonly T[]): T {
  const x = xs[Math.floor(r.next() * xs.length)];
  if (x === undefined) throw new Error('empty');
  return x;
}

function frameFor(r: Prng, session: string, seq: number, tMs: number, source: 'mock' | 'qnx' = 'mock'): TelemetryFrame {
  return makeFrame({ sessionId: session, seq, tMs, source, supervisor: { state: pick(r, STATES), sinceMs: 0, reason: null, activeRule: null } });
}

type Step = { label: string; items?: QueueItem[]; health?: boolean; expectAccept?: TelemetryFrame | null; model: (m: Model) => void };

function nextStep(r: Prng, m: Model, newId: () => string): Step {
  const roll = r.next();
  const conn = m.conn;
  // Lifecycle
  if (roll < 0.06) {
    const c = conn + 1;
    return {
      label: `connect#${c}`,
      items: [{ kind: 'lifecycle', event: { type: 'connecting', connectionId: c } }, { kind: 'lifecycle', event: { type: 'connected', connectionId: c } }],
      model: (x) => Object.assign(x, { conn: c, open: true, error: false, session: null }),
    };
  }
  if (roll < 0.1) {
    const status = pick(r, ['lost', 'idle', 'error'] as const);
    return {
      label: `disconnect#${conn}:${status}`,
      items: [{ kind: 'lifecycle', event: { type: 'disconnected', connectionId: conn, status } }],
      model: (x) => {
        if (x.open || status === 'error') Object.assign(x, { open: false, session: null, error: status === 'error' });
      },
    };
  }
  if (roll < 0.18) {
    const kind = r.next();
    const id = kind < 0.4 ? newId() : kind < 0.7 && m.lastAuth ? m.lastAuth : pick(r, m.sessionsUsed.length ? m.sessionsUsed : ['x']);
    const reason = pick(r, ['initial', 'restart', 'reset'] as const);
    return {
      label: `authorize#${conn}:${id}:${reason}`,
      items: [{ kind: 'lifecycle', event: { type: 'session', connectionId: conn, sessionId: id, reason } }],
      model: (x) => {
        if (!x.open || x.conn !== conn || id === x.session) return;
        const continued = id === x.lastAuth && reason !== 'reset';
        x.session = id;
        if (!continued) Object.assign(x, { lastAuth: id, lastSeq: -Infinity, lastT: -Infinity });
        if (!x.sessionsUsed.includes(id)) x.sessionsUsed.push(id);
      },
    };
  }
  if (roll < 0.22) {
    // Stale or duplicate lifecycle notification: must be ignored.
    const old = Math.max(0, conn - 1 - Math.floor(r.next() * 3));
    const events: LifecycleEvent[] = [
      { type: 'disconnected', connectionId: old, status: 'lost' },
      { type: 'session', connectionId: old, sessionId: 'evil', reason: 'restart' },
      { type: 'connected', connectionId: old },
      { type: 'connecting', connectionId: old },
    ];
    const e = old < conn ? pick(r, events) : ({ type: 'connected', connectionId: conn } as LifecycleEvent);
    return {
      label: `stale-lifecycle:${e.type}#${e.connectionId}`,
      items: [{ kind: 'lifecycle', event: e }],
      model: (x) => {
        // connected for the current id only re-opens if closed (a reconnect of the same attempt).
        if (e.type === 'connected' && e.connectionId === x.conn && !x.open) Object.assign(x, { open: true, error: false, session: null });
      },
    };
  }
  // Clock
  if (roll < 0.4) {
    const dt = Math.floor(r.next() * 400);
    return { label: `tick+${dt}`, health: true, model: (x) => (x.now += dt) };
  }
  // Frames
  const fk = r.next();
  const seqBase = Number.isFinite(m.lastSeq) ? m.lastSeq : 0;
  const tBase = Number.isFinite(m.lastT) ? m.lastT : 0;
  let frame: TelemetryFrame;
  let arrivedOn = conn;
  let label: string;
  if (fk < 0.45) {
    frame = frameFor(r, m.session ?? 'none', seqBase + 1 + Math.floor(r.next() * 3), tBase + Math.floor(r.next() * 100));
    label = 'frame:next';
  } else if (fk < 0.55) {
    frame = frameFor(r, m.session ?? 'none', seqBase, tBase);
    label = 'frame:duplicate';
  } else if (fk < 0.65) {
    frame = frameFor(r, m.session ?? 'none', seqBase - 1 - Math.floor(r.next() * 5), tBase);
    label = 'frame:older';
  } else if (fk < 0.72) {
    frame = frameFor(r, m.session ?? 'none', seqBase + 1, tBase - 1 - Math.floor(r.next() * 50));
    label = 'frame:time-regression';
  } else if (fk < 0.82) {
    frame = frameFor(r, pick(r, [...m.sessionsUsed, 'never-seen', 'evicted']), seqBase + 1, tBase + 1);
    label = `frame:other-session:${frame.sessionId}`;
  } else if (fk < 0.88) {
    frame = frameFor(r, m.session ?? 'none', seqBase + 1, tBase + 1);
    arrivedOn = Math.max(0, conn - 1);
    label = 'frame:old-connection';
  } else if (fk < 0.92) {
    frame = frameFor(r, m.session ?? 'none', seqBase + 1, tBase + 1, 'qnx');
    label = 'frame:wrong-source';
  } else {
    return {
      label: 'malformed',
      items: [{ kind: 'dropped', reason: 'bad', total: 0, connectionId: conn, receivedAtMs: m.now }],
      model: () => undefined,
    };
  }
  const accept =
    m.open && arrivedOn === m.conn && frame.source === 'mock' && m.session !== null && frame.sessionId === m.session && frame.seq > m.lastSeq && frame.tMs >= m.lastT;
  return {
    label: `${label}(s=${frame.sessionId},seq=${frame.seq},t=${frame.tMs},on#${arrivedOn})`,
    items: [{ kind: 'frame', frame, connectionId: arrivedOn, receivedAtMs: m.now }],
    expectAccept: accept ? frame : null,
    model: (x) => {
      if (!accept) return;
      Object.assign(x, { lastSeq: frame.seq, lastT: frame.tMs, accepted: { frame, conn: arrivedOn, at: x.now } });
    },
  };
}

function runSeed(seed: number, steps: number): void {
  const r = createPrng(seed);
  let s: DashboardState = initDashboardState('mock');
  const m: Model = { conn: 0, open: false, error: false, session: null, lastAuth: null, lastSeq: -Infinity, lastT: -Infinity, sessionsUsed: [], now: 0, accepted: null };
  let idn = 0;
  const newId = () => `sess-${seed}-${++idn}`;
  const trail: string[] = [];
  const acceptedFrames = new Set<TelemetryFrame>();
  for (let i = 0; i < steps; i++) {
    const step = nextStep(r, m, newId);
    trail.push(step.label);
    if (trail.length > 25) trail.shift();
    const before = s;
    step.model(m);
    if (step.items) s = dashboardReducer(s, { type: 'BATCH', items: step.items });
    if (step.health) s = dashboardReducer(s, { type: 'HEALTH_CHECK', nowMs: m.now, staleAfterMs: STALE_MS });
    try {
      // Lifecycle agrees with the reference model.
      expect({ conn: s.lifecycle.connectionId, open: s.lifecycle.open, session: s.lifecycle.sessionId }).toEqual({ conn: m.conn, open: m.open, session: m.session });
      if (step.expectAccept !== undefined) {
        if (step.expectAccept) {
          // I1: accepted only when authorized on the current connection.
          expect(s.latest).toBe(step.expectAccept);
          expect(s.lastValidAtMs).toBe(m.now);
          acceptedFrames.add(step.expectAccept);
        } else {
          // I3: a rejected frame changes neither state, history nor freshness.
          expect(s.latest).toBe(before.latest);
          expect(s.history).toBe(before.history);
          expect(s.lastValidAtMs).toBe(before.lastValidAtMs);
        }
      }
      // I2: LIVE only with a frame accepted on the current open connection, authorized session, within the limit.
      if (s.health === 'live') {
        expect(m.open).toBe(true);
        expect(m.accepted).not.toBeNull();
        expect(m.accepted?.conn).toBe(m.conn);
        expect(s.latest?.sessionId).toBe(m.session);
        expect(m.now - (s.lastValidAtMs ?? -Infinity)).toBeLessThanOrEqual(STALE_MS);
      }
      if (!m.open) expect(['disconnected', 'unavailable']).toContain(s.health);
      // I9: every displayed state comes from an accepted frame.
      if (s.latest) expect(acceptedFrames.has(s.latest)).toBe(true);
      // I8: bounded.
      expect(s.history.length).toBeLessThanOrEqual(600);
      expect(s.events.length).toBeLessThanOrEqual(200);
      expect(s.rejectionLogged.length).toBeLessThanOrEqual(6);
      expect(JSON.stringify(s.lifecycle).length).toBeLessThan(400);
    } catch (e) {
      throw new Error(`Lifecycle invariant failed: seed ${seed}, step ${i}\nRecent steps:\n  ${trail.join('\n  ')}\n${e instanceof Error ? e.message : String(e)}`, { cause: e });
    }
  }
}

describe('D02 reducer lifecycle model (seeded)', () => {
  it.each(Array.from({ length: 12 }, (_, i) => i * 50 + 1))('seed block starting at %i: 50 seeds x 400 steps', (start) => {
    for (let seed = start; seed < start + 50; seed++) runSeed(seed, 400);
  });
});
