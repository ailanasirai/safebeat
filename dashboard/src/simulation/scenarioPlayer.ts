/**
 * Deterministic MOCK scenario player.
 *
 * This is a scripted replay for demonstration and testing. It is NOT the
 * SafeBeat supervisor and contains no safety logic that the real system
 * relies on. It produces telemetry frames shaped like the provisional
 * contract, following the state diagram in the project documentation
 * (figure 2) as a script. All numbers are illustrative, not measurements.
 *
 * Script summary (see design.md section 4):
 * - S1 normal: AI responds 18 to 30 ms, both loops at about 10 ms.
 * - S2 CPU overload: AI latency ramps past the 50 ms validity window. The
 *   supervisor holds DEGRADED and never escalates to SAFE STOP; the SafeBeat
 *   loop keeps its period. The naive single-process loop degrades.
 * - S3 AI delay: commands arrive about 200 ms late. DEGRADED (R1), then
 *   SAFE STOP after DEGRADED_PERSISTENCE_MS.
 * - S4 AI termination: no commands, heartbeat age grows. SAFE STOP (R5) at
 *   the heartbeat timeout. The naive loop dies with the AI process.
 */
import { AI_DELAY_SCENARIO_MS, FAULT_LABEL, INITIAL_TIMING, STATE_LABEL } from '@/domain/constants';
import { isInsideCircle, moveToward } from '@/domain/geometry';
import {
  FAULT_KINDS,
  SCHEMA_VERSION,
  type AiMetrics,
  type CommandResult,
  type DashboardCommand,
  type FaultKind,
  type LoopMetrics,
  type PathStatus,
  type SafetyEvent,
  type SafetyRuleId,
  type Severity,
  type SupervisorState,
  type TelemetryFrame,
  type TimingTargets,
  type Vec2,
} from '@/domain/telemetry';
import { assertNever } from '@/domain/assertNever';
import { createPrng, type Prng } from './prng';
import { HOME, KEEP_OUT_ZONE, NAIVE_DRIFT_SPEED_MPS, NOMINAL_SPEED_MPS, waypoint } from './armPath';

/** Scripted: how long late commands persist before SAFE STOP in S3 (assumption, open question 7). */
export const DEGRADED_PERSISTENCE_MS = 2000;
/** Scripted: continuous healthy AI time needed to leave DEGRADED. */
export const HEALTHY_RETURN_MS = 500;
/** Scripted: RECOVER re-validation duration. */
export const RECOVER_DURATION_MS = 1500;
/**
 * Scripted: the mock reports a deadline miss when a cycle's period exceeds the
 * target by more than this. The real definition is an open team question.
 */
export const MOCK_DEADLINE_TOLERANCE_MS = 1;
/** Scripted: CPU overload latency ramp duration. */
export const CPU_RAMP_MS = 1500;

export interface ScenarioPlayerOptions {
  seed: number;
  tickMs: number;
  timing?: TimingTargets;
}

export interface StepOutput {
  frame: TelemetryFrame;
  events: SafetyEvent[];
}

export interface CommandOutput {
  result: CommandResult;
  events: SafetyEvent[];
}

interface PathState {
  arm: Vec2;
  waypointIndex: number;
  misses: number;
  missAccumulator: number;
  insideKeepOut: boolean;
}

interface PlayerState {
  rng: Prng;
  tMs: number;
  seq: number;
  eventCounter: number;
  faultStart: Partial<Record<FaultKind, number>>;
  supervisor: SupervisorState;
  sinceMs: number;
  reason: string | null;
  activeRule: SafetyRuleId | null;
  healthySinceMs: number | null;
  lastCommandMs: number;
  lastHeartbeatMs: number;
  naive: PathState;
  safebeat: PathState;
  naiveLoopDown: boolean;
}

const SAFEBEAT_SPEED_SCALE: Record<SupervisorState, number> = {
  NORMAL: 1,
  DEGRADED: 0.3,
  SAFE_STOP: 0,
  RECOVER: 0,
};

function initialPath(): PathState {
  return { arm: { ...HOME }, waypointIndex: 1, misses: 0, missAccumulator: 0, insideKeepOut: false };
}

