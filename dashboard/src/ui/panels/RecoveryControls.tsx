import { memo, useState } from 'react';
import { Eraser, LifeBuoy, RotateCcw, Wrench } from 'lucide-react';
import type { SupervisorState } from '@/domain/telemetry';
import { Button } from '../primitives/Button';
import { Card } from '../primitives/Card';

export interface RecoveryControlsProps {
  state: SupervisorState | null;
  faultsActive: boolean;
  connected: boolean;
  pending: readonly string[];
  onRecover(): void;
  onClearFaults(): void;
  onReset(): void;
}

export const RecoveryControls = memo(function RecoveryControls({
  state,
  faultsActive,
  connected,
  pending,
  onRecover,
  onClearFaults,
  onReset,
}: RecoveryControlsProps) {
  const [confirming, setConfirming] = useState(false);
  const canRecover = connected && state === 'SAFE_STOP' && !pending.includes('REQUEST_RECOVERY');
  const canClear = connected && faultsActive && !pending.includes('CLEAR_FAULTS');
  const canReset = connected && !pending.includes('RESET_SCENARIO');

  const hint =
    state === 'SAFE_STOP'
      ? faultsActive
        ? 'Clear faults first, then recover. Recovery restarts the AI and re-validates.'
        : 'Recover restarts the AI and re-validates.'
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
      <p className="mt-2 text-[11px] text-ink-faint">
        {confirming ? 'A fault is active. Reset clears all faults, history and the event log.' : hint}
      </p>
    </Card>
  );
});
