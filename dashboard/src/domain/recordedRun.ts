/**
 * Recorded QNX VM runs (CSV) for the replay mode.
 *
 * This is a separate, small data model. A recorded row holds only what the
 * CSV holds; nothing is manufactured to fit the live TelemetryFrame
 * (latency, vitals, AI timing, heartbeat and supervisor state are not
 * recorded and are never filled in).
 *
 * Required CSV columns: cycle,t_ms,arm_x,arm_y,in_keepout,verdict,vx_sent,vy_sent
 * Columns are found by name. Any other column (for example decision_us, period_us,
 * prop_seq, prop_age_us in the S3 and S4 recordings) is ignored, listed in
 * `RecordedRun.extraColumns` and never displayed.
 */

export const RECORDED_COLUMNS = ['cycle', 't_ms', 'arm_x', 'arm_y', 'in_keepout', 'verdict', 'vx_sent', 'vy_sent'] as const;

/** Verdict codes written by the supervisor (src/supervisor_main.c). Exact meanings only; nothing else is inferred. */
export const VERDICT_LABEL: Record<RecordedVerdict, string> = {
  0: 'OK',
  1: 'Speed clamped',
  2: 'Stopped before the keep-out zone',
  3: 'Held: AI command late (V_HOLD_LATE)',
  4: 'Held: AI link lost (V_HOLD_LOST)',
};
export type RecordedVerdict = 0 | 1 | 2 | 3 | 4;
export const RECORDED_VERDICTS: readonly RecordedVerdict[] = [0, 1, 2, 3, 4];

const isRecordedVerdict = (v: number): v is RecordedVerdict => (RECORDED_VERDICTS as readonly number[]).includes(v);

/** Rectangular keep-out zone used by the supervisor (src/safety.c). */
export const RECORDED_KEEP_OUT = Object.freeze({ xMin: 0.3, xMax: 0.5, yMin: 0.2, yMax: 0.4 });

export interface RecordedRow {
  cycle: number;
  /** Original timestamp from the CSV (ms). */
  tMs: number;
  /** tMs minus the run's first tMs. */
  elapsedMs: number;
  armX: number;
  armY: number;
  /** Authoritative, as recorded. */
  inKeepOut: boolean;
  verdict: RecordedVerdict;
  vxSent: number;
  vySent: number;
}

export interface RecordedRun {
  label: string;
  /** CSV columns that replay does not read (everything except the required columns). */
  extraColumns: string[];
  rows: RecordedRow[];
  /** prefixKeepOut[i] = number of rows 0..i with in_keepout = 1. */
  prefixKeepOut: number[];
  durationMs: number;
  totals: { cycles: number; inKeepOut: number; verdicts: Record<RecordedVerdict, number>; maxX: number; minX: number; minY: number; maxY: number };
}

export type ParseOutcome = { ok: true; run: RecordedRun } | { ok: false; error: string };

export function parseRecordedRun(text: string, label: string): ParseOutcome {
  const fail = (error: string): ParseOutcome => ({ ok: false, error: `${label}: ${error}` });
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== '');
  if (lines.length < 2) return fail('no data rows');
  const header = (lines[0] ?? '').split(',').map((h) => h.trim());
  const missing = RECORDED_COLUMNS.filter((c) => !header.includes(c));
  if (missing.length) return fail(`missing column(s) ${missing.join(', ')}`);
  const col = Object.fromEntries(RECORDED_COLUMNS.map((c) => [c, header.indexOf(c)])) as Record<(typeof RECORDED_COLUMNS)[number], number>;

  const rows: RecordedRow[] = [];
  for (let i = 1; i < lines.length; i++) {
    const cells = (lines[i] ?? '').split(',');
    const num = (c: (typeof RECORDED_COLUMNS)[number]): number => {
      const raw = cells[col[c]];
      const v = raw === undefined || raw.trim() === '' ? NaN : Number(raw);
      return v;
    };
    const values = Object.fromEntries(RECORDED_COLUMNS.map((c) => [c, num(c)])) as Record<(typeof RECORDED_COLUMNS)[number], number>;
    const bad = RECORDED_COLUMNS.find((c) => !Number.isFinite(values[c]));
    if (bad) return fail(`line ${i + 1}: ${bad} is not a number`);
    if (!Number.isInteger(values.cycle)) return fail(`line ${i + 1}: cycle is not an integer`);
    if (values.in_keepout !== 0 && values.in_keepout !== 1) return fail(`line ${i + 1}: in_keepout must be 0 or 1`);
    if (!isRecordedVerdict(values.verdict)) return fail(`line ${i + 1}: unknown verdict ${values.verdict}`);
    const prev = rows[rows.length - 1];
    if (prev && values.cycle <= prev.cycle) return fail(`line ${i + 1}: cycle ${values.cycle} does not increase`);
    if (prev && values.t_ms < prev.tMs) return fail(`line ${i + 1}: t_ms ${values.t_ms} goes backwards`);
    const t0 = rows[0]?.tMs ?? values.t_ms;
    rows.push({
      cycle: values.cycle,
      tMs: values.t_ms,
      elapsedMs: values.t_ms - t0,
      armX: values.arm_x,
      armY: values.arm_y,
      inKeepOut: values.in_keepout === 1,
      verdict: values.verdict,
      vxSent: values.vx_sent,
      vySent: values.vy_sent,
    });
  }

  const prefixKeepOut: number[] = [];
  let count = 0;
  const verdicts: Record<RecordedVerdict, number> = { 0: 0, 1: 0, 2: 0, 3: 0, 4: 0 };
  for (const r of rows) {
    if (r.inKeepOut) count += 1;
    prefixKeepOut.push(count);
    verdicts[r.verdict] += 1;
  }
  const xs = rows.map((r) => r.armX);
  const ys = rows.map((r) => r.armY);
  return {
    ok: true,
    run: {
      label,
      extraColumns: header.filter((h) => h !== '' && !(RECORDED_COLUMNS as readonly string[]).includes(h)),
      rows,
      prefixKeepOut,
      durationMs: rows[rows.length - 1]?.elapsedMs ?? 0,
      totals: { cycles: rows.length, inKeepOut: count, verdicts, maxX: Math.max(...xs), minX: Math.min(...xs), minY: Math.min(...ys), maxY: Math.max(...ys) },
    },
  };
}

/** Index of the last row with elapsedMs <= elapsedMs (-1 before the first). Binary search. */
export function rowIndexAt(run: RecordedRun, elapsedMs: number): number {
  let lo = 0;
  let hi = run.rows.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if ((run.rows[mid]?.elapsedMs ?? Infinity) <= elapsedMs) {
      ans = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return ans;
}

/** Cycles inside keep-out among all rows reached so far (every row counted, none dropped). */
export function keepOutSoFar(run: RecordedRun, index: number): number {
  return index < 0 ? 0 : (run.prefixKeepOut[Math.min(index, run.rows.length - 1)] ?? 0);
}

/** Geometric check, used only to draw and test the rectangle; counts always use the recorded column. */
export function insideRecordedKeepOut(x: number, y: number): boolean {
  const k = RECORDED_KEEP_OUT;
  return x >= k.xMin && x <= k.xMax && y >= k.yMin && y <= k.yMax;
}