export class ScenarioPlayer {
  private readonly seed: number;
  private readonly tickMs: number;
  private readonly timing: TimingTargets;
  private s: PlayerState;
  /** Incremented on every reset so each run is a new telemetry session. */
  private epoch = 0;

  constructor(opts: ScenarioPlayerOptions) {
    if (!Number.isFinite(opts.tickMs) || opts.tickMs <= 0) throw new Error('tickMs must be positive');
    this.seed = opts.seed;
    this.tickMs = opts.tickMs;
    this.timing = { ...(opts.timing ?? INITIAL_TIMING) };
    this.s = this.initialState();
  }

  get activeFaults(): FaultKind[] {
    return FAULT_KINDS.filter((f) => this.s.faultStart[f] !== undefined);
  }

  get supervisorState(): SupervisorState {
    return this.s.supervisor;
  }

  get timeMs(): number {
    return this.s.tMs;
  }

  /** Telemetry session of the current run. Changes on every reset. */
  get sessionId(): string {
    return `mock-${this.seed}-${this.epoch}`;
  }

  /** Advance by one tick and return the next frame plus any scripted events. */
  step(): StepOutput {
    const s = this.s;
    s.tMs += this.tickMs;
    s.seq += 1;
    const events: SafetyEvent[] = [];

    const ai = this.computeAi();
    this.advanceSupervisor(ai, events);

    const safebeatLoop = this.safebeatLoop();
    const naiveLoop = this.naiveLoop(ai);
    this.moveArms(events);

    const frame: TelemetryFrame = {
      schemaVersion: SCHEMA_VERSION,
      source: 'mock',
      sessionId: this.sessionId,
      seq: s.seq,
      tMs: s.tMs,
      timing: { ...this.timing },
      supervisor: { state: s.supervisor, sinceMs: s.sinceMs, reason: s.reason, activeRule: s.activeRule },
      activeFaults: this.activeFaults,
      ai,
      target: { ...waypoint(s.safebeat.waypointIndex) },
      keepOut: { center: { ...KEEP_OUT_ZONE.center }, radiusM: KEEP_OUT_ZONE.radiusM },
      naive: {
        status: this.naiveStatus(),
        loop: naiveLoop,
        arm: { ...s.naive.arm },
        insideKeepOut: s.naive.insideKeepOut,
      },
      safebeat: {
        status: this.safebeatStatus(),
        loop: safebeatLoop,
        arm: { ...s.safebeat.arm },
        insideKeepOut: s.safebeat.insideKeepOut,
      },
      vitals: this.vitals(),
    };
    return { frame, events };
  }

  apply(cmd: DashboardCommand): CommandOutput {
    const s = this.s;
    const events: SafetyEvent[] = [];
    switch (cmd.type) {
      case 'INJECT_FAULT': {
        if (s.faultStart[cmd.fault] !== undefined) {
          return { result: { ok: false, reason: `${FAULT_LABEL[cmd.fault]} is already active` }, events };
        }
        s.faultStart[cmd.fault] = s.tMs;
        events.push(this.event('warning', 'fault', `Fault injected: ${FAULT_LABEL[cmd.fault]}`));
        if (cmd.fault === 'AI_TERMINATION') {
          s.naiveLoopDown = true;
          events.push(this.event('critical', 'naive', 'Naive controller: control loop terminated with the AI process'));
        }
        return { result: { ok: true }, events };
      }
      case 'CLEAR_FAULTS': {
        if (this.activeFaults.length === 0 && !s.naiveLoopDown) return { result: { ok: false, reason: 'No active faults' }, events };
        this.clearFault('CPU_OVERLOAD');
        this.clearFault('AI_DELAY');
        this.clearFault('AI_TERMINATION');
        events.push(this.event('info', 'operator', 'Faults cleared by operator'));
        if (s.naiveLoopDown) {
          // Mock: the naive design has no supervisor, so only the operator restarts it.
          s.naiveLoopDown = false;
          events.push(this.event('info', 'naive', 'Naive controller restarted by operator'));
        }
        return { result: { ok: true }, events };
      }
      case 'REQUEST_RECOVERY': {
        if (s.supervisor !== 'SAFE_STOP') {
          return { result: { ok: false, reason: 'Recovery is only available in SAFE STOP' }, events };
        }
        events.push(this.event('info', 'operator', 'Recovery requested by operator'));
        // Mock: SafeBeat recovery restarts SafeBeat's AI process, which ends its AI termination fault.
        // The naive controller is a separate design without a supervisor and is not restarted.
        this.clearFault('AI_TERMINATION');
        this.transition('RECOVER', 'AI restart and re-validation', null, events);
        if (s.naiveLoopDown) {
          events.push(this.event('warning', 'naive', 'Naive controller: control loop still down (no supervisor to restart it)'));
        }
        return { result: { ok: true }, events };
      }
      case 'RESET_SCENARIO': {
        this.epoch += 1;
        this.s = this.initialState();
        events.push(this.event('info', 'operator', 'Scenario reset'));
        return { result: { ok: true }, events };
      }
      default:
        return assertNever(cmd);
    }
  }

