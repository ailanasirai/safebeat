import { memo } from 'react';
import { Shield } from 'lucide-react';
import { FAULT_LABEL, STATE_DESCRIPTION, STATE_LABEL, STATE_ORDER } from '@/domain/constants';
import { formatDuration, formatMs } from '@/domain/format';
import type { TelemetryFrame } from '@/domain/telemetry';
import { Card } from '../primitives/Card';
import { StateIcon } from '../primitives/StateIcon';
import { STATE_CLASSES } from '../theme';

const RULE_NAME: Record<string, string> = {
  R1: 'Late command',
  R2: 'Unsafe command',
  R3: 'Keep-out zone',
  R4: 'Vitals anomaly',
  R5: 'AI lost',
};

const LINK_CLASS = { RESPONDING: 'text-ok', LATE: 'text-warn', LOST: 'text-danger' } as const;

export interface SupervisorPanelProps {
  frame: TelemetryFrame | null;
  mock: boolean;
  /** True when telemetry is not live: the state is shown as last reported, not current. */
  historical?: boolean;
}

/** Displays the supervisor state exactly as reported by telemetry. */
export const SupervisorPanel = memo(function SupervisorPanel({ frame, mock, historical = false }: SupervisorPanelProps) {
  if (!frame) {
    return (
      <Card title="Supervisor status" icon={<Shield size={14} />} mock={mock} testId="supervisor-panel">
        <p className="text-sm text-ink-muted">Waiting for telemetry…</p>
      </Card>
    );
  }
  const { state, sinceMs, reason, activeRule } = frame.supervisor;
  const c = STATE_CLASSES[state];
  const inState = frame.tMs - sinceMs;

  return (
    <Card
      title="Supervisor status"
      subtitle={historical ? 'Last reported value, not current' : 'Reported by the trusted supervisor'}
      icon={<Shield size={14} />}
      mock={mock}
      stale={historical}
      testId="supervisor-panel"
    >
      {historical ? (
        <div
          className="flex items-center gap-4 rounded-md border-2 border-dashed border-ink-faint bg-raised px-4 py-3"
          data-testid="supervisor-state"
          data-state={state}
          data-historical="true"
        >
          <span className="text-ink-muted">
            <StateIcon state={state} size={40} />
          </span>
          <div className="min-w-0">
            <p className="text-[11px] font-semibold uppercase tracking-wider text-warn">Last reported · current state unknown</p>
            <p className="font-mono text-2xl font-bold leading-tight tracking-wide text-ink-muted">{STATE_LABEL[state]}</p>
            <p className="mt-1 text-xs text-ink-muted">Telemetry is not current. Do not treat this as the present supervisor state.</p>
          </div>
        </div>
      ) : (
        <div
          className={`flex items-center gap-4 rounded-md border-2 px-4 py-3 ${c.border} ${c.bg} ${state === 'SAFE_STOP' ? 'motion-safe:animate-pulse-slow' : ''}`}
          data-testid="supervisor-state"
          data-state={state}
          data-historical="false"
        >
          <span className={c.text}>
            <StateIcon state={state} size={40} />
          </span>
          <div className="min-w-0">
            <p className={`font-mono text-3xl font-bold leading-none tracking-wide ${c.text}`}>{STATE_LABEL[state]}</p>
            <p className="mt-1 text-xs text-ink-muted">{STATE_DESCRIPTION[state]}</p>
          </div>
        </div>
      )}

      <ol className="mt-3 grid grid-cols-4 gap-1" aria-label="Supervisor state sequence">
        {STATE_ORDER.map((s) => {
          const active = s === state;
          return (
            <li
              key={s}
              aria-current={active && !historical ? 'step' : undefined}
              className={`flex items-center justify-center gap-1 rounded-sm border px-1 py-1 text-[10px] font-semibold tracking-wide ${
                active
                  ? historical
                    ? 'border-dashed border-ink-faint text-ink-muted'
                    : STATE_CLASSES[s].solid + ' border-transparent'
                  : 'border-line text-ink-faint'
              }`}
            >
              <StateIcon state={s} size={11} />
              <span className="truncate">{STATE_LABEL[s]}</span>
            </li>
          );
        })}
      </ol>

      <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-2 text-xs">
        <div>
          <dt className="text-ink-faint">Time in state</dt>
          <dd className="font-mono text-ink" data-testid="time-in-state">{formatDuration(inState)}</dd>
        </div>
        <div>
          <dt className="text-ink-faint">Safety rule</dt>
          <dd className="font-mono text-ink" data-testid="active-rule">
            {activeRule ? `${activeRule} · ${RULE_NAME[activeRule] ?? ''}` : 'None'}
          </dd>
        </div>
        <div className="col-span-2">
          <dt className="text-ink-faint">Reason</dt>
          <dd className="text-ink" data-testid="state-reason">{reason ?? 'Operating normally'}</dd>
        </div>
        <div>
          <dt className="text-ink-faint">AI planner link</dt>
          <dd className={`font-mono font-semibold ${LINK_CLASS[frame.ai.link]}`} data-testid="ai-link">{frame.ai.link}</dd>
        </div>
        <div>
          <dt className="text-ink-faint">AI heartbeat age</dt>
          <dd className="font-mono text-ink">{formatMs(frame.ai.heartbeatAgeMs, 0)}</dd>
        </div>
        <div className="col-span-2">
          <dt className="text-ink-faint">Active faults</dt>
          <dd className="font-mono text-ink" data-testid="active-faults">
            {frame.activeFaults.length ? frame.activeFaults.map((f) => FAULT_LABEL[f]).join(', ') : 'None'}
          </dd>
        </div>
      </dl>
    </Card>
  );
});
