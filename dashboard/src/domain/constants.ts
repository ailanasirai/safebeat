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

/**
 * Timing display rules (single source for the UI):
 * - "Over <target> ms" counts samples strictly greater than the target that
 *   telemetry reports (`timing.controlLoopPeriodMs`, `timing.aiCommandValidityMs`).
 *   For example, 10.1 counts as over a 10 ms target and 10.0 does not.
 * - Chart diamonds mark loop-period samples more than MARKER_TOLERANCE_MS
 *   over the target, which keeps normal jitter readable. The chart caption
 *   states this tolerance.
 * - Neither is a deadline miss. Deadline misses are reported by the system
 *   (`loop.deadlineMissCount`) and shown as reported.
 */
export const MARKER_TOLERANCE_MS = 1;

export const HISTORY_CAPACITY = 600;
export const EVENT_CAPACITY = 200;
export const FRAME_QUEUE_CAPACITY = 600;
/**
 * UI refresh budget (N2, SB-005). The budget is at most 20 React root commits
 * per second in steady telemetry, measured in the production build with the
 * React DevTools commit hook (`scripts/measure-commits.mjs`). It does not
 * cover operator interactions or safety-relevant changes.
 *
 * - Routine telemetry is flushed into React state once per
 *   UI_FLUSH_INTERVAL_MS (10 Hz): one commit per flush.
 * - Charts (timing graphs, vitals trends) refresh at most once per
 *   CHART_REFRESH_INTERVAL_MS (4 Hz) inside a routine flush. Each refresh costs
 *   one extra commit per Recharts chart (two charts), because Recharts syncs
 *   chart data into its internal store in an effect. Measured: 10.0 commits/s
 *   with charts frozen, about 1.9 extra commits per chart refresh.
 *   Budget: 10 + 2 x 4 = 18 commits/s at most.
 * - Safety-relevant changes are flushed immediately, not on the 10 Hz tick:
 *   supervisor state, active faults, path status, keep-out flags, the AI link
 *   and every event. Fault states are never delayed to meet the budget.
 * - Telemetry publication (20 Hz in the mock) is independent of these rates.
 *   Every frame is still validated, ordered and kept in history.
 */
export const UI_FLUSH_INTERVAL_MS = 100;
export const CHART_REFRESH_INTERVAL_MS = 250;

/**
 * Telemetry freshness: with no accepted frame for longer than this, the
 * dashboard marks telemetry STALE (or INVALID when only malformed frames
 * arrived) and shows the last reported values as historical. Configurable
 * with VITE_TELEMETRY_STALE_MS (100 to 60000).
 */
export const DEFAULT_STALE_AFTER_MS = 500;
/**
 * Command acknowledgement timeout (D02, DR14.10). A command with no
 * acknowledgement within this time is recorded as timed-out (outcome
 * unknown) and is never retried automatically. Provisional value.
 */
export const COMMAND_ACK_TIMEOUT_MS = 5000;

/** How often freshness is re-evaluated. A change commits only when health changes. */
export const HEALTH_CHECK_INTERVAL_MS = 100;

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
