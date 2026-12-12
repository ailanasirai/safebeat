/**
 * SafeBeat dashboard telemetry contract.
 *
 * PROVISIONAL (schemaVersion 0). Not agreed with the team yet. Field names,
 * units and semantics may change once the QNX metrics logger and the
 * dashboard bridge are defined. Keep all mapping from team formats inside a
 * transport adapter so this file is the only contract the UI depends on.
 *
 * Units are carried in field names. Positions are assumed metres in the
 * robot base frame (2D, matching the simulator's arm_x / arm_y).
 */

export const SCHEMA_VERSION = 0 as const;

export const SUPERVISOR_STATES = ['NORMAL', 'DEGRADED', 'SAFE_STOP', 'RECOVER'] as const;
export type SupervisorState = (typeof SUPERVISOR_STATES)[number];

export const FAULT_KINDS = ['CPU_OVERLOAD', 'AI_DELAY', 'AI_TERMINATION'] as const;
export type FaultKind = (typeof FAULT_KINDS)[number];

/** Safety-contract rules from the project documentation, section 3.1. */
export const SAFETY_RULES = ['R1', 'R2', 'R3', 'R4', 'R5'] as const;
export type SafetyRuleId = (typeof SAFETY_RULES)[number];

export const AI_LINK_STATUSES = ['RESPONDING', 'LATE', 'LOST'] as const;
export type AiLinkStatus = (typeof AI_LINK_STATUSES)[number];

export const PATH_STATUSES = [
  'FOLLOWING_AI',
  'ACTING_ON_STALE_COMMAND',
  'HOLDING_LAST_SAFE',
  'STOPPED',
  'RECOVERING',
  'CONTROL_LOOP_DOWN',
] as const;
export type PathStatus = (typeof PATH_STATUSES)[number];

export const SEVERITIES = ['info', 'warning', 'critical'] as const;
export type Severity = (typeof SEVERITIES)[number];

export const EVENT_SOURCES = ['supervisor', 'fault', 'operator', 'naive', 'adapter'] as const;
export type EventSource = (typeof EVENT_SOURCES)[number];

export type TelemetrySource = 'mock' | 'qnx';

export interface Vec2 {
  x: number;
  y: number;
}

export interface Circle {
  center: Vec2;
  radiusM: number;
}

/** Initial timing targets. Tunable parameters, not proven guarantees. */
export interface TimingTargets {
  controlLoopPeriodMs: number;
  aiCommandValidityMs: number;
  aiHeartbeatTimeoutMs: number;
}

/** Control-loop metrics for one design (naive or SafeBeat). */
export interface LoopMetrics {
  /** Time between the starts of the last two control cycles. null when no cycle ran. */
  controlLoopPeriodMs: number | null;
  /** Time from start to end of the last control cycle. */
  executionDurationMs: number | null;
  /** |period - target period| for the last cycle. */
  jitterMs: number | null;
  /** Cumulative deadline misses since scenario start, as reported. */
  deadlineMissCount: number;
}

/** Metrics about the shared AI planner. */
export interface AiMetrics {
  link: AiLinkStatus;
  /** Request to proposal time of the latest response. null when none arrived. */
  responseLatencyMs: number | null;
  /** Time since the latest AI command was received. */
  commandAgeMs: number | null;
  /** Time since the latest AI heartbeat. */
  heartbeatAgeMs: number | null;
}

export interface PathSnapshot {
  status: PathStatus;
  loop: LoopMetrics;
  arm: Vec2;
  /** As reported by the system. The dashboard never decides safety. */
  insideKeepOut: boolean;
}

export interface SupervisorSnapshot {
  state: SupervisorState;
  /** tMs at which the current state was entered. */
  sinceMs: number;
  reason: string | null;
  activeRule: SafetyRuleId | null;
}

export interface Vitals {
  heartRateBpm: number;
  spo2Pct: number;
}

export interface TelemetryFrame {
  schemaVersion: typeof SCHEMA_VERSION;
  source: TelemetrySource;
  /**
   * Identifies one telemetry session (one run of the producer). `seq` and
   * `tMs` are ordered within a session only. A producer restart or an
   * intentional reset must start a new session id. See domain/ordering.ts.
   */
  sessionId: string;
  /** Strictly increasing within a session. */
  seq: number;
  /** Monotonic ms since session start (non-decreasing within a session). */
  tMs: number;
  timing: TimingTargets;
  supervisor: SupervisorSnapshot;
  activeFaults: FaultKind[];
  ai: AiMetrics;
  target: Vec2;
  keepOut: Circle;
  /** Design A: AI and control loop in one process. */
  naive: PathSnapshot;
  /** Design B: supervisor separated from the AI. */
  safebeat: PathSnapshot;
  vitals: Vitals;
}

export interface SafetyEvent {
  id: string;
  tMs: number;
  severity: Severity;
  source: EventSource;
  message: string;
}

export type DashboardCommand =
  | { type: 'INJECT_FAULT'; fault: FaultKind }
  | { type: 'CLEAR_FAULTS' }
  | { type: 'REQUEST_RECOVERY' }
  | { type: 'RESET_SCENARIO' };

export type CommandResult = { ok: true } | { ok: false; reason: string };

export type ConnectionStatus = 'idle' | 'connecting' | 'connected' | 'lost' | 'error';
