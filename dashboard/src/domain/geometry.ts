import type { Circle, Vec2 } from './telemetry';

export function distance(a: Vec2, b: Vec2): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

export function isInsideCircle(p: Vec2, c: Circle): boolean {
  return distance(p, c.center) < c.radiusM;
}

export function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

export function lerp(a: Vec2, b: Vec2, t: number): Vec2 {
  const k = clamp(t, 0, 1);
  return { x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k };
}

/** Move from `from` toward `to` by at most `step` metres. */
export function moveToward(from: Vec2, to: Vec2, step: number): Vec2 {
  const d = distance(from, to);
  if (d <= step || d === 0) return { x: to.x, y: to.y };
  const k = step / d;
  return { x: from.x + (to.x - from.x) * k, y: from.y + (to.y - from.y) * k };
}

/**
 * Cosmetic elbow position for drawing a two-link arm that reaches `tip`.
 * The telemetry carries only the end-effector position, so the elbow is not
 * reported data. If the tip is out of reach, the arm is drawn straight.
 */
export function twoLinkElbow(base: Vec2, tip: Vec2, l1: number, l2: number): Vec2 {
  const dx = tip.x - base.x;
  const dy = tip.y - base.y;
  const d = Math.hypot(dx, dy);
  if (d === 0) return { x: base.x + l1, y: base.y };
  const reach = l1 + l2;
  if (d >= reach || d <= Math.abs(l1 - l2)) {
    return { x: base.x + (dx / d) * l1, y: base.y + (dy / d) * l1 };
  }
  const a = (l1 * l1 - l2 * l2 + d * d) / (2 * d);
  const h = Math.sqrt(Math.max(0, l1 * l1 - a * a));
  const mx = base.x + (a * dx) / d;
  const my = base.y + (a * dy) / d;
  // Elbow-up solution (consistent side for a stable drawing).
  return { x: mx - (h * dy) / d, y: my + (h * dx) / d };
}
