/**
 * Telemetry frame ordering policy (PROVISIONAL, part of the schemaVersion 0 contract).
 *
 * The dashboard is an observer. It must never let an older frame replace a
 * newer one, because that could show NORMAL after the supervisor reported
 * SAFE STOP.
 *
 * Policy:
 * 1. Ordering is per stream. A stream is (source, sessionId). The UI shows
 *    one source at a time, so the stream key is effectively the session id.
 * 2. Within a session a frame is accepted only if seq is strictly greater
 *    than the last accepted seq AND tMs is not lower than the last accepted
 *    tMs. Equal seq means duplicate. Lower seq means out of order. Higher
 *    seq with lower tMs is inconsistent (time regression).
 * 3. A frame with a session id that was never seen starts a new session.
 *    It is accepted with any seq and tMs, and the previous session is retired.
 * 4. Frames from a retired session are always rejected (late delivery after
 *    a reset or producer restart).
 * 5. An intentional reset retires the current session (retireSession). The
 *    producer must then send a new session id. This is how timestamp and seq
 *    resets are handled explicitly.
 * 6. A transport reconnect does not change ordering. If the producer kept
 *    its session, frames continue to be ordered against it. If the producer
 *    restarted, it must use a new session id, so its frames are never
 *    permanently rejected.
 *
 * The retired list is bounded (MAX_RETIRED_SESSIONS, oldest dropped first).
 */
import type { TelemetryFrame } from './telemetry';

export const FRAME_REJECT_REASONS = ['duplicate', 'out-of-order', 'time-regression', 'retired-session'] as const;
export type FrameRejectReason = (typeof FRAME_REJECT_REASONS)[number];

export const MAX_RETIRED_SESSIONS = 32;

export interface FrameOrderState {
  sessionId: string | null;
  lastSeq: number;
  lastTMs: number;
  /** Most recent last. Bounded. */
  retired: readonly string[];
}

export type OrderDecision =
  | { accept: true; next: FrameOrderState; newSession: boolean }
  | { accept: false; reason: FrameRejectReason };

export function initFrameOrder(): FrameOrderState {
  return { sessionId: null, lastSeq: -Infinity, lastTMs: -Infinity, retired: [] };
}

function retire(retired: readonly string[], id: string): string[] {
  const next = retired.filter((r) => r !== id).concat(id);
  return next.length > MAX_RETIRED_SESSIONS ? next.slice(next.length - MAX_RETIRED_SESSIONS) : next;
}

export function checkFrameOrder(state: FrameOrderState, frame: Pick<TelemetryFrame, 'sessionId' | 'seq' | 'tMs'>): OrderDecision {
  if (state.retired.includes(frame.sessionId)) return { accept: false, reason: 'retired-session' };
  if (state.sessionId !== frame.sessionId) {
    const retired = state.sessionId === null ? state.retired : retire(state.retired, state.sessionId);
    return {
      accept: true,
      newSession: state.sessionId !== null,
      next: { sessionId: frame.sessionId, lastSeq: frame.seq, lastTMs: frame.tMs, retired },
    };
  }
  if (frame.seq === state.lastSeq) return { accept: false, reason: 'duplicate' };
  if (frame.seq < state.lastSeq) return { accept: false, reason: 'out-of-order' };
  if (frame.tMs < state.lastTMs) return { accept: false, reason: 'time-regression' };
  return { accept: true, newSession: false, next: { ...state, lastSeq: frame.seq, lastTMs: frame.tMs } };
}

/** Explicit reset: the current session is retired and the next frame must come from a new session. */
export function retireSession(state: FrameOrderState): FrameOrderState {
  if (state.sessionId === null) return state;
  return { sessionId: null, lastSeq: -Infinity, lastTMs: -Infinity, retired: retire(state.retired, state.sessionId) };
}
