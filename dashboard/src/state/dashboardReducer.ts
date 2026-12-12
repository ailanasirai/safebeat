import { CHART_REFRESH_INTERVAL_MS, EVENT_CAPACITY, HISTORY_CAPACITY } from '@/domain/constants';
import {
  applyLifecycle,
  checkFrame,
  FRAME_REJECT_REASONS,
  initLifecycle,
  isOpen,
  type FrameRejectReason,
  type LifecycleEvent,
  type LifecycleState,
} from '@/domain/ordering';
import type { ConnectionStatus, DashboardCommand, SafetyEvent, Severity, TelemetryFrame, TelemetrySource } from '@/domain/telemetry';
import { assertNever } from '@/domain/assertNever';
import { appendBounded, prependBounded } from './appendBounded';

export interface HistorySample {
  tMs: number;
  safebeatPeriodMs: number | null;
  naivePeriodMs: number | null;
  aiLatencyMs: number | null;
  heartRateBpm: number;
  spo2Pct: number;
}

/**
 * Telemetry health, kept separate from connection status and from the reported supervisor state:
 * - live: the link is open and a frame of the authorized session was accepted on the
 *   current connection within the freshness limit.
 * - stale: open, earlier values exist, but nothing fresh on this connection/session.
 * - invalid: open, but only malformed frames arrived since the last accepted one.
 * - no-data: open, and nothing has been accepted yet.
 * - disconnected: link idle, connecting or lost.
 * - unavailable: the telemetry source reported an error.
 * Only `live` means the displayed supervisor state is current. The dashboard
 * never synthesises a supervisor state.
 */
export type TelemetryHealth = 'live' | 'stale' | 'invalid' | 'no-data' | 'disconnected' | 'unavailable';

export type CommandOutcomeKind = 'accepted' | 'rejected' | 'timed-out' | 'unknown';

/**
 * Items in the ordered telemetry queue. `connectionId` is the adapter
 * connection the item arrived on; `receivedAtMs` comes from the provider's
 * monotonic clock.
 */
export type QueueItem =
  | { kind: 'frame'; frame: TelemetryFrame; connectionId: number; receivedAtMs: number }
  | { kind: 'event'; event: SafetyEvent; connectionId: number }
  | { kind: 'dropped'; reason: string; total: number; connectionId: number; receivedAtMs: number }
  | { kind: 'lifecycle'; event: LifecycleEvent };

interface Coalesce {
  key: string;
  base: string;
  count: number;
  eventId: string;
}

export interface DashboardState {
  source: TelemetrySource;
  /** Link status, derived from lifecycle events. */
  status: ConnectionStatus;
  health: TelemetryHealth;
  /** Connection and session authorization (domain/ordering.ts). */
  lifecycle: LifecycleState;
  /** Latest accepted frame. When health is not 'live' it is historical. */
  latest: TelemetryFrame | null;
  /** Provider clock time when `latest` was accepted. */
  lastValidAtMs: number | null;
  /** Connection on which `latest` was accepted. Freshness only counts on that connection. */
  acceptedConnectionId: number | null;
  /** Malformed frames on the current connection since the last accepted frame. */
  invalidSinceValid: number;
  history: HistorySample[];
  /** Copy of `history` refreshed at most every CHART_REFRESH_INTERVAL_MS. */
  chartHistory: HistorySample[];
  chartUpdatedAtMs: number | null;
  /** Newest first. */
  events: SafetyEvent[];
  /** Malformed frames (failed validation), as counted by the adapter. */
  droppedFrames: number;
  /** Well-formed frames rejected by the lifecycle policy, by reason. */
  rejectedFrames: Record<FrameRejectReason, number>;
  /** Reject reasons already logged since the last connection or authorization. */
  rejectionLogged: FrameRejectReason[];
  /** Keys of commands awaiting acknowledgement. */
  pending: string[];
  lastError: string | null;
  /** Diagnostic count of rejected lifecycle events (DR14.14). */
  ignoredLifecycleEvents: number;
  localEventCounter: number;
  coalesce: Coalesce | null;
}

export type DashboardAction =
  | { type: 'BATCH'; items: readonly QueueItem[] }
  /** A new provider binding (mount or adapter replacement): lifecycle starts over. */
  | { type: 'BIND'; source: TelemetrySource }
  | { type: 'HEALTH_CHECK'; nowMs: number; staleAfterMs: number }
  | { type: 'COMMAND_PENDING'; requestId: string; key: string }
  | { type: 'COMMAND_DONE'; requestId: string; key: string; label: string; outcome: CommandOutcomeKind; reason?: string; timeoutMs?: number }
  | { type: 'COMMAND_LATE'; requestId: string; key: string; label: string; recorded: CommandOutcomeKind };

