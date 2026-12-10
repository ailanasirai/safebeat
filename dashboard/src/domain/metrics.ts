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

/**
 * Reduce rows to at most `maxPoints` for drawing. Each bucket keeps the time
 * of its last row and the max of each key (so peaks survive). A key is null
 * only when every row in the bucket is null (gaps survive).
 */
export function decimateMax<K extends string, R extends { t: number } & Record<K, number | null>>(
  rows: readonly R[],
  maxPoints: number,
  keys: readonly K[],
): R[] {
  if (maxPoints <= 0) return [];
  if (rows.length <= maxPoints) return rows.slice();
  const size = Math.ceil(rows.length / maxPoints);
  const out: R[] = [];
  for (let start = 0; start < rows.length; start += size) {
    const bucket = rows.slice(start, start + size);
    const lastRow = bucket[bucket.length - 1];
    if (!lastRow) continue;
    const merged = { ...lastRow };
    for (const k of keys) {
      let best: number | null = null;
      for (const r of bucket) {
        const v = r[k];
        if (v !== null && (best === null || v > best)) best = v;
      }
      (merged as Record<K, number | null>)[k] = best;
    }
    out.push(merged);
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
