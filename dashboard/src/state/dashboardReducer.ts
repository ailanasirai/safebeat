import { CHART_REFRESH_INTERVAL_MS, EVENT_CAPACITY, HISTORY_CAPACITY } from '@/domain/constants';
import { checkFrameOrder, FRAME_REJECT_REASONS, initFrameOrder, retireSession, type FrameOrderState, type FrameRejectReason } from '@/domain/ordering';
import type {
  CommandResult,
  ConnectionStatus,
  DashboardCommand,
  SafetyEvent,
  Severity,
  TelemetryFrame,
  TelemetrySource,
} from '@/domain/telemetry';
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
 * - live: connected, and a valid in-order frame arrived within the freshness limit.
 * - stale: connected, but no accepted frame within the limit (silence or only rejected replays).
 * - invalid: connected, but only malformed frames arrived within the limit.
 * - no-data: connected, and no frame has been accepted yet.
 * - disconnected: link idle, connecting or lost.
 * - unavailable: the telemetry source reported an error.
 * Only `live` means the displayed supervisor state is current. In every other
 * case the last reported values are historical. The dashboard never
 * synthesises a supervisor state.
 */
export type TelemetryHealth = 'live' | 'stale' | 'invalid' | 'no-data' | 'disconnected' | 'unavailable';

/** `receivedAtMs` comes from the provider's monotonic clock when the item arrived. */
export type QueueItem =
  | { kind: 'frame'; frame: TelemetryFrame; receivedAtMs?: number }
  | { kind: 'event'; event: SafetyEvent }
  | { kind: 'dropped'; reason: string; total: number; receivedAtMs?: number };

interface Coalesce {
  key: string;
  base: string;
  count: number;
  eventId: string;
}

export interface DashboardState {
  source: TelemetrySource;
  status: ConnectionStatus;
  health: TelemetryHealth;
  /** Latest accepted frame. When health is not 'live' it is historical. */
  latest: TelemetryFrame | null;
  /** Provider clock time when `latest` was accepted. */
  lastValidAtMs: number | null;
  /** Malformed frames received since the last accepted frame. */
  invalidSinceValid: number;
  history: HistorySample[];
  /** Copy of `history` refreshed at most every CHART_REFRESH_INTERVAL_MS (SB-005). */
  chartHistory: HistorySample[];
  chartUpdatedAtMs: number | null;
  /** Newest first. */
  events: SafetyEvent[];
  /** Malformed frames (failed validation), as counted by the adapter. */
  droppedFrames: number;
  /** Well-formed frames rejected by the ordering policy, by reason. */
  rejectedFrames: Record<FrameRejectReason, number>;
  order: FrameOrderState;
  /** Reject reasons already logged in this session (first occurrence only). */
  rejectionLogged: FrameRejectReason[];
  pending: string[];
  lastError: string | null;
  localEventCounter: number;
  coalesce: Coalesce | null;
}

export type DashboardAction =
  | { type: 'BATCH'; items: QueueItem[] }
  | { type: 'STATUS'; status: ConnectionStatus }
  | { type: 'HEALTH_CHECK'; nowMs: number; staleAfterMs: number }
  | { type: 'COMMAND_PENDING'; key: string }
  | { type: 'COMMAND_DONE'; key: string; label: string; result: CommandResult }
  | { type: 'RESET' };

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
    latest: null,
    lastValidAtMs: null,
    invalidSinceValid: 0,
    history: [],
    chartHistory: [],
    chartUpdatedAtMs: null,
    events: [],
    droppedFrames: 0,
    rejectedFrames: zeroRejected(),
    order: initFrameOrder(),
    rejectionLogged: [],
    pending: [],
    lastError: null,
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

/** Health from status, data and time. Pure. */
export function deriveHealth(s: Pick<DashboardState, 'status' | 'latest' | 'lastValidAtMs' | 'invalidSinceValid'>, nowMs: number, staleAfterMs: number): TelemetryHealth {
  if (s.status === 'error') return 'unavailable';
  if (s.status !== 'connected') return 'disconnected';
  if (!s.latest) return s.invalidSinceValid > 0 ? 'invalid' : 'no-data';
  if (s.lastValidAtMs === null || nowMs - s.lastValidAtMs > staleAfterMs) return s.invalidSinceValid > 0 ? 'invalid' : 'stale';
  return 'live';
}

/** Statuses for which a just-connected link is historical until fresh data arrives. */
function healthForStatus(status: ConnectionStatus, hasData: boolean): TelemetryHealth {
  if (status === 'error') return 'unavailable';
  if (status !== 'connected') return 'disconnected';
  return hasData ? 'stale' : 'no-data';
}

