import { describe, expect, it } from 'vitest';
import { assertNever } from '@/domain/assertNever';
import { formatClock, formatDuration, formatMs } from '@/domain/format';
import { clamp, distance, isInsideCircle, lerp, moveToward, twoLinkElbow } from '@/domain/geometry';
import { decimateMax, niceAxisMax, summarizeSeries } from '@/domain/metrics';
import { classifyHeartRate, classifySpo2 } from '@/domain/vitals';

describe('geometry', () => {
  const zone = { center: { x: 0, y: 0 }, radiusM: 1 };
  it('point in circle is strict at the boundary', () => {
    expect(isInsideCircle({ x: 0.5, y: 0 }, zone)).toBe(true);
    expect(isInsideCircle({ x: 1, y: 0 }, zone)).toBe(false);
  });
  it('moveToward never overshoots', () => {
    expect(moveToward({ x: 0, y: 0 }, { x: 1, y: 0 }, 0.25)).toEqual({ x: 0.25, y: 0 });
    expect(moveToward({ x: 0, y: 0 }, { x: 1, y: 0 }, 5)).toEqual({ x: 1, y: 0 });
  });
  it('clamp, lerp and distance', () => {
    expect(clamp(5, 0, 1)).toBe(1);
    expect(lerp({ x: 0, y: 0 }, { x: 2, y: 2 }, 0.5)).toEqual({ x: 1, y: 1 });
    expect(distance({ x: 0, y: 0 }, { x: 3, y: 4 })).toBe(5);
  });
  it('two-link elbow keeps both link lengths when reachable', () => {
    const base = { x: 0, y: 0 };
    const tip = { x: 0.4, y: 0.3 };
    const e = twoLinkElbow(base, tip, 0.42, 0.36);
    expect(distance(base, e)).toBeCloseTo(0.42, 6);
    expect(distance(e, tip)).toBeCloseTo(0.36, 6);
  });
  it('two-link elbow draws a straight arm when out of reach', () => {
    const e = twoLinkElbow({ x: 0, y: 0 }, { x: 2, y: 0 }, 0.4, 0.4);
    expect(e).toEqual({ x: 0.4, y: 0 });
  });
});

describe('metrics', () => {
  it('summarises a window, skipping nulls', () => {
    expect(summarizeSeries([5, null, 12, 30, 9], 10)).toEqual({ current: 9, peak: 30, overCount: 2, sampleCount: 4 });
  });
  it('reports null current when the last sample is missing', () => {
    expect(summarizeSeries([5, null], 10).current).toBeNull();
    expect(summarizeSeries([], 10)).toEqual({ current: null, peak: null, overCount: 0, sampleCount: 0 });
  });
  it('decimateMax keeps peaks and gaps and bounds the length', () => {
    const rows = Array.from({ length: 600 }, (_, i) => ({ t: i, a: i === 301 ? 200 : 10, b: i >= 400 ? null : 5 }));
    const out = decimateMax(rows, 300, ['a', 'b'] as const);
    expect(out).toHaveLength(300);
    expect(Math.max(...out.map((r) => r.a ?? 0))).toBe(200);
    expect(out[out.length - 1]?.b).toBeNull();
    expect(out[0]?.b).toBe(5);
    expect(out[out.length - 1]?.t).toBe(599);
    expect(decimateMax(rows.slice(0, 5), 300, ['a'] as const)).toHaveLength(5);
    expect(decimateMax(rows, 0, ['a'] as const)).toEqual([]);
  });

  it('axis max keeps a 200 ms spike visible', () => {
    expect(niceAxisMax(208, 20)).toBeGreaterThanOrEqual(208);
    expect(niceAxisMax(null, 20)).toBeGreaterThanOrEqual(20);
    expect(niceAxisMax(10.4, 20)).toBe(25);
  });
});

describe('vitals (illustrative thresholds)', () => {
  it('classifies heart rate', () => {
    expect(classifyHeartRate(72)).toBe('normal');
    expect(classifyHeartRate(115)).toBe('warning');
    expect(classifyHeartRate(35)).toBe('critical');
  });
  it('classifies SpO2', () => {
    expect(classifySpo2(98)).toBe('normal');
    expect(classifySpo2(92)).toBe('warning');
    expect(classifySpo2(85)).toBe('critical');
  });
});

describe('format', () => {
  it('formats values', () => {
    expect(formatMs(null)).toBe('--');
    expect(formatMs(10.04)).toBe('10.0 ms');
    expect(formatClock(61234)).toBe('01:01.234');
    expect(formatDuration(450)).toBe('450 ms');
    expect(formatDuration(2500)).toBe('2.5 s');
  });
  it('assertNever throws', () => {
    expect(() => assertNever('x' as never)).toThrow();
  });
});