  private initialState(): PlayerState {
    return {
      rng: createPrng(this.seed),
      tMs: 0,
      seq: 0,
      eventCounter: 0,
      faultStart: {},
      supervisor: 'NORMAL',
      sinceMs: 0,
      reason: null,
      activeRule: null,
      healthySinceMs: 0,
      lastCommandMs: 0,
      lastHeartbeatMs: 0,
      naive: initialPath(),
      safebeat: initialPath(),
      naiveLoopDown: false,
    };
  }

  private clearFault(f: FaultKind): void {
    if (this.s.faultStart[f] === undefined) return;
    this.s.faultStart = Object.fromEntries(Object.entries(this.s.faultStart).filter(([k]) => k !== f));
    if (f === 'AI_TERMINATION') {
      this.s.lastCommandMs = this.s.tMs;
      this.s.lastHeartbeatMs = this.s.tMs;
    }
  }

  private has(f: FaultKind): boolean {
    return this.s.faultStart[f] !== undefined;
  }

  private computeAi(): AiMetrics {
    const s = this.s;
    const r = s.rng;
    if (this.has('AI_TERMINATION')) {
      const commandAgeMs = s.tMs - s.lastCommandMs;
      const heartbeatAgeMs = s.tMs - s.lastHeartbeatMs;
      return {
        link: heartbeatAgeMs > this.timing.aiHeartbeatTimeoutMs ? 'LOST' : 'LATE',
        responseLatencyMs: null,
        commandAgeMs,
        heartbeatAgeMs,
      };
    }
    let latency = r.range(18, 30);
    const cpuStart = s.faultStart.CPU_OVERLOAD;
    if (cpuStart !== undefined) {
      const ramp = Math.min(1, (s.tMs - cpuStart) / CPU_RAMP_MS);
      latency = Math.max(latency, 25 + ramp * 100 + r.range(0, 40));
    }
    if (this.has('AI_DELAY')) latency = Math.max(latency, AI_DELAY_SCENARIO_MS + r.range(0, 8));
    // Heartbeats are assumed to arrive on time unless the process is killed.
    const heartbeatAgeMs = r.range(2, 12);
    s.lastCommandMs = s.tMs;
    s.lastHeartbeatMs = s.tMs - heartbeatAgeMs;
    const late = latency > this.timing.aiCommandValidityMs;
    return { link: late ? 'LATE' : 'RESPONDING', responseLatencyMs: latency, commandAgeMs: latency, heartbeatAgeMs };
  }

