import { EVENT_CAPACITY, HISTORY_CAPACITY } from '@/domain/constants';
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

export type QueueItem =
  | { kind: 'frame'; frame: TelemetryFrame }
  | { kind: 'event'; event: SafetyEvent }
  | { kind: 'dropped'; reason: string; total: number };

export interface DashboardState {
  source: TelemetrySource;
  status: ConnectionStatus;
  latest: TelemetryFrame | null;
  history: HistorySample[];
  /** Newest first. */
  events: SafetyEvent[];
  droppedFrames: number;
  pending: string[];
  lastError: string | null;
  localEventCounter: number;
}

export type DashboardAction =
  | { type: 'BATCH'; items: QueueItem[] }
  | { type: 'STATUS'; status: ConnectionStatus }
  | { type: 'COMMAND_PENDING'; key: string }
  | { type: 'COMMAND_DONE'; key: string; label: string; result: CommandResult }
  | { type: 'RESET' };

export function commandKey(cmd: DashboardCommand): string {
  return cmd.type === 'INJECT_FAULT' ? `${cmd.type}:${cmd.fault}` : cmd.type;
}

export function initDashboardState(source: TelemetrySource): DashboardState {
  return {
    source,
    status: 'idle',
    latest: null,
    history: [],
    events: [],
    droppedFrames: 0,
    pending: [],
    lastError: null,
    localEventCounter: 0,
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

function localEvent(state: DashboardState, severity: Severity, message: string, counterOffset: number): SafetyEvent {
  const n = state.localEventCounter + counterOffset;
  return { id: `local-${n}`, tMs: state.latest?.tMs ?? 0, severity, source: 'adapter', message };
}

const STATUS_MESSAGE: Partial<Record<ConnectionStatus, [Severity, string]>> = {
  connected: ['info', 'Telemetry connected'],
  lost: ['critical', 'Telemetry connection lost'],
  error: ['critical', 'Telemetry source unavailable'],
};

export function dashboardReducer(state: DashboardState, action: DashboardAction): DashboardState {
  switch (action.type) {
    case 'BATCH': {
      if (action.items.length === 0) return state;
      let latest = state.latest;
      const samples: HistorySample[] = [];
      const newEvents: SafetyEvent[] = [];
      let dropped = state.droppedFrames;
      let counter = state.localEventCounter;
      for (const item of action.items) {
        if (item.kind === 'frame') {
          latest = item.frame;
          samples.push(toSample(item.frame));
        } else if (item.kind === 'event') {
          newEvents.push(item.event);
        } else {
          dropped = item.total;
          counter += 1;
          newEvents.push({
            id: `local-${counter}`,
            tMs: latest?.tMs ?? 0,
            severity: 'warning',
            source: 'adapter',
            message: `Invalid telemetry frame dropped (${item.reason})`,
          });
        }
      }
      return {
        ...state,
        latest,
        history: samples.length ? appendBounded(state.history, samples, HISTORY_CAPACITY) : state.history,
        events: newEvents.length ? prependBounded(state.events, newEvents, EVENT_CAPACITY) : state.events,
        droppedFrames: dropped,
        localEventCounter: counter,
      };
    }
    case 'STATUS': {
      if (action.status === state.status) return state;
      const msg = STATUS_MESSAGE[action.status];
      if (!msg) return { ...state, status: action.status };
      const ev = localEvent(state, msg[0], msg[1], 1);
      return {
        ...state,
        status: action.status,
        events: prependBounded(state.events, [ev], EVENT_CAPACITY),
        localEventCounter: state.localEventCounter + 1,
      };
    }
    case 'COMMAND_PENDING':
      return state.pending.includes(action.key)
        ? state
        : { ...state, pending: [...state.pending, action.key], lastError: null };
    case 'COMMAND_DONE': {
      const pending = state.pending.filter((k) => k !== action.key);
      if (action.result.ok) return { ...state, pending };
      const message = `${action.label} failed: ${action.result.reason}`;
      const ev = localEvent(state, 'warning', message, 1);
      return {
        ...state,
        pending,
        lastError: message,
        events: prependBounded(state.events, [ev], EVENT_CAPACITY),
        localEventCounter: state.localEventCounter + 1,
      };
    }
    case 'RESET':
      return { ...initDashboardState(state.source), status: state.status, pending: state.pending };
    default:
      return assertNever(action);
  }
}
