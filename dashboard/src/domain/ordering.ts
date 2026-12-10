/**
 * Telemetry lifecycle and frame acceptance policy (PROVISIONAL, D02, DR14).
 *
 * The dashboard is an observer. An older or unauthorized frame must never
 * replace a newer one, because that could show NORMAL after the supervisor
 * reported SAFE STOP.
 *
 * Separation of concerns:
 * - Connection identity: `connectionId` strictly increases per adapter. Only
 *   the current, open connection can deliver acceptable frames.
 * - Session authorization: only an adapter lifecycle `session` event on the
 *   current open connection authorizes a producer session. A telemetry frame
 *   never authorizes a session, whatever its session id.
 * - Ordering: within the authorized session, `seq` must strictly increase and
 *   `tMs` must not decrease.
 *
 * No list of old session ids is kept. Nothing is accepted without an explicit
 * authorization, so old or evicted session ids can never be re-accepted
 * automatically, and memory is constant.
 *
 * The real QNX handshake that would produce `session` events is not agreed
 * yet; this module defines what the dashboard requires of it.
 */
import type { TelemetryFrame, TelemetrySource } from './telemetry';

export type SessionReason = 'initial' | 'reset' | 'restart';

export type LifecycleEvent =
  | { type: 'connecting'; connectionId: number }
  | { type: 'connected'; connectionId: number }
  | { type: 'session'; connectionId: number; sessionId: string; reason: SessionReason }
  | { type: 'disconnected'; connectionId: number; status: 'idle' | 'lost' | 'error' };

export const FRAME_REJECT_REASONS = [
  'obsolete-connection',
  'unauthorized-session',
  'source-mismatch',
  'duplicate',
  'out-of-order',
  'time-regression',
] as const;
export type FrameRejectReason = (typeof FRAME_REJECT_REASONS)[number];

/**
 * Connection phase (D03, DR14.13). A connection id moves idle/none ->
 * connecting -> open -> closed, in that order only. `closed` is terminal for
 * that id; a reconnection uses a strictly higher id.
 */
export type ConnectionPhase = 'idle' | 'connecting' | 'open' | 'closed';

export interface LifecycleState {
  /** Current (or most recent) connection id; 0 before the first connection. */
  connectionId: number;
  phase: ConnectionPhase;
  /** Authorized producer session on the current connection, or null. */
  sessionId: string | null;
  /** Last session authorized on any connection (for continuity on reconnect). */
  lastAuthorizedSessionId: string | null;
  lastSeq: number;
  lastTMs: number;
}

export function initLifecycle(): LifecycleState {
  return { connectionId: 0, phase: 'idle', sessionId: null, lastAuthorizedSessionId: null, lastSeq: -Infinity, lastTMs: -Infinity };
}

/** True when the current connection is OPEN. */
export function isOpen(s: Pick<LifecycleState, 'phase'>): boolean {
  return s.phase === 'open';
}

export const LIFECYCLE_REJECT_REASONS = ['stale-connection', 'not-connecting', 'not-open', 'already-closed', 'duplicate-session'] as const;
export type LifecycleRejectReason = (typeof LIFECYCLE_REJECT_REASONS)[number];

export type LifecycleOutcome =
  | { accepted: false; kind: 'ignored'; reason: LifecycleRejectReason }
  | { accepted: true; kind: 'connecting'; next: LifecycleState; previousConnectionId: number }
  | { accepted: true; kind: 'opened'; next: LifecycleState }
  | { accepted: true; kind: 'closed'; next: LifecycleState; status: 'idle' | 'lost' | 'error' }
  /** `continued`: same session as before; ordering and history continue. */
  | { accepted: true; kind: 'authorized'; next: LifecycleState; sessionId: string; reason: SessionReason; continued: boolean };

const reject = (reason: LifecycleRejectReason): LifecycleOutcome => ({ accepted: false, kind: 'ignored', reason });

/**
 * The single lifecycle transition decision (DR14.13, DR14.15). The reducer and
 * the provider's command registry both use it. Only these transitions are
 * accepted:
 * - connecting(id): id greater than every earlier id;
 * - connected(id): current id in phase connecting;
 * - session(id): current id in phase open, a session different from the current one;
 * - disconnected(id): current id in phase connecting or open.
 * Anything else (duplicate, delayed, older id, connected without connecting,
 * any event for a closed id) is rejected and must have no effect.
 */
export function applyLifecycle(s: LifecycleState, e: LifecycleEvent): LifecycleOutcome {
  switch (e.type) {
    case 'connecting':
      if (e.connectionId <= s.connectionId) return reject('stale-connection');
      return { accepted: true, kind: 'connecting', previousConnectionId: s.connectionId, next: { ...s, connectionId: e.connectionId, phase: 'connecting', sessionId: null } };
    case 'connected':
      if (e.connectionId !== s.connectionId) return reject('stale-connection');
      if (s.phase === 'closed') return reject('already-closed');
      if (s.phase !== 'connecting') return reject('not-connecting');
      return { accepted: true, kind: 'opened', next: { ...s, phase: 'open', sessionId: null } };
    case 'session': {
      if (e.connectionId !== s.connectionId) return reject('stale-connection');
      if (s.phase === 'closed') return reject('already-closed');
      if (s.phase !== 'open') return reject('not-open');
      if (e.sessionId === s.sessionId) return reject('duplicate-session');
      const continued = e.sessionId === s.lastAuthorizedSessionId && e.reason !== 'reset';
      const next: LifecycleState = continued
        ? { ...s, sessionId: e.sessionId }
        : { ...s, sessionId: e.sessionId, lastAuthorizedSessionId: e.sessionId, lastSeq: -Infinity, lastTMs: -Infinity };
      return { accepted: true, kind: 'authorized', next, sessionId: e.sessionId, reason: e.reason, continued };
    }
    case 'disconnected':
      if (e.connectionId !== s.connectionId) return reject('stale-connection');
      if (s.phase === 'closed') return reject('already-closed');
      if (s.phase !== 'connecting' && s.phase !== 'open') return reject('not-open');
      return { accepted: true, kind: 'closed', next: { ...s, phase: 'closed', sessionId: null }, status: e.status };
  }
}
export type FrameDecision = { accept: true; next: LifecycleState } | { accept: false; reason: FrameRejectReason };

/** Decides whether a frame that arrived on `connectionId` may update authoritative data. */
export function checkFrame(
  s: LifecycleState,
  frame: Pick<TelemetryFrame, 'sessionId' | 'seq' | 'tMs' | 'source'>,
  connectionId: number,
  source: TelemetrySource,
): FrameDecision {
  if (s.phase !== 'open' || connectionId !== s.connectionId) return { accept: false, reason: 'obsolete-connection' };
  if (frame.source !== source) return { accept: false, reason: 'source-mismatch' };
  if (s.sessionId === null || frame.sessionId !== s.sessionId) return { accept: false, reason: 'unauthorized-session' };
  if (frame.seq === s.lastSeq) return { accept: false, reason: 'duplicate' };
  if (frame.seq < s.lastSeq) return { accept: false, reason: 'out-of-order' };
  if (frame.tMs < s.lastTMs) return { accept: false, reason: 'time-regression' };
  return { accept: true, next: { ...s, lastSeq: frame.seq, lastTMs: frame.tMs } };
}
