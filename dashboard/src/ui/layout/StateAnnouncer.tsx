import { STATE_LABEL } from '@/domain/constants';
import type { SupervisorState } from '@/domain/telemetry';
import type { TelemetryHealth } from '@/state/dashboardReducer';

const HEALTH_TEXT: Record<TelemetryHealth, string> = {
  live: 'live',
  stale: 'stale',
  invalid: 'invalid',
  'no-data': 'not yet received',
  disconnected: 'disconnected',
  unavailable: 'unavailable',
};

/**
 * Screen-reader announcements for supervisor state. Content changes only when
 * the state or telemetry health changes, so live regions do not re-announce
 * on every frame. A live SAFE STOP uses the assertive region; everything else,
 * including loss of telemetry, uses the polite region.
 */
export function StateAnnouncer({ state, health = 'live' }: { state: SupervisorState | null; health?: TelemetryHealth }) {
  const live = health === 'live';
  let polite = '';
  if (!live) {
    polite = `Telemetry ${HEALTH_TEXT[health]}. Current supervisor state unknown.${state ? ` Last reported ${STATE_LABEL[state]}.` : ''}`;
  } else if (state && state !== 'SAFE_STOP') {
    polite = `Supervisor state ${STATE_LABEL[state]}`;
  }
  return (
    <>
      <p className="sr-only" aria-live="polite" data-testid="announce-polite">
        {polite}
      </p>
      <p className="sr-only" aria-live="assertive" role="alert" data-testid="announce-assertive">
        {live && state === 'SAFE_STOP' ? 'Supervisor state SAFE STOP. Robot stopped.' : ''}
      </p>
    </>
  );
}
