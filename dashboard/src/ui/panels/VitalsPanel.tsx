import { memo, useMemo } from 'react';
import { CircleAlert, CircleCheck, HeartPulse, OctagonAlert } from 'lucide-react';
import { classifyHeartRate, classifySpo2, type VitalStatus } from '@/domain/vitals';
import type { Vitals } from '@/domain/telemetry';
import type { HistorySample } from '@/state/dashboardReducer';
import { Card } from '../primitives/Card';
import { Sparkline } from '../primitives/Sparkline';
import { VITAL_CLASSES } from '../theme';

const TREND_SAMPLES = 120;

const STATUS_ICON: Record<VitalStatus, typeof CircleCheck> = {
  normal: CircleCheck,
  warning: CircleAlert,
  critical: OctagonAlert,
};

function Tile(props: { label: string; value: string; unit: string; status: VitalStatus; trend: number[]; min: number; max: number; color: string; testId: string }) {
  const Icon = STATUS_ICON[props.status];
  return (
    <div className="rounded-md border border-line bg-raised p-3" data-testid={props.testId}>
      <div className="flex items-center justify-between">
        <span className="text-[11px] uppercase tracking-wider text-ink-muted">{props.label}</span>
        <span className={`flex items-center gap-1 text-[11px] font-semibold uppercase ${VITAL_CLASSES[props.status]}`}>
          <Icon size={12} aria-hidden="true" />
          {props.status}
        </span>
      </div>
      <p className="mt-1 font-mono text-3xl font-semibold tabular-nums text-ink">
        {props.value}
        <span className="ml-1 text-sm font-normal text-ink-muted">{props.unit}</span>
      </p>
      <div className="mt-1">
        <Sparkline values={props.trend} min={props.min} max={props.max} color={props.color} />
      </div>
    </div>
  );
}

export interface VitalsPanelProps {
  vitals: Vitals | null;
  history: readonly HistorySample[];
  mock: boolean;
  historical?: boolean;
}

export const VitalsPanel = memo(function VitalsPanel({ vitals, history, mock, historical = false }: VitalsPanelProps) {
  const recent = useMemo(() => history.slice(-TREND_SAMPLES), [history]);
  const hrTrend = useMemo(() => recent.map((h) => h.heartRateBpm), [recent]);
  const spTrend = useMemo(() => recent.map((h) => h.spo2Pct), [recent]);

  return (
    <Card title="Patient vitals" subtitle="SIMULATED · illustrative thresholds, not clinical" icon={<HeartPulse size={14} />} mock={mock} stale={historical} testId="vitals-panel">
      {!vitals ? (
        <p className="text-sm text-ink-muted">Waiting for telemetry…</p>
      ) : (
        <div className="grid grid-cols-2 gap-3">
          <Tile label="Heart rate" value={vitals.heartRateBpm.toFixed(0)} unit="bpm" status={classifyHeartRate(vitals.heartRateBpm)} trend={hrTrend} min={50} max={100} color="#f87171" testId="vital-hr" />
          <Tile label="SpO₂" value={vitals.spo2Pct.toFixed(1)} unit="%" status={classifySpo2(vitals.spo2Pct)} trend={spTrend} min={90} max={100} color="#60a5fa" testId="vital-spo2" />
        </div>
      )}
    </Card>
  );
});
