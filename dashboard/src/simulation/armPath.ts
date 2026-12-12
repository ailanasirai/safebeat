import type { Circle, Vec2 } from '@/domain/telemetry';

/**
 * Mock workspace geometry (metres, robot base frame). Illustrative only.
 * The real workspace, units and keep-out geometry are an open team question.
 */
export const ROBOT_BASE: Vec2 = { x: 0, y: 0 };

export const KEEP_OUT_ZONE: Circle = { center: { x: 0.36, y: 0.24 }, radiusM: 0.09 };

/** Waypoints the scripted AI plan cycles through. Every segment stays clear of the keep-out zone. */
export const WAYPOINTS: readonly Vec2[] = [
  { x: 0.1, y: 0.42 },
  { x: 0.3, y: 0.52 },
  { x: 0.52, y: 0.5 },
  { x: 0.3, y: 0.52 },
];

export const HOME: Vec2 = WAYPOINTS[0] ?? { x: 0.1, y: 0.42 };

export function waypoint(index: number): Vec2 {
  const w = WAYPOINTS[((index % WAYPOINTS.length) + WAYPOINTS.length) % WAYPOINTS.length];
  if (!w) throw new Error('No waypoints configured');
  return w;
}

/** Nominal arm speed in m/s (illustrative). */
export const NOMINAL_SPEED_MPS = 0.12;

/** Scripted naive drift speed toward the keep-out centre per fault, m/s (illustrative worst case). */
export const NAIVE_DRIFT_SPEED_MPS = {
  CPU_OVERLOAD: 0.03,
  AI_DELAY: 0.05,
  AI_TERMINATION: 0.08,
} as const;
