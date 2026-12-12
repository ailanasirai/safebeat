import { memo } from 'react';
import { Bot } from 'lucide-react';
import { twoLinkElbow } from '@/domain/geometry';
import type { TelemetryFrame, Vec2 } from '@/domain/telemetry';
import { Card } from '../primitives/Card';
import { SERIES } from '../theme';

// View bounds in metres (assumed base frame). Provisional until the simulator's frame is agreed.
const X_MIN = -0.1;
const X_MAX = 0.66;
const Y_MIN = -0.06;
const Y_MAX = 0.62;
const SCALE = 500; // px per metre in viewBox units
const W = (X_MAX - X_MIN) * SCALE;
const H = (Y_MAX - Y_MIN) * SCALE;
const BASE: Vec2 = { x: 0, y: 0 };
// Cosmetic link lengths. Only the end-effector position is telemetry.
const L1 = 0.42;
const L2 = 0.36;

const sx = (x: number) => (x - X_MIN) * SCALE;
const sy = (y: number) => (Y_MAX - y) * SCALE;

function Arm({ tip, color, dashed, label }: { tip: Vec2; color: string; dashed?: boolean; label: string }) {
  const e = twoLinkElbow(BASE, tip, L1, L2);
  const pts = `${sx(BASE.x)},${sy(BASE.y)} ${sx(e.x)},${sy(e.y)} ${sx(tip.x)},${sy(tip.y)}`;
  return (
    <g aria-label={label}>
      <polyline points={pts} fill="none" stroke={color} strokeWidth={dashed ? 5 : 9} strokeLinecap="round" strokeLinejoin="round" strokeDasharray={dashed ? '10 7' : undefined} opacity={dashed ? 0.85 : 1} />
      <circle cx={sx(e.x)} cy={sy(e.y)} r={dashed ? 5 : 7} fill="#0b0f14" stroke={color} strokeWidth={2.5} />
      <circle cx={sx(tip.x)} cy={sy(tip.y)} r={dashed ? 7 : 9} fill={color} stroke="#0b0f14" strokeWidth={2} />
    </g>
  );
}

export interface RobotViewProps {
  frame: TelemetryFrame | null;
  mock: boolean;
  historical?: boolean;
}

