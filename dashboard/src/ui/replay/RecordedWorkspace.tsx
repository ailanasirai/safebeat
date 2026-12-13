import { memo } from 'react';
import { RECORDED_KEEP_OUT, type RecordedRun } from '@/domain/recordedRun';

export interface Bounds {
  xMin: number;
  xMax: number;
  yMin: number;
  yMax: number;
}

/** One shared coordinate range covering every recorded position of both runs and the keep-out zone. */
export function workspaceBounds(runs: readonly RecordedRun[]): Bounds {
  const k = RECORDED_KEEP_OUT;
  const pad = 0.05;
  return {
    xMin: Math.min(k.xMin, ...runs.map((r) => r.totals.minX)) - pad,
    xMax: Math.max(k.xMax, ...runs.map((r) => r.totals.maxX)) + pad,
    yMin: Math.min(k.yMin, ...runs.map((r) => r.totals.minY)) - pad,
    yMax: Math.max(k.yMax, ...runs.map((r) => r.totals.maxY)) + pad,
  };
}

const SCALE = 600; // px per metre, identical on both axes and for both runs

export interface RecordedWorkspaceProps {
  run: RecordedRun;
  index: number;
  bounds: Bounds;
  color: string;
  testId: string;
}

/** Recorded arm path up to the current row, current position and the rectangular keep-out zone. */
export const RecordedWorkspace = memo(function RecordedWorkspace({ run, index, bounds, color, testId }: RecordedWorkspaceProps) {
  const w = (bounds.xMax - bounds.xMin) * SCALE;
  const h = (bounds.yMax - bounds.yMin) * SCALE;
  const sx = (x: number) => (x - bounds.xMin) * SCALE;
  const sy = (y: number) => (bounds.yMax - y) * SCALE;
  const k = RECORDED_KEEP_OUT;
  const reached = index < 0 ? [] : run.rows.slice(0, index + 1);
  const cur = reached[reached.length - 1];
  const inside = cur?.inKeepOut ?? false;
  const ticks: number[] = [];
  for (let v = Math.ceil(bounds.xMin * 10) / 10; v <= bounds.xMax + 1e-9; v += 0.1) ticks.push(Math.round(v * 10) / 10);

  return (
    <svg viewBox={`0 0 ${w} ${h + 18}`} className="block h-auto w-full" role="img" aria-label={`${run.label} recorded arm path`} data-testid={testId} data-inside={inside}>
      <rect x={0} y={0} width={w} height={h} fill="#0d131a" />
      {ticks.map((t) => (
        <g key={t}>
          <line x1={sx(t)} y1={0} x2={sx(t)} y2={h} stroke="#243140" strokeWidth={1} />
          <text x={sx(t)} y={h + 13} fontSize={10} fill="#8794a2" textAnchor="middle">
            {t.toFixed(1)}
          </text>
        </g>
      ))}
      <rect
        data-testid={`${testId}-keepout`}
        x={sx(k.xMin)}
        y={sy(k.yMax)}
        width={(k.xMax - k.xMin) * SCALE}
        height={(k.yMax - k.yMin) * SCALE}
        fill={inside ? 'rgba(239,68,68,0.25)' : 'rgba(239,68,68,0.08)'}
        stroke="#ef4444"
        strokeWidth={inside ? 3 : 1.5}
        strokeDasharray={inside ? undefined : '6 5'}
      />
      <text x={sx((k.xMin + k.xMax) / 2)} y={sy(k.yMax) + 13} textAnchor="middle" fontSize={10} fontWeight={600} fill="#fca5a5">
        KEEP-OUT
      </text>
      {reached.length > 1 && (
        <polyline points={reached.map((r) => `${sx(r.armX)},${sy(r.armY)}`).join(' ')} fill="none" stroke={color} strokeWidth={3} strokeLinecap="round" opacity={0.8} />
      )}
      {cur && <circle cx={sx(cur.armX)} cy={sy(cur.armY)} r={8} fill={color} stroke="#0b0f14" strokeWidth={2} />}
    </svg>
  );
});