export function commandKey(cmd: DashboardCommand): string {
  return cmd.type === 'INJECT_FAULT' ? `${cmd.type}:${cmd.fault}` : cmd.type;
}

const zeroRejected = (): Record<FrameRejectReason, number> =>
  Object.fromEntries(FRAME_REJECT_REASONS.map((r) => [r, 0])) as Record<FrameRejectReason, number>;

export function initDashboardState(source: TelemetrySource): DashboardState {
  return {
    source,
    status: 'idle',
    health: 'disconnected',
    lifecycle: initLifecycle(),
    latest: null,
    lastValidAtMs: null,
    acceptedConnectionId: null,
    invalidSinceValid: 0,
    history: [],
    chartHistory: [],
    chartUpdatedAtMs: null,
    events: [],
    droppedFrames: 0,
    rejectedFrames: zeroRejected(),
    rejectionLogged: [],
    pending: [],
    lastError: null,
    ignoredLifecycleEvents: 0,
    localEventCounter: 0,
    coalesce: null,
  };
}

function toSample(f: TelemetryFrame): HistorySample {
  return {
    tMs: f.tMs,
    safebeatPeriodMs: f.safebeat.loop.controlLoopPeriodMs,
    naivePeriodMs: f.naive.loop.controlLoopPeriodMs,
    aiLatencyMs: f.ai.responseLatencyMs,
    heartRateBpm: f.vitals.heartRateBpm,
    spo2Pct: f.vitals.spo2Pct,
  };
}

type HealthInputs = Pick<DashboardState, 'status' | 'lifecycle' | 'latest' | 'lastValidAtMs' | 'acceptedConnectionId' | 'invalidSinceValid'>;

/** True when `latest` belongs to the authorized session and the current open connection. */
export function isCurrent(s: HealthInputs): boolean {
  return (
    isOpen(s.lifecycle) &&
    s.latest !== null &&
    s.lifecycle.sessionId !== null &&
    s.latest.sessionId === s.lifecycle.sessionId &&
    s.acceptedConnectionId === s.lifecycle.connectionId
  );
}

/** Health from lifecycle, data and time. Pure. */
export function deriveHealth(s: HealthInputs, nowMs: number, staleAfterMs: number): TelemetryHealth {
  if (s.status === 'error') return 'unavailable';
  if (!isOpen(s.lifecycle)) return 'disconnected';
  if (isCurrent(s) && s.lastValidAtMs !== null && nowMs - s.lastValidAtMs <= staleAfterMs) return 'live';
  if (s.invalidSinceValid > 0) return 'invalid';
  return s.latest === null ? 'no-data' : 'stale';
}

/** Health right after a lifecycle change, before any new frame (no time needed: never live). */
function healthWithoutFreshFrame(s: HealthInputs): TelemetryHealth {
  if (s.status === 'error') return 'unavailable';
  if (!isOpen(s.lifecycle)) return 'disconnected';
  if (s.invalidSinceValid > 0) return 'invalid';
  return s.latest === null ? 'no-data' : 'stale';
}

const REJECT_TEXT: Record<FrameRejectReason, string> = {
  'obsolete-connection': 'frame from a closed or earlier connection',
  'unauthorized-session': 'frame from a session that is not authorized',
  'source-mismatch': 'frame whose source does not match the adapter',
  duplicate: 'duplicate frame (same seq)',
  'out-of-order': 'out-of-order frame (older seq)',
  'time-regression': 'frame with time running backwards',
};

/**
 * Adds a local event. Identical consecutive messages with the same coalesce
 * key update the newest entry with a repeat count instead of adding entries.
 */
function addLocalEvent(state: DashboardState, severity: Severity, message: string, coalesceKey: string | null, tMs: number): DashboardState {
  const c = state.coalesce;
  const head = state.events[0];
  if (coalesceKey && c && c.key === coalesceKey && c.base === message && head && head.id === c.eventId) {
    const count = c.count + 1;
    const updated: SafetyEvent = { ...head, tMs, message: `${message} (×${count})` };
    return { ...state, events: [updated, ...state.events.slice(1)], coalesce: { ...c, count } };
  }
  const n = state.localEventCounter + 1;
  const ev: SafetyEvent = { id: `local-${n}`, tMs, severity, source: 'adapter', message };
  return {
    ...state,
    events: prependBounded(state.events, [ev], EVENT_CAPACITY),
    localEventCounter: n,
    coalesce: coalesceKey ? { key: coalesceKey, base: message, count: 1, eventId: ev.id } : null,
  };
}

