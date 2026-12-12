import { memo } from 'react';
import { Cpu, Hourglass, PowerOff, Zap } from 'lucide-react';
import { FAULT_DESCRIPTION, FAULT_LABEL, FAULT_SCENARIO } from '@/domain/constants';
import { FAULT_KINDS, type FaultKind } from '@/domain/telemetry';
import { Card } from '../primitives/Card';

const ICON: Record<FaultKind, typeof Cpu> = {
  CPU_OVERLOAD: Cpu,
  AI_DELAY: Hourglass,
  AI_TERMINATION: PowerOff,
};

export interface FaultControlsProps {
  activeFaults: readonly FaultKind[];
  pending: readonly string[];
  /** Whether the availability policy allows fault injection now. */
  connected: boolean;
  /** Policy explanation when not allowed. */
  unavailableReason?: string;
  error: string | null;
  onInject(fault: FaultKind): void;
}

export const FaultControls = memo(function FaultControls({ activeFaults, pending, connected, unavailableReason, error, onInject }: FaultControlsProps) {
  return (
    <Card title="Fault injection" subtitle="Same fault applied to both designs" icon={<Zap size={14} />} testId="fault-controls">
      <div className="grid gap-2 sm:grid-cols-3 lg:grid-cols-1 xl:grid-cols-3">
        {FAULT_KINDS.map((f) => {
          const Icon = ICON[f];
          const active = activeFaults.includes(f);
          const busy = pending.includes(`INJECT_FAULT:${f}`);
          return (
            <button
              key={f}
              type="button"
              aria-pressed={active}
              aria-describedby={`fault-desc-${f}`}
              disabled={!connected || busy || active}
              onClick={() => onInject(f)}
              className={`group flex min-h-16 flex-col items-start gap-1 rounded-md border px-3 py-2.5 text-left transition-colors disabled:cursor-not-allowed ${
                active
                  ? 'border-warn bg-warn/15 text-warn'
                  : 'border-line bg-raised text-ink hover:border-warn/60 hover:bg-warn/5 disabled:opacity-40'
              }`}
            >
              <span className="flex w-full items-center gap-2">
                <Icon size={16} aria-hidden="true" />
                <span className="text-sm font-semibold">{FAULT_LABEL[f]}</span>
                <span className="ml-auto font-mono text-[10px] text-ink-faint">{FAULT_SCENARIO[f]}</span>
              </span>
              <span id={`fault-desc-${f}`} className="text-[11px] text-ink-muted">
                {active ? 'Active' : busy ? 'Sending…' : FAULT_DESCRIPTION[f]}
              </span>
            </button>
          );
        })}
      </div>
      <p className="mt-2 min-h-4 text-[11px]" role="status">
        {!connected ? (
          <span className="text-warn">Fault controls unavailable: {unavailableReason ?? 'telemetry not connected'}.</span>
        ) : error ? (
          <span className="text-danger">{error}</span>
        ) : (
          <span className="text-ink-faint">Use Clear faults to end an injected fault.</span>
        )}
      </p>
    </Card>
  );
});
