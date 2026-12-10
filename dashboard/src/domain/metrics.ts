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

/** Points emitted per bucket at most: lead max, gap, rest max, trailing gap. */
export const MAX_POINTS_PER_BUCKET = 4;

/**
 * Gap-preserving downsampling for drawing one series.
 *
 * Input is split into `buckets` equal chronological buckets. Each bucket emits:
 * - no nulls: its maximum sample, at that sample's time (peaks and
 *   over-target samples survive);
 * - with nulls: the max of the valid samples before the first null, a null
 *   at the first null's time, the max of the valid samples after it, and a
 *   trailing null when the bucket ends in a gap.
 *
 * Guarantees: output is strictly chronological. Every bucket that contains
 * missing data emits a null, so a line never connects two valid points with
 * missing data between them, and nothing is interpolated. The bucket maximum
 * is always kept. Output size is at most buckets * MAX_POINTS_PER_BUCKET.
 * Input at or below `buckets` points is returned unchanged.
 */
export function decimateSeries(points: readonly SeriesPoint[], buckets: number): SeriesPoint[] {
  if (buckets <= 0) return [];
  if (points.length <= buckets) return points.slice();
  const size = Math.ceil(points.length / buckets);
  const out: SeriesPoint[] = [];
  for (let start = 0; start < points.length; start += size) {
    const end = Math.min(points.length, start + size);
    let lead: SeriesPoint | null = null;
    let rest: SeriesPoint | null = null;
    let firstNull: SeriesPoint | null = null;
    let lastNull: SeriesPoint | null = null;
    for (let i = start; i < end; i++) {
      const p = points[i];
      if (!p) continue;
      if (p.v === null) {
        if (!firstNull) firstNull = p;
        lastNull = p;
      } else if (!firstNull) {
        if (!lead || (lead.v !== null && p.v > lead.v)) lead = p;
      } else if (!rest || (rest.v !== null && p.v > rest.v)) {
        rest = p;
      }
    }
    if (lead) out.push({ t: lead.t, v: lead.v });
    if (firstNull) out.push({ t: firstNull.t, v: null });
    if (rest) out.push({ t: rest.t, v: rest.v });
    if (lastNull && lastNull !== firstNull && (!rest || lastNull.t > rest.t)) out.push({ t: lastNull.t, v: null });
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
