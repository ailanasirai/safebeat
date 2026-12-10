// @vitest-environment node
/**
 * D02/D03 model-based lifecycle test for the reducer. Seeded random sequences
 * of lifecycle events (valid, duplicate, delayed, for older or never-started
 * ids, connected without connecting, disconnect during establishment),
 * session authorizations (new, same, previously used), valid / duplicate /
 * older / unauthorized / obsolete-connection / wrong-source / malformed
 * frames and clock advances with health checks.
 *
 * The reference model is written from the requirements (DR14.3, DR14.4,
 * DR14.13), with its own per-id phase table; it does not call the production
 * transition function. After every step it checks I1 to I3, I8, I9, I11
 * (closed ids never reopen) and I12 (ignored lifecycle events are inert).
 * A failure reports the seed and recent steps.
 */
import { describe, expect, it } from 'vitest';
import type { LifecycleEvent, SessionReason } from '@/domain/ordering';
import type { SupervisorState, TelemetryFrame } from '@/domain/telemetry';
import { createPrng, type Prng } from '@/simulation/prng';
import { dashboardReducer, initDashboardState, type DashboardState, type QueueItem } from '@/state/dashboardReducer';
import { makeFrame } from '../helpers/frames';

const STALE_MS = 500;
const STATES: SupervisorState[] = ['NORMAL', 'DEGRADED', 'SAFE_STOP', 'RECOVER'];
type Phase = 'connecting' | 'open' | 'closed';

interface Model {
  /** Phase of every connection id ever started (test-side only). */
  phases: Map<number, Phase>;
  /** Highest id started; the current connection. */
  cur: number;
  session: string | null;
  lastAuth: string | null;
  lastSeq: number;
  lastT: number;
  sessionsUsed: string[];
  now: number;
  accepted: { frame: TelemetryFrame; conn: number; at: number } | null;
}

const phaseOf = (m: Model, id: number): Phase | 'none' => m.phases.get(id) ?? 'none';
const isOpenNow = (m: Model) => phaseOf(m, m.cur) === 'open';

function pick<T>(r: Prng, xs: readonly T[]): T {
  const x = xs[Math.floor(r.next() * xs.length)];
  if (x === undefined) throw new Error('empty');
  return x;
}

/** DR14.13: is this lifecycle event a legal transition? Written from the spec, independently. */
function legal(m: Model, e: LifecycleEvent): boolean {
  const p = phaseOf(m, e.connectionId);
  switch (e.type) {
    case 'connecting':
      return e.connectionId > m.cur;
    case 'connected':
      return e.connectionId === m.cur && p === 'connecting';
    case 'session':
      return e.connectionId === m.cur && p === 'open' && e.sessionId !== m.session;
    case 'disconnected':
      return e.connectionId === m.cur && (p === 'connecting' || p === 'open');
  }
}

/** Applies a legal event to the model (DR14.4, DR14.13). */
function applyModel(m: Model, e: LifecycleEvent): void {
  switch (e.type) {
    case 'connecting':
      m.cur = e.connectionId;
      m.phases.set(e.connectionId, 'connecting');
      m.session = null;
      return;
    case 'connected':
      m.phases.set(e.connectionId, 'open');
      m.session = null;
      return;
    case 'session': {
      const continued = e.sessionId === m.lastAuth && e.reason !== 'reset';
      m.session = e.sessionId;
      if (!continued) Object.assign(m, { lastAuth: e.sessionId, lastSeq: -Infinity, lastT: -Infinity });
      if (!m.sessionsUsed.includes(e.sessionId)) m.sessionsUsed.push(e.sessionId);
      return;
    }
    case 'disconnected':
      m.phases.set(e.connectionId, 'closed');
      m.session = null;
  }
}

function frameFor(r: Prng, session: string, seq: number, tMs: number, source: 'mock' | 'qnx' = 'mock'): TelemetryFrame {
  return makeFrame({ sessionId: session, seq, tMs, source, supervisor: { state: pick(r, STATES), sinceMs: 0, reason: null, activeRule: null } });
}

type Step =
  | { label: string; kind: 'lifecycle'; event: LifecycleEvent }
  | { label: string; kind: 'frame'; item: QueueItem; frame: TelemetryFrame; arrivedOn: number }
  | { label: string; kind: 'dropped'; item: QueueItem }
  | { label: string; kind: 'tick'; dt: number };

