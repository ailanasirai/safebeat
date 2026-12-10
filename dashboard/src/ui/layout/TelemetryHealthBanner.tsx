import { useEffect, useState } from 'react';
import { CircleAlert, Unplug, WifiOff } from 'lucide-react';
import { formatClock } from '@/domain/format';
import type { TelemetryHealth } from '@/state/dashboardReducer';

const TITLE: Record<Exclude<TelemetryHealth, 'live'>, string> = {
  stale: 'TELEMETRY STALE',
  invalid: 'TELEMETRY INVALID',
  'no-data': 'WAITING FOR TELEMETRY',
  disconnected: 'TELEMETRY DISCONNECTED',
  unavailable: 'TELEMETRY SOURCE UNAVAILABLE',
};

function reason(health: Exclude<TelemetryHealth, 'live'>, staleAfterMs: number, invalid: number): string {
  switch (health) {
    case 'stale':
      return `No valid in-order frame for more than ${staleAfterMs} ms.`;
    case 'invalid':
      return `Recent frames failed validation (${invalid} since the last valid frame).`;
    case 'no-data':
      return 'No valid frame received yet. No supervisor state is known.';
    case 'disconnected':
      return 'The telemetry link is down.';
    case 'unavailable':
      return 'The telemetry source reported an error.';
  }
}

export interface TelemetryHealthBannerProps {
  health: TelemetryHealth;
  lastValidAtMs: number | null;
  lastScenarioTMs: number | null;
  invalidSinceValid: number;
  staleAfterMs: number;
  now: () => number;
}

/**
 * Shows telemetry health separately from the reported supervisor state.
 * When telemetry is not live, every value on screen is last known, not
 * current. The dashboard is an observer and does not infer a safe state.
 */
export function TelemetryHealthBanner({ health, lastValidAtMs, lastScenarioTMs, invalidSinceValid, staleAfterMs, now }: TelemetryHealthBannerProps) {
  const live = health === 'live';
  const [, setTick] = useState(0);
  useEffect(() => {
    if (live) return;
    const id = setInterval(() => setTick((n) => n + 1), 500);
    return () => clearInterval(id);
  }, [live]);

  if (live) {
    return (
      <p className="sr-only" data-testid="telemetry-health" data-health="live">
        Telemetry live
      </p>
    );
  }

  const ageS = lastValidAtMs === null ? null : Math.max(0, (now() - lastValidAtMs) / 1000);
  const Icon = health === 'disconnected' ? Unplug : health === 'unavailable' ? WifiOff : CircleAlert;
  return (
    <div
      role="alert"
      data-testid="telemetry-health"
      data-health={health}
      className="mx-3 mt-3 flex flex-wrap items-start gap-x-3 gap-y-1 rounded-md border-2 border-dashed border-warn/70 bg-warn/10 px-4 py-2.5 text-sm text-ink lg:mx-4"
    >
      <Icon size={18} aria-hidden="true" className="mt-0.5 shrink-0 text-warn" />
      <div className="min-w-0 flex-1">
        <p className="font-mono font-bold tracking-wide text-warn">{TITLE[health]}</p>
        <p>
          {reason(health, staleAfterMs, invalidSinceValid)} Values below are last known, not current. Current supervisor state is unknown.
        </p>
        <p className="text-xs text-ink-muted">
          {ageS === null
            ? 'No valid frame received.'
            : `Last valid frame received ${ageS < 10 ? ageS.toFixed(1) : ageS.toFixed(0)} s ago${lastScenarioTMs === null ? '' : ` (scenario time ${formatClock(lastScenarioTMs)})`}.`}{' '}
          The dashboard only observes; it does not change or infer the supervisor state.
        </p>
      </div>
    </div>
  );
}