/**
 * Charts refresh inside a flush when at least 90% of CHART_REFRESH_INTERVAL_MS
 * has passed (the 10% absorbs timer jitter), so urgent flushes never refresh them
 * faster than the budget. The health timer refreshes charts only after
 * frames have stopped arriving, so the final samples still get drawn.
 */
function maybeRefreshChart(state: DashboardState, nowMs: number | null, minGapMs: number): DashboardState {
  if (state.chartHistory === state.history) return state;
  const due = state.chartUpdatedAtMs === null || nowMs === null || nowMs - state.chartUpdatedAtMs >= minGapMs;
  return due ? { ...state, chartHistory: state.history, chartUpdatedAtMs: nowMs } : state;
}
const CHART_MIN_GAP_MS = CHART_REFRESH_INTERVAL_MS * 0.9;
const CHART_IDLE_REFRESH_MS = CHART_REFRESH_INTERVAL_MS * 2;

const tOf = (s: DashboardState) => s.latest?.tMs ?? 0;

function applyLifecycleItem(state: DashboardState, e: LifecycleEvent): DashboardState {
  const out = applyLifecycle(state.lifecycle, e);
  switch (out.kind) {
    case 'ignored':
      // Rejected lifecycle events are inert apart from this bounded diagnostic counter (DR14.14).
      return { ...state, ignoredLifecycleEvents: Math.min(state.ignoredLifecycleEvents + 1, Number.MAX_SAFE_INTEGER) };
    case 'connecting': {
      const s = { ...state, lifecycle: out.next, status: 'connecting' as const };
      return { ...s, health: healthWithoutFreshFrame(s) };
    }
    case 'opened': {
      let s: DashboardState = { ...state, lifecycle: out.next, status: 'connected', invalidSinceValid: 0, rejectionLogged: [] };
      s = { ...s, health: healthWithoutFreshFrame(s) };
      return addLocalEvent(s, 'info', 'Telemetry connected', null, tOf(s));
    }
    case 'closed': {
      let s: DashboardState = { ...state, lifecycle: out.next, status: out.status };
      s = { ...s, health: healthWithoutFreshFrame(s) };
      if (out.status === 'lost') return addLocalEvent(s, 'critical', 'Telemetry connection lost', null, tOf(s));
      if (out.status === 'error') return addLocalEvent(s, 'critical', 'Telemetry source unavailable', null, tOf(s));
      return s;
    }
    case 'authorized': {
      let s: DashboardState = { ...state, lifecycle: out.next, rejectionLogged: [] };
      if (out.continued) {
        s = { ...s, health: healthWithoutFreshFrame(s) };
        return addLocalEvent(s, 'info', `Telemetry session ${out.sessionId} resumed on connection ${e.connectionId}`, null, tOf(s));
      }
      // New session: its timing history starts over. An operator reset also starts a new event log.
      s = { ...s, history: [], chartHistory: [], chartUpdatedAtMs: null, coalesce: null, events: out.reason === 'reset' ? [] : s.events };
      s = { ...s, health: healthWithoutFreshFrame(s) };
      return addLocalEvent(s, 'info', `Telemetry session ${out.sessionId} authorized (${out.reason}); timing history restarted`, null, 0);
    }
    default:
      return assertNever(out);
  }
}