  private advanceSupervisor(ai: AiMetrics, events: SafetyEvent[]): void {
    const s = this.s;
    const validity = this.timing.aiCommandValidityMs;
    const late = ai.commandAgeMs !== null && ai.commandAgeMs > validity;
    const lost = ai.heartbeatAgeMs !== null && ai.heartbeatAgeMs > this.timing.aiHeartbeatTimeoutMs;

    s.healthySinceMs = late || lost ? null : (s.healthySinceMs ?? s.tMs);

    switch (s.supervisor) {
      case 'NORMAL':
      case 'DEGRADED': {
        if (lost) {
          this.transition('SAFE_STOP', `AI heartbeat missing for over ${this.timing.aiHeartbeatTimeoutMs} ms`, 'R5', events);
          return;
        }
        if (s.supervisor === 'NORMAL') {
          if (late) this.transition('DEGRADED', `No AI command inside the ${validity} ms validity window`, 'R1', events);
          return;
        }
        // DEGRADED. Scripted: only the injected AI delay escalates; CPU overload holds DEGRADED.
        if (this.has('AI_DELAY') && late && s.tMs - s.sinceMs >= DEGRADED_PERSISTENCE_MS) {
          this.transition('SAFE_STOP', `Late AI commands persisted for ${DEGRADED_PERSISTENCE_MS} ms`, 'R1', events);
          return;
        }
        if (s.healthySinceMs !== null && s.tMs - s.healthySinceMs >= HEALTHY_RETURN_MS) {
          this.transition('NORMAL', 'AI validated again', null, events);
        }
        return;
      }
      case 'SAFE_STOP':
        return;
      case 'RECOVER': {
        if (s.tMs - s.sinceMs < RECOVER_DURATION_MS) return;
        const faults = this.activeFaults;
        if (faults.length === 0) {
          this.transition('NORMAL', 'AI re-validated', null, events);
        } else if (faults.every((f) => f === 'CPU_OVERLOAD')) {
          this.transition('DEGRADED', `Re-validation: AI still outside the ${validity} ms validity window`, 'R1', events);
        } else {
          this.transition('SAFE_STOP', 'Re-validation failed: fault still active', 'R1', events);
        }
        return;
      }
      default:
        assertNever(s.supervisor);
    }
  }

  private transition(to: SupervisorState, reason: string, rule: SafetyRuleId | null, events: SafetyEvent[]): void {
    const s = this.s;
    s.supervisor = to;
    s.sinceMs = s.tMs;
    s.reason = reason;
    s.activeRule = rule;
    const severity: Severity = to === 'SAFE_STOP' ? 'critical' : to === 'DEGRADED' ? 'warning' : 'info';
    const ruleText = rule ? ` [${rule}]` : '';
    events.push(this.event(severity, 'supervisor', `${STATE_LABEL[to]}${ruleText}: ${reason}`));
  }

  private safebeatLoop(): LoopMetrics {
    const r = this.s.rng;
    const target = this.timing.controlLoopPeriodMs;
    const spread = this.has('CPU_OVERLOAD') ? 0.35 : 0.12;
    const period = target + r.range(-spread, spread);
    return this.loopMetrics(this.s.safebeat, period, r.range(1.1, 1.8));
  }

  private naiveLoop(ai: AiMetrics): LoopMetrics {
    const s = this.s;
    const r = s.rng;
    const target = this.timing.controlLoopPeriodMs;
    if (s.naiveLoopDown) {
      // Loop process is gone: every expected cycle is missed.
      s.naive.missAccumulator += this.tickMs / target;
      const whole = Math.floor(s.naive.missAccumulator);
      s.naive.misses += whole;
      s.naive.missAccumulator -= whole;
      return { controlLoopPeriodMs: null, executionDurationMs: null, jitterMs: null, deadlineMissCount: s.naive.misses };
    }
    let period = target + r.range(-0.2, 0.2);
    let exec = r.range(2, 3.2);
    const cpuStart = s.faultStart.CPU_OVERLOAD;
    if (cpuStart !== undefined) {
      const ramp = Math.min(1, (s.tMs - cpuStart) / CPU_RAMP_MS);
      period = target + ramp * r.range(8, 40);
      exec = Math.max(exec, period - r.range(0.5, 2));
    }
    if (this.has('AI_DELAY') && ai.responseLatencyMs !== null) {
      // The single-process loop blocks on the late AI answer.
      period = Math.max(period, ai.responseLatencyMs + r.range(0, 2));
      exec = Math.max(exec, period - r.range(0.5, 1.5));
    }
    return this.loopMetrics(s.naive, period, exec);
  }