export const RobotView = memo(function RobotView({ frame, mock, historical = false }: RobotViewProps) {
  const violated = frame?.naive.insideKeepOut ?? false;
  const safebeatInside = frame?.safebeat.insideKeepOut ?? false;
  const anyInside = violated || safebeatInside;
  const keepOutText = !frame
    ? 'No position data.'
    : [violated && 'Naive arm is inside the patient keep-out zone.', safebeatInside && 'SafeBeat arm is inside the patient keep-out zone.']
        .filter(Boolean)
        .join(' ') || 'Both arms reported clear of the patient keep-out zone.';
  const keepOutLine = historical && frame ? `Last reported (not current): ${keepOutText}` : keepOutText;
  const status = !frame
    ? 'Waiting for telemetry.'
    : `SafeBeat arm at (${frame.safebeat.arm.x.toFixed(2)}, ${frame.safebeat.arm.y.toFixed(2)}) m${frame.safebeat.insideKeepOut ? ', inside keep-out zone' : ', clear of keep-out zone'}. ` +
      `Naive arm at (${frame.naive.arm.x.toFixed(2)}, ${frame.naive.arm.y.toFixed(2)}) m${violated ? ', INSIDE keep-out zone' : ', clear of keep-out zone'}.`;

  const grid: number[] = [];
  for (let v = 0; v <= 0.6 + 1e-9; v += 0.1) grid.push(Math.round(v * 10) / 10);

  return (
    <Card title="Robot workspace" subtitle="Top view · metres (assumed) · elbow drawn for illustration" icon={<Bot size={14} />} mock={mock} stale={historical} testId="robot-view">
      <svg viewBox={`0 0 ${W} ${H}`} className="mx-auto block h-auto max-h-[380px] w-full" role="img" aria-labelledby="robot-title robot-desc">
        <title id="robot-title">Robot arm workspace</title>
        <desc id="robot-desc">{status}</desc>
        <rect x={0} y={0} width={W} height={H} fill="#0d131a" />
        {grid.map((g) => (
          <g key={g}>
            <line x1={sx(g)} y1={0} x2={sx(g)} y2={H} stroke={SERIES.grid} strokeWidth={1} />
            <line x1={0} y1={sy(g)} x2={W} y2={sy(g)} stroke={SERIES.grid} strokeWidth={1} />
            <text x={sx(g) + 3} y={H - 4} fontSize={10} fill={SERIES.axis}>{g.toFixed(1)}</text>
            {g > 0 && <text x={3} y={sy(g) - 3} fontSize={10} fill={SERIES.axis}>{g.toFixed(1)}</text>}
          </g>
        ))}

        {frame && (
          <>
            <g data-testid="keep-out" data-violated={violated}>
              <circle
                cx={sx(frame.keepOut.center.x)}
                cy={sy(frame.keepOut.center.y)}
                r={frame.keepOut.radiusM * SCALE}
                fill={violated ? 'rgba(239,68,68,0.22)' : 'rgba(239,68,68,0.08)'}
                stroke="#ef4444"
                strokeWidth={violated ? 3 : 1.5}
                strokeDasharray={violated ? undefined : '6 5'}
              />
              {/* Labels sit below the zone so an arm marker inside the zone never covers them. */}
              <text x={sx(frame.keepOut.center.x)} y={sy(frame.keepOut.center.y) + frame.keepOut.radiusM * SCALE + 15} textAnchor="middle" fontSize={11} fontWeight={600} fill="#fca5a5" letterSpacing={1}>
                PATIENT KEEP-OUT
              </text>
              {violated && (
                <text x={sx(frame.keepOut.center.x)} y={sy(frame.keepOut.center.y) + frame.keepOut.radiusM * SCALE + 31} textAnchor="middle" fontSize={12} fontWeight={700} fill="#ef4444">
                  NAIVE VIOLATION
                </text>
              )}
            </g>

            <g aria-label="Target" stroke="#e6edf3" strokeWidth={1.5}>
              <circle cx={sx(frame.target.x)} cy={sy(frame.target.y)} r={10} fill="none" />
              <line x1={sx(frame.target.x) - 15} y1={sy(frame.target.y)} x2={sx(frame.target.x) + 15} y2={sy(frame.target.y)} />
              <line x1={sx(frame.target.x)} y1={sy(frame.target.y) - 15} x2={sx(frame.target.x)} y2={sy(frame.target.y) + 15} />
            </g>

            <rect x={sx(BASE.x) - 16} y={sy(BASE.y) - 12} width={32} height={24} rx={3} fill="#18212c" stroke="#6b7886" />
            <Arm tip={frame.naive.arm} color={SERIES.naive} dashed label="Naive arm" />
            <Arm tip={frame.safebeat.arm} color={SERIES.safebeat} label="SafeBeat arm" />
          </>
        )}
      </svg>
      <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-ink-muted" aria-hidden="true">
        <span className="flex items-center gap-1.5"><span className="inline-block h-1 w-5 rounded" style={{ background: SERIES.safebeat }} />SafeBeat arm</span>
        <span className="flex items-center gap-1.5"><span className="inline-block h-0 w-5 border-t-2 border-dashed" style={{ borderColor: SERIES.naive }} />Naive arm</span>
        <span className="flex items-center gap-1.5"><span className="inline-block h-3 w-3 rounded-full border border-dashed border-danger" />Keep-out zone</span>
        <span className="flex items-center gap-1.5"><span className="font-mono text-ink">⊕</span>Target</span>
      </div>
      <p className={`mt-1 text-xs font-semibold ${anyInside ? 'text-danger' : 'text-ink-faint'}`} data-testid="robot-keepout-text">
        {keepOutLine}
      </p>
    </Card>
  );
});