function applyBatch(state: DashboardState, items: readonly QueueItem[]): DashboardState {
  let s = state;
  let samples: HistorySample[] = [];
  let lastReceived: number | null = null;

  const flushSamples = () => {
    if (samples.length) s = { ...s, history: appendBounded(s.history, samples, HISTORY_CAPACITY) };
    samples = [];
  };

  for (const item of items) {
    switch (item.kind) {
      case 'lifecycle':
        flushSamples();
        s = applyLifecycleItem(s, item.event);
        break;
      case 'frame': {
        const decision = checkFrame(s.lifecycle, item.frame, item.connectionId, s.source);
        if (!decision.accept) {
          const reason = decision.reason;
          s = { ...s, rejectedFrames: { ...s.rejectedFrames, [reason]: s.rejectedFrames[reason] + 1 } };
          if (!s.rejectionLogged.includes(reason)) {
            s = { ...s, rejectionLogged: [...s.rejectionLogged, reason] };
            s = addLocalEvent(s, 'warning', `Rejected ${REJECT_TEXT[reason]}: seq ${item.frame.seq}, session ${item.frame.sessionId}. Further ones are counted, not logged.`, null, tOf(s));
          }
          break;
        }
        lastReceived = item.receivedAtMs;
        s = {
          ...s,
          lifecycle: decision.next,
          latest: item.frame,
          lastValidAtMs: item.receivedAtMs,
          acceptedConnectionId: item.connectionId,
          invalidSinceValid: 0,
          health: s.status === 'connected' ? 'live' : s.health,
        };
        samples.push(toSample(item.frame));
        break;
      }
      case 'event':
        // Events from an earlier connection cannot alter the current lifecycle.
        if (item.connectionId < s.lifecycle.connectionId) break;
        flushSamples();
        s = { ...s, events: prependBounded(s.events, [item.event], EVENT_CAPACITY), coalesce: null };
        break;
      case 'dropped': {
        s = { ...s, droppedFrames: Math.max(s.droppedFrames, item.total) };
        if (!isOpen(s.lifecycle) || item.connectionId !== s.lifecycle.connectionId) break;
        lastReceived = item.receivedAtMs;
        s = { ...s, invalidSinceValid: s.invalidSinceValid + 1 };
        s = addLocalEvent(s, 'warning', `Invalid telemetry frame dropped (${item.reason})`, 'dropped', tOf(s));
        break;
      }
      default:
        assertNever(item);
    }
  }
  flushSamples();
  // Only batches that delivered frame data refresh the chart; lifecycle-only batches (and ignored
  // events in particular) must not (DR14.14). The health timer covers idle refreshes.
  return lastReceived === null ? s : maybeRefreshChart(s, lastReceived, CHART_MIN_GAP_MS);
}

export function dashboardReducer(state: DashboardState, action: DashboardAction): DashboardState {
  switch (action.type) {
    case 'BATCH':
      return action.items.length === 0 ? state : applyBatch(state, action.items);
    case 'BIND': {
      // Keep earlier values as historical; the new binding has no connection or session yet.
      const s: DashboardState = { ...state, source: action.source, lifecycle: initLifecycle(), status: 'idle', pending: [], invalidSinceValid: 0, rejectionLogged: [] };
      return { ...s, health: healthWithoutFreshFrame(s) };
    }
    case 'HEALTH_CHECK': {
      const health = deriveHealth(state, action.nowMs, action.staleAfterMs);
      const refreshed = maybeRefreshChart(state, action.nowMs, CHART_IDLE_REFRESH_MS);
      return health === state.health ? refreshed : { ...refreshed, health };
    }
    case 'COMMAND_PENDING':
      return state.pending.includes(action.key) ? state : { ...state, pending: [...state.pending, action.key], lastError: null };
    case 'COMMAND_DONE': {
      const pending = state.pending.filter((k) => k !== action.key);
      const base = { ...state, pending };
      switch (action.outcome) {
        case 'accepted':
          return base;
        case 'rejected': {
          const message = `${action.label} failed: ${action.reason ?? 'rejected'}`;
          return { ...addLocalEvent(base, 'warning', message, `cmd:${action.key}`, tOf(state)), lastError: message };
        }
        case 'timed-out': {
          const secs = ((action.timeoutMs ?? 0) / 1000).toFixed(1);
          const message = `${action.label}: no acknowledgement within ${secs} s. Outcome unknown; not retried.`;
          return { ...addLocalEvent(base, 'warning', message, `cmd:${action.key}`, tOf(state)), lastError: message };
        }
        case 'unknown': {
          const message = `${action.label}: outcome unknown (${action.reason ?? 'no acknowledgement'}). Not retried.`;
          return { ...addLocalEvent(base, 'warning', message, `cmd:${action.key}`, tOf(state)), lastError: message };
        }
        default:
          return assertNever(action.outcome);
      }
    }
    case 'COMMAND_LATE':
      return addLocalEvent(state, 'info', `Late acknowledgement for ${action.label} ignored (already recorded as ${action.recorded})`, `late:${action.key}`, tOf(state));
    default:
      return assertNever(action);
  }
}
