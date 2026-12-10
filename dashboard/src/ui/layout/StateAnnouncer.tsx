import { STATE_LABEL } from '@/domain/constants';
import type { SupervisorState } from '@/domain/telemetry';

/**
 * Screen-reader announcements for supervisor state. Content only changes when
 * the state changes, so live regions do not re-announce on every frame.
 * SAFE STOP uses an assertive region; other states use a polite region.
 */
export function StateAnnouncer({ state }: { state: SupervisorState | null }) {
  return (
    <>
      <p className="sr-only" aria-live="polite" data-testid="announce-polite">
        {state && state !== 'SAFE_STOP' ? `Supervisor state ${STATE_LABEL[state]}` : ''}
      </p>
      <p className="sr-only" aria-live="assertive" role="alert" data-testid="announce-assertive">
        {state === 'SAFE_STOP' ? 'Supervisor state SAFE STOP. Robot stopped.' : ''}
      </p>
    </>
  );
}
