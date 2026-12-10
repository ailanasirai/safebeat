import { memo, useState } from 'react';
import { Eraser, LifeBuoy, RotateCcw, Wrench } from 'lucide-react';
import { FAULT_LABEL } from '@/domain/constants';
import type { FaultKind, SupervisorState } from '@/domain/telemetry';
import { Button } from '../primitives/Button';
import { Card } from '../primitives/Card';

export interface RecoveryControlsProps {
  state: SupervisorState | null;
  faultsActive: boolean;
  /** Reported active faults, used to explain what Recover will and will not clear. */
  activeFaults?: readonly FaultKind[];
  connected: boolean;
  /** Availability policy results (D02). Default: allowed. */
  recoverAllowed?: boolean;
  clearAllowed?: boolean;
  resetAllowed?: boolean;
  /** Explanation shown when Recover is blocked by the policy. */
  recoverBlockedReason?: string;
  pending: readonly string[];
  onRecover(): void;
  onClearFaults(): void;
  onReset(): void;
}

export const RecoveryControls = memo(function RecoveryControls({
  state,
  faultsActive,
  activeFaults = [],
  connected,
  recoverAllowed = true,
  clearAllowed = true,
  resetAllowed = true,
  recoverBlockedReason,
  pending,
  onRecover,
  onClearFaults,
  onReset,
}: RecoveryControlsProps) {
  const [confirming, setConfirming] = useState(false);
  const canRecover = connected && recoverAllowed && state === 'SAFE_STOP' && !pending.includes('REQUEST_RECOVERY');
  const canClear = connected && clearAllowed && faultsActive && !pending.includes('CLEAR_FAULTS');
  const canReset = connected && resetAllowed && !pending.includes('RESET_SCENARIO');

  const hint =
    state === 'SAFE_STOP'
      ? recoverAllowed
        ? recoveryHint(activeFaults)
        : `Recover unavailable: ${recoverBlockedReason ?? 'telemetry is not live'}.`
      : 'Recover is available in SAFE STOP.';
  const handleReset = () => {
    if (faultsActive && !confirming) {
      setConfirming(true);
      return;
    }
    setConfirming(false);
    onReset();
  };

  return (
    <Card title="Recovery" subtitle="Provisional semantics" icon={<Wrench size={14} />} testId="recovery-controls">
      <div className="flex flex-col gap-2">
        <Button variant="primary" icon={<LifeBuoy size={16} />} disabled={!canRecover} onClick={onRecover}>
          Recover
        </Button>
        <Button icon={<Eraser size={16} />} disabled={!canClear} onClick={onClearFaults}>
          Clear faults
        </Button>
        {confirming ? (
          <div className="flex gap-2" role="group" aria-label="Confirm reset">
            <Button variant="danger" className="flex-1" onClick={handleReset} autoFocus>
              Confirm reset
            </Button>
            <Button className="flex-1" onClick={() => setConfirming(false)}>
              Cancel
            </Button>
          </div>
        ) : (
          <Button icon={<RotateCcw size={16} />} disabled={!canReset} onClick={handleReset}>
            Reset scenario
          </Button>
        )}
      </div>
      <p className="mt-2 text-[11px] text-ink-faint" data-testid="recovery-hint">
        {confirming ? 'A fault is active. Reset clears all faults, history and the event log.' : hint}
      </p>
    </Card>
  );
});

/**
 * Explains the provisional mock recovery: Recover restarts SafeBeat's AI
 * process, which ends an AI termination fault. Other injected faults stay
 * active. CPU overload alone re-validates to DEGRADED; an active AI delay
 * fails re-validation and returns to SAFE STOP.
 */
function recoveryHint(active: readonly FaultKind[]): string {
  const others = active.filter((f) => f !== 'AI_TERMINATION');
  const restart = active.includes('AI_TERMINATION') ? 'Recover restarts the AI (ends the AI process termination) and re-validates.' : 'Recover restarts the AI and re-validates.';
  if (others.length === 0) return restart;
  const names = others.map((f) => FAULT_LABEL[f]).join(' and ');
  const outcome = others.includes('AI_DELAY')
    ? 're-validation fails and returns to SAFE STOP. Use Clear faults to remove it before recovering.'
    : 're-validation returns to DEGRADED until it is cleared.';
  return `${restart} ${names} stays active, so ${outcome}`;
}