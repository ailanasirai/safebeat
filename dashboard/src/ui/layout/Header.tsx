import { memo } from 'react';
import { Activity } from 'lucide-react';
import { formatClock } from '@/domain/format';
import type { ConnectionStatus, TelemetrySource } from '@/domain/telemetry';
import type { TelemetryHealth } from '@/state/dashboardReducer';

const HEALTH: Record<TelemetryHealth, { label: string; cls: string }> = {
  live: { label: 'LIVE', cls: 'border-ok/60 text-ok' },
  stale: { label: 'STALE', cls: 'border-warn/70 text-warn' },
  invalid: { label: 'INVALID', cls: 'border-warn/70 text-warn' },
  'no-data': { label: 'NO DATA', cls: 'border-line text-ink-muted' },
  disconnected: { label: 'DISCONNECTED', cls: 'border-danger/70 text-danger' },
  unavailable: { label: 'UNAVAILABLE', cls: 'border-danger/70 text-danger' },
};

const STATUS: Record<ConnectionStatus, { label: string; cls: string }> = {
  idle: { label: 'Idle', cls: 'border-line text-ink-muted' },
  connecting: { label: 'Connecting', cls: 'border-info/60 text-info' },
  connected: { label: 'Connected', cls: 'border-ok/60 text-ok' },
  lost: { label: 'Connection lost', cls: 'border-danger/70 text-danger' },
  error: { label: 'Source unavailable', cls: 'border-danger/70 text-danger' },
};

export interface HeaderProps {
  source: TelemetrySource;
  status: ConnectionStatus;
  tMs: number | null;
  seq: number | null;
  droppedFrames: number;
  /** Well-formed frames rejected by the ordering policy (duplicate, out of order, ended session). */
  rejectedFrames?: number;
  health?: TelemetryHealth;
}

export const Header = memo(function Header({ source, status, tMs, seq, droppedFrames, rejectedFrames = 0, health = 'live' }: HeaderProps) {
  const hs = HEALTH[health];
  const s = STATUS[status];
  return (
    <header className="flex flex-wrap items-center gap-x-6 gap-y-2 border-b border-line px-4 py-3 lg:px-6">
      <div className="flex items-center gap-3">
        <span className="flex h-9 w-9 items-center justify-center rounded-md border border-brand/50 bg-brand/10 text-brand">
          <Activity size={20} aria-hidden="true" />
        </span>
        <div>
          <h1 className="text-lg font-bold leading-tight tracking-tight text-ink">
            SafeBeat <span className="font-normal text-ink-muted">Supervisor Monitor</span>
          </h1>
          <p className="text-[11px] text-ink-faint">Safety layer for an AI-assisted simulated medical robot · QNX 8.0</p>
        </div>
      </div>
      <dl className="ml-auto flex flex-wrap items-center gap-x-5 gap-y-1 text-xs">
        <div className="flex items-center gap-2">
          <dt className="text-ink-faint">Source</dt>
          <dd className="font-mono font-semibold uppercase text-ink" data-testid="header-source">{source}</dd>
        </div>
        <div className="flex items-center gap-2">
          <dt className="text-ink-faint">Link</dt>
          <dd className={`rounded-sm border px-1.5 py-0.5 font-mono text-[11px] font-semibold ${s.cls}`} data-testid="header-status">{s.label}</dd>
        </div>
        <div className="flex items-center gap-2">
          <dt className="text-ink-faint">Scenario time</dt>
          <dd className="font-mono tabular-nums text-ink">{tMs === null ? '--' : formatClock(tMs)}</dd>
        </div>
        <div className="hidden items-center gap-2 sm:flex">
          <dt className="text-ink-faint">Frame</dt>
          <dd className="font-mono tabular-nums text-ink">{seq ?? '--'}</dd>
        </div>
        <div className="flex items-center gap-2">
          <dt className="text-ink-faint">Telemetry</dt>
          <dd className={`rounded-sm border px-1.5 py-0.5 font-mono text-[11px] font-semibold ${hs.cls}`} data-testid="header-health">{hs.label}</dd>
        </div>
        <div className="flex items-center gap-2">
          <dt className="text-ink-faint" title="Frames that failed validation">Invalid</dt>
          <dd className={`font-mono tabular-nums ${droppedFrames > 0 ? 'text-warn' : 'text-ink'}`} data-testid="header-dropped">{droppedFrames}</dd>
        </div>
        <div className="flex items-center gap-2">
          <dt className="text-ink-faint" title="Frames rejected as duplicate, out of order or from an ended session">Rejected</dt>
          <dd className={`font-mono tabular-nums ${rejectedFrames > 0 ? 'text-warn' : 'text-ink'}`} data-testid="header-rejected">{rejectedFrames}</dd>
        </div>
      </dl>
    </header>
  );
});