function lifecycleStep(r: Prng, m: Model, newId: () => string): LifecycleEvent {
  const roll = r.next();
  const cur = m.cur;
  // Mostly well-formed progress, plus a broad mix of illegal / delayed / duplicate events.
  if (roll < 0.18) return { type: 'connecting', connectionId: cur + 1 };
  if (roll < 0.34) return { type: 'connected', connectionId: cur };
  if (roll < 0.48) {
    const k = r.next();
    const sessionId = k < 0.45 ? newId() : k < 0.75 && m.lastAuth ? m.lastAuth : pick(r, m.sessionsUsed.length ? m.sessionsUsed : ['x']);
    return { type: 'session', connectionId: cur, sessionId, reason: pick(r, ['initial', 'restart', 'reset'] as SessionReason[]) };
  }
  if (roll < 0.58) return { type: 'disconnected', connectionId: cur, status: pick(r, ['lost', 'idle', 'error'] as const) };
  // Delayed or out-of-range ids: older, never-started (cur + 2), or the current (possibly closed) one.
  const id = pick(r, [Math.max(0, cur - 1), Math.max(0, cur - 2), cur, cur + 2]);
  const type = pick(r, ['connecting', 'connected', 'session', 'disconnected'] as const);
  if (type === 'session') return { type, connectionId: id, sessionId: pick(r, ['evil', m.session ?? 'x', m.lastAuth ?? 'y']), reason: 'restart' };
  if (type === 'disconnected') return { type, connectionId: id, status: 'lost' };
  return { type, connectionId: id };
}

function nextStep(r: Prng, m: Model, newId: () => string): Step {
  const roll = r.next();
  if (roll < 0.3) {
    const event = lifecycleStep(r, m, newId);
    return { label: `${event.type}#${event.connectionId}${event.type === 'session' ? ':' + event.sessionId : ''}`, kind: 'lifecycle', event };
  }
  if (roll < 0.45) {
    const dt = Math.floor(r.next() * 400);
    return { label: `tick+${dt}`, kind: 'tick', dt };
  }
  const fk = r.next();
  const seqBase = Number.isFinite(m.lastSeq) ? m.lastSeq : 0;
  const tBase = Number.isFinite(m.lastT) ? m.lastT : 0;
  const sess = m.session ?? 'none';
  let frame: TelemetryFrame;
  let arrivedOn = m.cur;
  let label: string;
  if (fk < 0.45) [frame, label] = [frameFor(r, sess, seqBase + 1 + Math.floor(r.next() * 3), tBase + Math.floor(r.next() * 100)), 'frame:next'];
  else if (fk < 0.55) [frame, label] = [frameFor(r, sess, seqBase, tBase), 'frame:duplicate'];
  else if (fk < 0.65) [frame, label] = [frameFor(r, sess, seqBase - 1 - Math.floor(r.next() * 5), tBase), 'frame:older'];
  else if (fk < 0.72) [frame, label] = [frameFor(r, sess, seqBase + 1, tBase - 1 - Math.floor(r.next() * 50)), 'frame:time-regression'];
  else if (fk < 0.8) [frame, label] = [frameFor(r, pick(r, [...m.sessionsUsed, 'never-seen', 'evicted']), seqBase + 1, tBase + 1), 'frame:other-session'];
  else if (fk < 0.87) {
    frame = frameFor(r, sess, seqBase + 1, tBase + 1);
    arrivedOn = Math.max(0, m.cur - 1 - Math.floor(r.next() * 2));
    label = 'frame:old-connection';
  } else if (fk < 0.91) [frame, label] = [frameFor(r, sess, seqBase + 1, tBase + 1, 'qnx'), 'frame:wrong-source'];
  else return { label: 'malformed', kind: 'dropped', item: { kind: 'dropped', reason: 'bad', total: 0, connectionId: m.cur, receivedAtMs: m.now } };
  return {
    label: `${label}(s=${frame.sessionId},seq=${frame.seq},t=${frame.tMs},on#${arrivedOn})`,
    kind: 'frame',
    frame,
    arrivedOn,
    item: { kind: 'frame', frame, connectionId: arrivedOn, receivedAtMs: m.now },
  };
}

function withoutCounter(s: DashboardState) {
  return { ...s, ignoredLifecycleEvents: 0 };
}

