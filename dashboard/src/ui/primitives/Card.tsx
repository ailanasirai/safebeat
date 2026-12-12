import { useId, type ReactNode } from 'react';
import { MockTag } from './MockTag';

export interface CardProps {
  title: string;
  icon?: ReactNode;
  subtitle?: string;
  mock?: boolean;
  /** Telemetry is not live: content is last known, not current. */
  stale?: boolean;
  actions?: ReactNode;
  className?: string;
  bodyClassName?: string;
  children: ReactNode;
  testId?: string;
}

export function Card({ title, icon, subtitle, mock = false, stale = false, actions, className = '', bodyClassName = '', children, testId }: CardProps) {
  const id = useId();
  return (
    <section
      aria-labelledby={id}
      data-testid={testId}
      className={`flex h-full min-w-0 flex-col rounded-md border bg-panel ${stale ? 'border-dashed border-warn/60' : 'border-line'} ${className}`}
    >
      <header className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-2.5">
        {icon && <span className="text-ink-muted" aria-hidden="true">{icon}</span>}
        <div className="min-w-[10rem] flex-1">
          <h2 id={id} className="truncate text-xs font-semibold uppercase tracking-[0.12em] text-ink">
            {title}
          </h2>
          {subtitle && <p className="truncate text-[11px] text-ink-faint">{subtitle}</p>}
        </div>
        {actions}
        {stale && (
          <span className="rounded-sm border border-dashed border-warn px-1.5 py-0.5 font-mono text-[10px] font-semibold tracking-wider text-warn" data-testid="stale-tag">
            LAST KNOWN
          </span>
        )}
        {mock && <MockTag />}
      </header>
      <div className={`min-w-0 flex-1 p-4 ${bodyClassName}`}>{children}</div>
    </section>
  );
}