  private loopMetrics(p: PathState, period: number, exec: number): LoopMetrics {
    const target = this.timing.controlLoopPeriodMs;
    if (period > target + MOCK_DEADLINE_TOLERANCE_MS) {
      p.missAccumulator += Math.max(1, this.tickMs / period);
      const whole = Math.floor(p.missAccumulator);
      p.misses += whole;
      p.missAccumulator -= whole;
    }
    return {
      controlLoopPeriodMs: period,
      executionDurationMs: Math.min(exec, period),
      jitterMs: Math.abs(period - target),
      deadlineMissCount: p.misses,
    };
  }

  private moveArms(events: SafetyEvent[]): void {
    const s = this.s;
    const dt = this.tickMs / 1000;

    // SafeBeat path: follows the plan, speed scaled by the scripted supervisor state.
    this.followPlan(s.safebeat, NOMINAL_SPEED_MPS * SAFEBEAT_SPEED_SCALE[s.supervisor] * dt);
    s.safebeat.insideKeepOut = isInsideCircle(s.safebeat.arm, KEEP_OUT_ZONE);

    // Naive path: acts on stale commands under a fault (scripted worst case: drift toward the patient).
    const drift = this.naiveDriftSpeed();
    if (drift > 0) {
      s.naive.arm = moveToward(s.naive.arm, KEEP_OUT_ZONE.center, drift * dt);
    } else {
      this.followPlan(s.naive, NOMINAL_SPEED_MPS * dt);
    }
    const wasInside = s.naive.insideKeepOut;
    s.naive.insideKeepOut = isInsideCircle(s.naive.arm, KEEP_OUT_ZONE);
    if (!wasInside && s.naive.insideKeepOut) {
      events.push(this.event('critical', 'naive', 'Naive controller entered the patient keep-out zone (no supervisor)'));
    } else if (wasInside && !s.naive.insideKeepOut) {
      events.push(this.event('info', 'naive', 'Naive controller left the patient keep-out zone'));
    }
  }

  private naiveDriftSpeed(): number {
    // A dead naive loop leaves the last velocity command in effect.
    if (this.s.naiveLoopDown || this.has('AI_TERMINATION')) return NAIVE_DRIFT_SPEED_MPS.AI_TERMINATION;
    if (this.has('AI_DELAY')) return NAIVE_DRIFT_SPEED_MPS.AI_DELAY;
    if (this.has('CPU_OVERLOAD')) return NAIVE_DRIFT_SPEED_MPS.CPU_OVERLOAD;
    return 0;
  }

  private followPlan(p: PathState, step: number): void {
    if (step <= 0) return;
    const target = waypoint(p.waypointIndex);
    p.arm = moveToward(p.arm, target, step);
    if (p.arm.x === target.x && p.arm.y === target.y) p.waypointIndex += 1;
  }

  private safebeatStatus(): PathStatus {
    switch (this.s.supervisor) {
      case 'NORMAL':
        return 'FOLLOWING_AI';
      case 'DEGRADED':
        return 'HOLDING_LAST_SAFE';
      case 'SAFE_STOP':
        return 'STOPPED';
      case 'RECOVER':
        return 'RECOVERING';
      default:
        return assertNever(this.s.supervisor);
    }
  }

  private naiveStatus(): PathStatus {
    if (this.s.naiveLoopDown) return 'CONTROL_LOOP_DOWN';
    return this.activeFaults.length > 0 ? 'ACTING_ON_STALE_COMMAND' : 'FOLLOWING_AI';
  }

  private vitals(): TelemetryFrame['vitals'] {
    const s = this.s;
    const r = s.rng;
    const phase = (s.tMs / 6000) * 2 * Math.PI;
    return {
      heartRateBpm: Math.round((72 + Math.sin(phase) * 3 + r.range(-1, 1)) * 10) / 10,
      spo2Pct: Math.round(Math.min(100, 98 + Math.sin(phase / 2) * 0.5 + r.range(-0.3, 0.3)) * 10) / 10,
    };
  }

  private event(severity: Severity, source: SafetyEvent['source'], message: string): SafetyEvent {
    this.s.eventCounter += 1;
    return { id: `mock-${this.epoch}-${this.s.eventCounter}`, tMs: this.s.tMs, severity, source, message };
  }
}
