import { memo, useMemo, useState } from 'react';
import { CircleAlert, Info, ListOrdered, OctagonAlert } from 'lucide-react';
import { formatClock } from '@/domain/format';
import { SEVERITIES, type SafetyEvent, type Severity } from '@/domain/telemetry';
import { Card } from '../primitives/Card';

const SEV: Record<Severity, { icon: typeof Info; cls: string; label: string }> = {
  info: { icon: Info, cls: 'text-info', label: 'INFO' },
  warning: { icon: CircleAlert, cls: 'text-warn', label: 'WARN' },
  critical: { icon: OctagonAlert, cls: 'text-danger', label: 'CRIT' },
};

type Filter = 'all' | Severity;

export interface EventLogProps {
  events: readonly SafetyEvent[];
  capacity: number;
}

export const EventLog = memo(function EventLog({ events, capacity }: EventLogProps) {
  const [filter, setFilter] = useState<Filter>('all');
  const visible = useMemo(() => (filter === 'all' ? events : events.filter((e) => e.severity === filter)), [events, filter]);
  const filters: Filter[] = ['all', ...SEVERITIES];

  return (
    <Card
      title="Safety event log"
      subtitle={`Newest first · keeps last ${capacity}`}
      icon={<ListOrdered size={14} />}
      testId="event-log"
      actions={
        <div className="flex flex-wrap gap-1" role="group" aria-label="Filter by severity">
          {filters.map((f) => (
            <button
              key={f}
              type="button"
              aria-pressed={filter === f}
              onClick={() => setFilter(f)}
              className={`min-h-11 min-w-11 rounded-sm border px-2.5 text-[11px] font-medium capitalize ${
                filter === f ? 'border-brand/60 bg-brand/10 text-brand' : 'border-line text-ink-muted hover:text-ink'
              }`}
            >
              {f}
            </button>
          ))}
        </div>
      }
      bodyClassName="p-0"
    >
      <div role="log" aria-live="polite" aria-relevant="additions" aria-label="Safety events" className="h-72 overflow-y-auto" tabIndex={0}>
        {visible.length === 0 ? (
          <p className="px-4 py-3 text-sm text-ink-faint">No events.</p>
        ) : (
          <ol className="divide-y divide-line/60">
            {visible.map((e) => {
              const s = SEV[e.severity];
              const Icon = s.icon;
              return (
                <li key={e.id} className="grid grid-cols-[5.5rem_3.5rem_1fr] items-start gap-2 px-4 py-1.5 text-xs sm:grid-cols-[5.5rem_3.5rem_5.5rem_1fr]">
                  <time className="font-mono tabular-nums text-ink-faint">{formatClock(e.tMs)}</time>
                  <span className={`flex items-center gap-1 font-mono font-semibold ${s.cls}`}>
                    <Icon size={12} aria-hidden="true" />
                    {s.label}
                  </span>
                  <span className="hidden font-mono uppercase text-ink-faint sm:block">{e.source}</span>
                  <span className="text-ink">{e.message}</span>
                </li>
              );
            })}
          </ol>
        )}
      </div>
    </Card>
  );
});