const REJECT_TEXT: Record<FrameRejectReason, string> = {
  duplicate: 'duplicate frame (same seq)',
  'out-of-order': 'out-of-order frame (older seq)',
  'time-regression': 'frame with time running backwards',
  'retired-session': 'frame from an ended telemetry session',
};

/**
 * Adds a local event. Identical consecutive messages with the same coalesce
 * key update the newest entry with a repeat count instead of adding entries
 * (SB-006: no flooding).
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

const STATUS_MESSAGE: Partial<Record<ConnectionStatus, [Severity, string]>> = {
  connected: ['info', 'Telemetry connected'],
  lost: ['critical', 'Telemetry connection lost'],
  error: ['critical', 'Telemetry source unavailable'],
};

function applyBatch(state: DashboardState, items: readonly QueueItem[]): DashboardState {
  let s = state;
  let samples: HistorySample[] = [];
  let history = s.history;
  let lastReceived: number | null = null;
  let accepted = false;

  const flushSamples = () => {
    if (samples.length) history = appendBounded(history, samples, HISTORY_CAPACITY);
    samples = [];
  };

  for (const item of items) {
    if (item.kind === 'frame') {
      const decision = checkFrameOrder(s.order, item.frame);
      if (!decision.accept) {
        const reason = decision.reason;
        s = { ...s, rejectedFrames: { ...s.rejectedFrames, [reason]: s.rejectedFrames[reason] + 1 } };
        if (!s.rejectionLogged.includes(reason)) {
          s = { ...s, rejectionLogged: [...s.rejectionLogged, reason] };
          s = addLocalEvent(s, 'warning', `Rejected ${REJECT_TEXT[reason]}: seq ${item.frame.seq}, session ${item.frame.sessionId}. Further ones are counted, not logged.`, null, s.latest?.tMs ?? 0);
        }
        continue;
      }
      if (decision.newSession) {
        // Telemetry history belongs to one session; a new session starts a new window.
        samples = [];
        history = [];
        s = { ...s, rejectionLogged: [], chartHistory: [], chartUpdatedAtMs: null };
        s = addLocalEvent(s, 'info', `New telemetry session ${item.frame.sessionId}; timing history restarted`, null, item.frame.tMs);
      }
      accepted = true;
      if (item.receivedAtMs !== undefined) lastReceived = item.receivedAtMs;
      s = { ...s, order: decision.next, latest: item.frame, invalidSinceValid: 0, lastValidAtMs: item.receivedAtMs ?? s.lastValidAtMs ?? 0 };
      samples.push(toSample(item.frame));
    } else if (item.kind === 'event') {
      flushSamples();
      s = { ...s, events: prependBounded(s.events, [item.event], EVENT_CAPACITY), coalesce: null };
    } else {
      if (item.receivedAtMs !== undefined) lastReceived = item.receivedAtMs;
      s = { ...s, droppedFrames: item.total, invalidSinceValid: s.invalidSinceValid + 1 };
      s = addLocalEvent(s, 'warning', `Invalid telemetry frame dropped (${item.reason})`, 'dropped', s.latest?.tMs ?? 0);
    }
  }
  flushSamples();
  s = { ...s, history };
  if (accepted && s.status === 'connected') s = { ...s, health: 'live' };
  return maybeRefreshChart(s, lastReceived, CHART_MIN_GAP_MS);
}

export function dashboardReducer(state: DashboardState, action: DashboardAction): DashboardState {
  switch (action.type) {
    case 'BATCH':
      return action.items.length === 0 ? state : applyBatch(state, action.items);
    case 'STATUS': {
      if (action.status === state.status) return state;
      const next: DashboardState = { ...state, status: action.status, health: healthForStatus(action.status, state.latest !== null) };
      const msg = STATUS_MESSAGE[action.status];
      return msg ? addLocalEvent(next, msg[0], msg[1], null, state.latest?.tMs ?? 0) : next;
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
      if (action.result.ok) return { ...state, pending };
      const message = `${action.label} failed: ${action.result.reason}`;
      return { ...addLocalEvent({ ...state, pending }, 'warning', message, `cmd:${action.key}`, state.latest?.tMs ?? 0), lastError: message };
    }
    case 'RESET':
      // Explicit reset: retire the current session so its late frames are rejected.
      return {
        ...initDashboardState(state.source),
        status: state.status,
        health: healthForStatus(state.status, false),
        pending: state.pending,
        order: retireSession(state.order),
      };
    default:
      return assertNever(action);
  }
}
