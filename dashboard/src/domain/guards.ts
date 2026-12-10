/**
 * Runtime validation for inbound telemetry (untrusted input).
 * PROVISIONAL: follows the schemaVersion 0 contract in telemetry.ts.
 */
import {
  AI_LINK_STATUSES,
  EVENT_SOURCES,
  FAULT_KINDS,
  PATH_STATUSES,
  SAFETY_RULES,
  SCHEMA_VERSION,
  SEVERITIES,
  SUPERVISOR_STATES,
  type AiMetrics,
  type Circle,
  type FaultKind,
  type LoopMetrics,
  type PathSnapshot,
  type SafetyEvent,
  type SupervisorSnapshot,
  type TelemetryFrame,
  type TimingTargets,
  type Vec2,
  type Vitals,
} from './telemetry';

export type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string };

class GuardError extends Error {}

type Obj = Record<string, unknown>;

function obj(v: unknown, path: string): Obj {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new GuardError(`${path}: expected object`);
  return v as Obj;
}

function num(v: unknown, path: string, min = -Infinity): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new GuardError(`${path}: expected finite number`);
  if (v < min) throw new GuardError(`${path}: below ${min}`);
  return v;
}

function numOrNull(v: unknown, path: string, min = -Infinity): number | null {
  return v === null ? null : num(v, path, min);
}

function str(v: unknown, path: string): string {
  if (typeof v !== 'string') throw new GuardError(`${path}: expected string`);
  return v;
}

function bool(v: unknown, path: string): boolean {
  if (typeof v !== 'boolean') throw new GuardError(`${path}: expected boolean`);
  return v;
}

function oneOf<T extends string>(v: unknown, options: readonly T[], path: string): T {
  if (typeof v !== 'string' || !(options as readonly string[]).includes(v)) {
    throw new GuardError(`${path}: expected one of ${options.join(', ')}`);
  }
  return v as T;
}

function vec2(v: unknown, path: string): Vec2 {
  const o = obj(v, path);
  return { x: num(o.x, `${path}.x`), y: num(o.y, `${path}.y`) };
}

function circle(v: unknown, path: string): Circle {
  const o = obj(v, path);
  return { center: vec2(o.center, `${path}.center`), radiusM: num(o.radiusM, `${path}.radiusM`, 0) };
}

function timing(v: unknown, path: string): TimingTargets {
  const o = obj(v, path);
  return {
    controlLoopPeriodMs: num(o.controlLoopPeriodMs, `${path}.controlLoopPeriodMs`, 0),
    aiCommandValidityMs: num(o.aiCommandValidityMs, `${path}.aiCommandValidityMs`, 0),
    aiHeartbeatTimeoutMs: num(o.aiHeartbeatTimeoutMs, `${path}.aiHeartbeatTimeoutMs`, 0),
  };
}

function loop(v: unknown, path: string): LoopMetrics {
  const o = obj(v, path);
  const misses = num(o.deadlineMissCount, `${path}.deadlineMissCount`, 0);
  if (!Number.isInteger(misses)) throw new GuardError(`${path}.deadlineMissCount: expected integer`);
  return {
    controlLoopPeriodMs: numOrNull(o.controlLoopPeriodMs, `${path}.controlLoopPeriodMs`, 0),
    executionDurationMs: numOrNull(o.executionDurationMs, `${path}.executionDurationMs`, 0),
    jitterMs: numOrNull(o.jitterMs, `${path}.jitterMs`, 0),
    deadlineMissCount: misses,
  };
}

function path(v: unknown, p: string): PathSnapshot {
  const o = obj(v, p);
  return {
    status: oneOf(o.status, PATH_STATUSES, `${p}.status`),
    loop: loop(o.loop, `${p}.loop`),
    arm: vec2(o.arm, `${p}.arm`),
    insideKeepOut: bool(o.insideKeepOut, `${p}.insideKeepOut`),
  };
}

function ai(v: unknown, p: string): AiMetrics {
  const o = obj(v, p);
  return {
    link: oneOf(o.link, AI_LINK_STATUSES, `${p}.link`),
    responseLatencyMs: numOrNull(o.responseLatencyMs, `${p}.responseLatencyMs`, 0),
    commandAgeMs: numOrNull(o.commandAgeMs, `${p}.commandAgeMs`, 0),
    heartbeatAgeMs: numOrNull(o.heartbeatAgeMs, `${p}.heartbeatAgeMs`, 0),
  };
}

function supervisor(v: unknown, p: string): SupervisorSnapshot {
  const o = obj(v, p);
  return {
    state: oneOf(o.state, SUPERVISOR_STATES, `${p}.state`),
    sinceMs: num(o.sinceMs, `${p}.sinceMs`, 0),
    reason: o.reason === null ? null : str(o.reason, `${p}.reason`),
    activeRule: o.activeRule === null ? null : oneOf(o.activeRule, SAFETY_RULES, `${p}.activeRule`),
  };
}

function vitals(v: unknown, p: string): Vitals {
  const o = obj(v, p);
  return { heartRateBpm: num(o.heartRateBpm, `${p}.heartRateBpm`, 0), spo2Pct: num(o.spo2Pct, `${p}.spo2Pct`, 0) };
}

function faults(v: unknown, p: string): FaultKind[] {
  if (!Array.isArray(v)) throw new GuardError(`${p}: expected array`);
  return v.map((f, i) => oneOf(f, FAULT_KINDS, `${p}[${i}]`));
}

export function parseFrame(raw: unknown): ParseResult<TelemetryFrame> {
  try {
    const o = obj(raw, 'frame');
    if (o.schemaVersion !== SCHEMA_VERSION) throw new GuardError(`frame.schemaVersion: expected ${SCHEMA_VERSION}`);
    const seq = num(o.seq, 'frame.seq', 0);
    if (!Number.isInteger(seq)) throw new GuardError('frame.seq: expected integer');
    const sessionId = str(o.sessionId, 'frame.sessionId');
    if (sessionId.length === 0 || sessionId.length > 64) throw new GuardError('frame.sessionId: expected 1 to 64 characters');
    const value: TelemetryFrame = {
      schemaVersion: SCHEMA_VERSION,
      source: oneOf(o.source, ['mock', 'qnx'] as const, 'frame.source'),
      sessionId,
      seq,
      tMs: num(o.tMs, 'frame.tMs', 0),
      timing: timing(o.timing, 'frame.timing'),
      supervisor: supervisor(o.supervisor, 'frame.supervisor'),
      activeFaults: faults(o.activeFaults, 'frame.activeFaults'),
      ai: ai(o.ai, 'frame.ai'),
      target: vec2(o.target, 'frame.target'),
      keepOut: circle(o.keepOut, 'frame.keepOut'),
      naive: path(o.naive, 'frame.naive'),
      safebeat: path(o.safebeat, 'frame.safebeat'),
      vitals: vitals(o.vitals, 'frame.vitals'),
    };
    return { ok: true, value };
  } catch (e) {
    if (e instanceof GuardError) return { ok: false, error: e.message };
    throw e;
  }
}

export function parseEvent(raw: unknown): ParseResult<SafetyEvent> {
  try {
    const o = obj(raw, 'event');
    return {
      ok: true,
      value: {
        id: str(o.id, 'event.id'),
        tMs: num(o.tMs, 'event.tMs', 0),
        severity: oneOf(o.severity, SEVERITIES, 'event.severity'),
        source: oneOf(o.source, EVENT_SOURCES, 'event.source'),
        message: str(o.message, 'event.message').slice(0, 500),
      },
    };
  } catch (e) {
    if (e instanceof GuardError) return { ok: false, error: e.message };
    throw e;
  }
}