function runSeed(seed: number, steps: number): { ignored: number; closedAttempts: number } {
  const r = createPrng(seed);
  let s: DashboardState = initDashboardState('mock');
  const m: Model = { phases: new Map(), cur: 0, session: null, lastAuth: null, lastSeq: -Infinity, lastT: -Infinity, sessionsUsed: [], now: 0, accepted: null };
  let idn = 0;
  const newId = () => `sess-${seed}-${++idn}`;
  const trail: string[] = [];
  const acceptedFrames = new Set<TelemetryFrame>();
  let ignored = 0;
  let closedAttempts = 0;
  for (let i = 0; i < steps; i++) {
    const step = nextStep(r, m, newId);
    trail.push(step.label);
    if (trail.length > 25) trail.shift();
    const before = s;
    let expectAccept: TelemetryFrame | null | undefined;
    let lifecycleLegal: boolean | undefined;
    switch (step.kind) {
      case 'lifecycle':
        lifecycleLegal = legal(m, step.event);
        if (!lifecycleLegal && phaseOf(m, step.event.connectionId) === 'closed') closedAttempts++;
        if (lifecycleLegal) applyModel(m, step.event);
        else ignored++;
        s = dashboardReducer(s, { type: 'BATCH', items: [{ kind: 'lifecycle', event: step.event }] });
        break;
      case 'frame': {
        const f = step.frame;
        const ok = isOpenNow(m) && step.arrivedOn === m.cur && f.source === 'mock' && m.session !== null && f.sessionId === m.session && f.seq > m.lastSeq && f.tMs >= m.lastT;
        expectAccept = ok ? f : null;
        if (ok) Object.assign(m, { lastSeq: f.seq, lastT: f.tMs, accepted: { frame: f, conn: step.arrivedOn, at: m.now } });
        s = dashboardReducer(s, { type: 'BATCH', items: [step.item] });
        break;
      }
      case 'dropped':
        s = dashboardReducer(s, { type: 'BATCH', items: [step.item] });
        break;
      case 'tick':
        m.now += step.dt;
        s = dashboardReducer(s, { type: 'HEALTH_CHECK', nowMs: m.now, staleAfterMs: STALE_MS });
        break;
    }
    try {
      const curPhase = phaseOf(m, m.cur);
      expect({ conn: s.lifecycle.connectionId, phase: s.lifecycle.phase, session: s.lifecycle.sessionId }).toEqual({
        conn: m.cur,
        phase: curPhase === 'none' ? 'idle' : curPhase,
        session: m.session,
      });
      // I11: a closed id is never active again.
      if (phaseOf(m, s.lifecycle.connectionId) === 'closed') expect(s.lifecycle.phase).toBe('closed');
      // I12: ignored lifecycle events are inert apart from the diagnostic counter.
      if (lifecycleLegal === false) {
        expect(withoutCounter(s)).toEqual(withoutCounter(before));
        expect(s.latest).toBe(before.latest);
        expect(s.history).toBe(before.history);
        expect(s.ignoredLifecycleEvents).toBe(before.ignoredLifecycleEvents + 1);
      }
      if (expectAccept !== undefined) {
        if (expectAccept) {
          expect(s.latest).toBe(expectAccept); // I1
          expect(s.lastValidAtMs).toBe(m.now);
          acceptedFrames.add(expectAccept);
        } else {
          expect(s.latest).toBe(before.latest); // I3
          expect(s.history).toBe(before.history);
          expect(s.lastValidAtMs).toBe(before.lastValidAtMs);
        }
      }
      // I2: LIVE only from a frame accepted on the current open connection, authorized session, within the limit.
      if (s.health === 'live') {
        expect(isOpenNow(m)).toBe(true);
        expect(m.accepted?.conn).toBe(m.cur);
        expect(s.latest?.sessionId).toBe(m.session);
        expect(m.now - (s.lastValidAtMs ?? -Infinity)).toBeLessThanOrEqual(STALE_MS);
      }
      if (!isOpenNow(m)) expect(['disconnected', 'unavailable']).toContain(s.health);
      if (s.latest) expect(acceptedFrames.has(s.latest)).toBe(true); // I9
      // I8: bounded.
      expect(s.history.length).toBeLessThanOrEqual(600);
      expect(s.events.length).toBeLessThanOrEqual(200);
      expect(s.rejectionLogged.length).toBeLessThanOrEqual(6);
      expect(Object.keys(s.lifecycle)).toHaveLength(6);
    } catch (e) {
      throw new Error(`Lifecycle invariant failed: seed ${seed}, step ${i}\nRecent steps:\n  ${trail.join('\n  ')}\n${e instanceof Error ? e.message : String(e)}`, { cause: e });
    }
  }
  return { ignored, closedAttempts };
}

describe('D02/D03 reducer lifecycle model (seeded)', () => {
  it.each(Array.from({ length: 12 }, (_, i) => i * 50 + 1))('seed block starting at %i: 50 seeds x 400 steps', (start) => {
    let ignored = 0;
    let closedAttempts = 0;
    for (let seed = start; seed < start + 50; seed++) {
      const r = runSeed(seed, 400);
      ignored += r.ignored;
      closedAttempts += r.closedAttempts;
    }
    // The generator must actually exercise illegal and closed-connection events.
    expect(ignored).toBeGreaterThan(1000);
    expect(closedAttempts).toBeGreaterThan(100);
  });
});
