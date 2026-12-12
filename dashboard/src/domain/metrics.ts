export interface SeriesSummary {
  current: number | null;
  peak: number | null;
  overCount: number;
  sampleCount: number;
}

/** Summarise a window of samples. null samples (no data) are skipped. */
export function summarizeSeries(values: readonly (number | null)[], threshold: number): SeriesSummary {
  let peak: number | null = null;
  let overCount = 0;
  let sampleCount = 0;
  for (const v of values) {
    if (v === null) continue;
    sampleCount += 1;
    if (peak === null || v > peak) peak = v;
    if (v > threshold) overCount += 1;
  }
  const last = values.length > 0 ? values[values.length - 1] : undefined;
  return { current: last ?? null, peak, overCount, sampleCount };
}

export interface SeriesPoint {
  t: number;
  /** null means no data (gap). A line is never drawn across a null. */
  v: number | null;
}

/**
 * Gap-preserving downsampling for drawing one series (D01 SB-003, D02 A02-05).
 *
 * Input is split into `buckets` equal chronological buckets. Inside a bucket,
 * every run of valid samples emits its maximum (at that sample's time), and
 * every gap emits a null at its first missing sample, plus a second null at
 * its last missing sample when the bucket ends inside that gap.
 *
 * Guarantees for any bucket size: output is strictly chronological; every
 * run of missing data produces a null between the valid runs around it, so a
 * line never connects two valid points across missing data and nothing is
 * interpolated; every valid run keeps its maximum, so peaks and over-target
 * samples survive. Each output point comes from a distinct input sample, so
 * the output never exceeds the input length. A bucket without gaps emits one
 * point. Input at or below `buckets` points is returned unchanged.
 */
export function decimateSeries(points: readonly SeriesPoint[], buckets: number): SeriesPoint[] {
  if (buckets <= 0) return [];
  if (points.length <= buckets) return points.slice();
  const size = Math.ceil(points.length / buckets);
  const out: SeriesPoint[] = [];
  for (let start = 0; start < points.length; start += size) {
    const end = Math.min(points.length, start + size);
    let runBest: SeriesPoint | null = null;
    let gapStart: SeriesPoint | null = null;
    let gapLast: SeriesPoint | null = null;
    for (let i = start; i < end; i++) {
      const p = points[i];
      if (!p) continue;
      if (p.v === null) {
        if (runBest) {
          out.push({ t: runBest.t, v: runBest.v });
          runBest = null;
        }
        if (!gapStart) {
          gapStart = p;
          out.push({ t: p.t, v: null });
        }
        gapLast = p;
      } else {
        gapStart = null;
        gapLast = null;
        if (!runBest || (runBest.v !== null && p.v > runBest.v)) runBest = p;
      }
    }
    if (runBest) out.push({ t: runBest.t, v: runBest.v });
    if (gapStart && gapLast && gapLast !== gapStart) out.push({ t: gapLast.t, v: null });
  }
  return out;
}
/** Y-axis upper bound that keeps every sample (including a 200 ms spike) visible. */
export function niceAxisMax(peak: number | null, floor: number): number {
  const base = Math.max(floor, peak ?? 0) * 1.15;
  const steps = [10, 20, 25, 50, 100];
  const mag = 10 ** Math.floor(Math.log10(base));
  for (const s of steps) {
    const candidate = (s * mag) / 10;
    if (candidate >= base) return candidate;
  }
  return 10 * mag;
}
