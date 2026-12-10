import { memo, useMemo } from 'react';
import { Activity } from 'lucide-react';
import { CartesianGrid, Line, LineChart, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { MARKER_TOLERANCE_MS } from '@/domain/constants';
import { formatMs } from '@/domain/format';
import { decimateSeries, niceAxisMax, summarizeSeries, type SeriesPoint, type SeriesSummary } from '@/domain/metrics';
import type { TimingTargets } from '@/domain/telemetry';
import type { HistorySample } from '@/state/dashboardReducer';
import { Card } from '../primitives/Card';
import { SERIES } from '../theme';

/** Buckets per series for drawing. Gap-preserving; at most 4 points per bucket. */
const DRAW_BUCKETS = 300;

type SeriesKey = 'safebeatPeriodMs' | 'naivePeriodMs' | 'aiLatencyMs';

interface SeriesSpec {
  key: SeriesKey;
  name: string;
  color: string;
  width: number;
}

interface DotProps {
  cx?: number | null;
  cy?: number | null;
  value?: number | null;
  index?: number;
}

/** Line dot renderer that draws a diamond only for samples above `threshold`. */
function overDiamond(threshold: number, color: string) {
  function OverDiamond({ cx, cy, value, index }: DotProps) {
    if (typeof cx !== 'number' || typeof cy !== 'number' || !Number.isFinite(cx) || !Number.isFinite(cy)) return null;
    if (typeof value !== 'number' || value <= threshold) return null;
    const r = 3.5;
    return <path key={`d-${index}`} d={`M${cx},${cy - r}L${cx + r},${cy}L${cx},${cy + r}L${cx - r},${cy}Z`} fill={color} stroke="#0b0f14" strokeWidth={0.75} />;
  }
  return OverDiamond;
}

function Stat({ label, value, tone = 'text-ink' }: { label: string; value: string; tone?: string }) {
  return (
    <div className="min-w-0">
      <dt className="truncate text-[10px] uppercase tracking-wider text-ink-faint">{label}</dt>
      <dd className={`whitespace-nowrap font-mono text-sm tabular-nums ${tone}`}>{value}</dd>
    </div>
  );
}

function StatRow({ name, color, summary, refLabel, testId }: { name: string; color: string; summary: SeriesSummary; refLabel: string; testId: string }) {
  return (
    <div className="flex flex-col gap-1 sm:flex-row sm:items-center sm:gap-3" data-testid={testId}>
      <span className="flex shrink-0 items-center gap-1.5 text-xs text-ink-muted sm:w-28">
        <span className="inline-block h-0.5 w-4" style={{ background: color }} aria-hidden="true" />
        {name}
      </span>
      <dl className="grid flex-1 grid-cols-3 gap-2">
        <Stat label="Current" value={formatMs(summary.current)} />
        <Stat label="Peak" value={formatMs(summary.peak)} />
        <Stat label={`Over ${refLabel}`} value={String(summary.overCount)} tone={summary.overCount > 0 ? 'text-warn' : 'text-ink'} />
      </dl>
    </div>
  );
}

/** Five equal integer steps (axis max from niceAxisMax is always divisible by 5). */
function axisTicks(max: number): number[] {
  return [0, 1, 2, 3, 4, 5].map((i) => (max / 5) * i);
}

const axisProps = { stroke: SERIES.axis, tick: { fill: SERIES.axis, fontSize: 10 }, tickLine: false } as const;

interface TimingChartProps {
  data: SeriesPoint[][];
  series: SeriesSpec[];
  reference: number;
  referenceLabel: string;
  markerThreshold: number;
  yMax: number;
  noValueText: string;
}

const TimingChart = memo(function TimingChart({ data, series, reference, referenceLabel, markerThreshold, yMax, noValueText }: TimingChartProps) {
  const dots = useMemo(() => series.map((s) => overDiamond(markerThreshold, s.color)), [series, markerThreshold]);
  return (
    <ResponsiveContainer width="100%" height="100%">
      <LineChart margin={{ top: 8, right: 12, bottom: 0, left: -8 }}>
        <CartesianGrid stroke={SERIES.grid} strokeDasharray="2 4" vertical={false} />
        <XAxis dataKey="t" type="number" allowDecimals={false} domain={['dataMin', 'dataMax']} tickFormatter={(v: number) => `${v.toFixed(0)}s`} allowDuplicatedCategory={false} {...axisProps} />
        <YAxis domain={[0, yMax]} ticks={axisTicks(yMax)} width={36} {...axisProps} />
        <Tooltip
          isAnimationActive={false}
          contentStyle={{ background: '#111821', border: '1px solid #243140', fontSize: 12 }}
          labelFormatter={(v) => `t = ${Number(v).toFixed(2)} s`}
          formatter={(v) => (typeof v === 'number' ? `${v.toFixed(2)} ms` : noValueText)}
        />
        <ReferenceLine
          y={reference}
          stroke={SERIES.reference}
          strokeDasharray="6 4"
          label={{ value: referenceLabel, position: 'insideTopRight', fill: SERIES.reference, fontSize: 10 }}
        />
        {series.map((s, i) => (
          <Line
            key={s.key}
            name={s.name}
            data={data[i]}
            type="linear"
            dataKey="v"
            stroke={s.color}
            strokeWidth={s.width}
            isAnimationActive={false}
            connectNulls={false}
            dot={dots[i]}
            activeDot={false}
          />
        ))}
      </LineChart>
    </ResponsiveContainer>
  );
});

const LOOP_SERIES: SeriesSpec[] = [
  { key: 'naivePeriodMs', name: 'Naive', color: SERIES.naive, width: 1.5 },
  { key: 'safebeatPeriodMs', name: 'SafeBeat', color: SERIES.safebeat, width: 2 },
];
const AI_SERIES: SeriesSpec[] = [{ key: 'aiLatencyMs', name: 'AI latency', color: SERIES.ai, width: 1.5 }];

function seriesOf(history: readonly HistorySample[], key: SeriesKey): SeriesPoint[] {
  return history.map((h) => ({ t: h.tMs / 1000, v: h[key] }));
}

export interface LatencyChartsProps {
  /** Throttled chart history (DashboardState.chartHistory). */
  history: readonly HistorySample[];
  timing: TimingTargets | null;
  mock: boolean;
  historical?: boolean;
}

/**
 * Timing graphs. Threshold rules (see MARKER_TOLERANCE_MS in domain/constants):
 * "Over N ms" counts samples strictly above the target that telemetry reports.
 * Diamonds mark loop-period samples more than MARKER_TOLERANCE_MS over target,
 * as the caption states. AI-latency diamonds use the validity window with no
 * tolerance. Neither count is a deadline miss.
 */
export const LatencyCharts = memo(function LatencyCharts({ history, timing, mock, historical = false }: LatencyChartsProps) {
  const periodTarget = timing?.controlLoopPeriodMs ?? 10;
  const validity = timing?.aiCommandValidityMs ?? 50;

  const raw = useMemo(
    () => ({
      safebeat: history.map((h) => h.safebeatPeriodMs),
      naive: history.map((h) => h.naivePeriodMs),
      ai: history.map((h) => h.aiLatencyMs),
    }),
    [history],
  );
  const sb = useMemo(() => summarizeSeries(raw.safebeat, periodTarget), [raw, periodTarget]);
  const nv = useMemo(() => summarizeSeries(raw.naive, periodTarget), [raw, periodTarget]);
  const ai = useMemo(() => summarizeSeries(raw.ai, validity), [raw, validity]);

  const loopData = useMemo(() => LOOP_SERIES.map((s) => decimateSeries(seriesOf(history, s.key), DRAW_BUCKETS)), [history]);
  const aiData = useMemo(() => AI_SERIES.map((s) => decimateSeries(seriesOf(history, s.key), DRAW_BUCKETS)), [history]);

  const loopMax = niceAxisMax(Math.max(sb.peak ?? 0, nv.peak ?? 0), periodTarget * 2);
  const aiMax = niceAxisMax(ai.peak, validity * 2);
  const first = history[0];
  const last = history[history.length - 1];
  const windowS = first && last ? ((last.tMs - first.tMs) / 1000).toFixed(0) : '0';

  return (
    <Card
      title="Timing"
      subtitle={`Rolling window · ${history.length} samples · ${windowS} s`}
      icon={<Activity size={14} />}
      mock={mock}
      stale={historical}
      testId="latency-charts"
    >
      <div className="grid gap-6 lg:grid-cols-2">
        <figure className="min-w-0" aria-labelledby="loop-chart-title">
          <figcaption id="loop-chart-title" className="mb-1 flex flex-wrap items-baseline gap-x-2">
            <span className="text-sm font-semibold text-ink">Control-loop period</span>
            <span className="text-[11px] text-ink-faint">
              ms · Naive vs SafeBeat · reference {periodTarget} ms target · ◆ more than {MARKER_TOLERANCE_MS} ms over target
            </span>
          </figcaption>
          <div className="h-56 w-full" aria-hidden="true">
            <TimingChart
              data={loopData}
              series={LOOP_SERIES}
              reference={periodTarget}
              referenceLabel={`${periodTarget} ms target`}
              markerThreshold={periodTarget + MARKER_TOLERANCE_MS}
              yMax={loopMax}
              noValueText="no cycle"
            />
          </div>
          <div className="mt-2 space-y-1.5">
            <StatRow name="SafeBeat" color={SERIES.safebeat} summary={sb} refLabel={`${periodTarget} ms`} testId="stats-safebeat" />
            <StatRow name="Naive" color={SERIES.naive} summary={nv} refLabel={`${periodTarget} ms`} testId="stats-naive" />
          </div>
          <p className="mt-1 text-[10px] text-ink-faint">
            “Over {periodTarget} ms” counts window samples with a period strictly above the target. These are observed periods, not deadline misses (see the comparison panel).
          </p>
        </figure>

        <figure className="min-w-0" aria-labelledby="ai-chart-title">
          <figcaption id="ai-chart-title" className="mb-1 flex flex-wrap items-baseline gap-x-2">
            <span className="text-sm font-semibold text-ink">AI response latency</span>
            <span className="text-[11px] text-ink-faint">ms · Shared AI planner · reference {validity} ms validity window · ◆ over window · gaps = no response</span>
          </figcaption>
          <div className="h-56 w-full" aria-hidden="true">
            <TimingChart
              data={aiData}
              series={AI_SERIES}
              reference={validity}
              referenceLabel={`${validity} ms validity`}
              markerThreshold={validity}
              yMax={aiMax}
              noValueText="no response"
            />
          </div>
          <div className="mt-2 space-y-1.5">
            <StatRow name="AI planner" color={SERIES.ai} summary={ai} refLabel={`${validity} ms`} testId="stats-ai" />
          </div>
        </figure>
      </div>
    </Card>
  );
});
