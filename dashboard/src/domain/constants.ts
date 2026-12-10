import type { FaultKind, SupervisorState, TimingTargets } from './telemetry';

/**
 * Initial timing targets from the project documentation (section 3.1).
 * They are tuned during development and are not proven guarantees.
 */
export const INITIAL_TIMING: Readonly<TimingTargets> = Object.freeze({
  controlLoopPeriodMs: 10,
  aiCommandValidityMs: 50,
  aiHeartbeatTimeoutMs: 100,
});

/** Injected AI delay used by scenario S3. */
export const AI_DELAY_SCENARIO_MS = 200;

/** A loop sample counts as over target above target + this tolerance (display only). */
export const OVER_TARGET_TOLERANCE_MS = 1;

export const HISTORY_CAPACITY = 600;
export const EVENT_CAPACITY = 200;
export const FRAME_QUEUE_CAPACITY = 600;
/** UI refresh cap: 20 Hz. */
export const UI_FLUSH_INTERVAL_MS = 50;

export const STATE_ORDER: readonly SupervisorState[] = ['NORMAL', 'DEGRADED', 'SAFE_STOP', 'RECOVER'];

export const STATE_LABEL: Record<SupervisorState, string> = {
  NORMAL: 'NORMAL',
  DEGRADED: 'DEGRADED',
  SAFE_STOP: 'SAFE STOP',
  RECOVER: 'RECOVER',
};

export const STATE_DESCRIPTION: Record<SupervisorState, string> = {
  NORMAL: 'AI proposes, supervisor checks every command',
  DEGRADED: 'Holding last safe command, slowing down',
  SAFE_STOP: 'Robot stopped, alarm raised',
  RECOVER: 'Restarting AI, re-validating',
};

export const FAULT_LABEL: Record<FaultKind, string> = {
  CPU_OVERLOAD: 'CPU overload',
  AI_DELAY: `AI delay ${AI_DELAY_SCENARIO_MS} ms`,
  AI_TERMINATION: 'AI process termination',
};

export const FAULT_SCENARIO: Record<FaultKind, string> = {
  CPU_OVERLOAD: 'S2',
  AI_DELAY: 'S3',
  AI_TERMINATION: 'S4',
};

export const FAULT_DESCRIPTION: Record<FaultKind, string> = {
  CPU_OVERLOAD: 'Loads the AI side to 100% CPU',
  AI_DELAY: `AI answers ${AI_DELAY_SCENARIO_MS} ms late`,
  AI_TERMINATION: 'Terminates the AI planner process',
};

/**
 * Illustrative display thresholds for simulated vitals. Not clinical values.
 */
export const VITAL_THRESHOLDS = Object.freeze({
  heartRateBpm: { warnLow: 50, warnHigh: 110, critLow: 40, critHigh: 130 },
  spo2Pct: { warnLow: 94, critLow: 90 },
});
