import { INITIAL_TIMING } from '@/domain/constants';
import type { PathSnapshot, TelemetryFrame } from '@/domain/telemetry';

export function makePath(overrides: Partial<PathSnapshot> = {}): PathSnapshot {
  return {
    status: 'FOLLOWING_AI',
    loop: { controlLoopPeriodMs: 10, executionDurationMs: 1.5, jitterMs: 0, deadlineMissCount: 0 },
    arm: { x: 0.1, y: 0.42 },
    insideKeepOut: false,
    ...overrides,
  };
}

export function makeFrame(overrides: Partial<TelemetryFrame> = {}): TelemetryFrame {
  return {
    schemaVersion: 0,
    source: 'mock',
    sessionId: 'test-session-1',
    seq: 1,
    tMs: 1000,
    timing: { ...INITIAL_TIMING },
    supervisor: { state: 'NORMAL', sinceMs: 0, reason: null, activeRule: null },
    activeFaults: [],
    ai: { link: 'RESPONDING', responseLatencyMs: 22, commandAgeMs: 22, heartbeatAgeMs: 5 },
    target: { x: 0.3, y: 0.52 },
    keepOut: { center: { x: 0.36, y: 0.24 }, radiusM: 0.09 },
    naive: makePath(),
    safebeat: makePath(),
    vitals: { heartRateBpm: 72, spo2Pct: 98 },
    ...overrides,
  };
}
