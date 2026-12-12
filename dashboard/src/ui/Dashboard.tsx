import { useCallback, useMemo } from 'react';
import { EVENT_CAPACITY } from '@/domain/constants';
import type { FaultKind } from '@/domain/telemetry';
import { isOpen } from '@/domain/ordering';
import { commandAvailability, faultGroupAvailability, type PolicyInputs } from '@/state/commandPolicy';
import { useCommands, useDashboardState } from '@/state/hooks';
import { Footer } from './layout/Footer';
import { Header } from './layout/Header';
import { MockBanner } from './layout/MockBanner';
import { StateAnnouncer } from './layout/StateAnnouncer';
import { TelemetryHealthBanner } from './layout/TelemetryHealthBanner';
import { ComparisonPanel } from './panels/ComparisonPanel';
import { EventLog } from './panels/EventLog';
import { FaultControls } from './panels/FaultControls';
import { LatencyCharts } from './panels/LatencyCharts';
import { RecoveryControls } from './panels/RecoveryControls';
import { RobotView } from './panels/RobotView';
import { SupervisorPanel } from './panels/SupervisorPanel';
import { VitalsPanel } from './panels/VitalsPanel';

/**
 * Layout. DOM order equals the mobile stacking order (DR11.2); the desktop
 * grid places panels with explicit column spans.
 *
 * Telemetry health (connection, freshness, validity) is shown separately from
 * the reported supervisor state. When health is not 'live', all data panels
 * show their values as last known (historical), never as current.
 */
export function Dashboard() {
  const state = useDashboardState();
  const { send, now, staleAfterMs } = useCommands();
  const mock = state.source === 'mock';
  const frame = state.latest;
  const connected = state.status === 'connected';
  const historical = state.health !== 'live';
  const rejected = useMemo(() => Object.values(state.rejectedFrames).reduce((a, b) => a + b, 0), [state.rejectedFrames]);
  const activeFaults = frame?.activeFaults ?? [];
  const naiveDown = frame?.naive.status === 'CONTROL_LOOP_DOWN';

  // Availability policy (D02, DR14.12): the same rules the provider enforces synchronously.
  const policy: PolicyInputs = {
    health: state.health,
    status: state.status,
    open: isOpen(state.lifecycle),
    sessionAuthorized: state.lifecycle.sessionId !== null,
    currentState: !historical && frame ? frame.supervisor.state : null,
    pendingKeys: state.pending,
  };
  const faults = faultGroupAvailability(policy);
  const recover = commandAvailability({ type: 'REQUEST_RECOVERY' }, { ...policy, pendingKeys: policy.pendingKeys.filter((k) => k !== 'REQUEST_RECOVERY') });
  const clear = commandAvailability({ type: 'CLEAR_FAULTS' }, { ...policy, pendingKeys: policy.pendingKeys.filter((k) => k !== 'CLEAR_FAULTS') });
  const reset = commandAvailability({ type: 'RESET_SCENARIO' }, { ...policy, pendingKeys: policy.pendingKeys.filter((k) => k !== 'RESET_SCENARIO') });

  const onInject = useCallback((fault: FaultKind) => void send({ type: 'INJECT_FAULT', fault }), [send]);
  const onRecover = useCallback(() => void send({ type: 'REQUEST_RECOVERY' }), [send]);
  const onClear = useCallback(() => void send({ type: 'CLEAR_FAULTS' }), [send]);
  const onReset = useCallback(() => void send({ type: 'RESET_SCENARIO' }), [send]);

  return (
    <div className="min-h-screen bg-surface text-ink">
      {mock && <MockBanner />}
      <Header
        source={state.source}
        status={state.status}
        tMs={frame?.tMs ?? null}
        seq={frame?.seq ?? null}
        droppedFrames={state.droppedFrames}
        rejectedFrames={rejected}
        health={state.health}
      />
      <TelemetryHealthBanner
        health={state.health}
        lastValidAtMs={state.lastValidAtMs}
        lastScenarioTMs={frame?.tMs ?? null}
        invalidSinceValid={state.invalidSinceValid}
        staleAfterMs={staleAfterMs}
        now={now}
      />
      <StateAnnouncer state={frame?.supervisor.state ?? null} health={state.health} />
      <main className="grid grid-cols-1 gap-3 p-3 lg:grid-cols-12 lg:gap-4 lg:p-4" data-testid="dashboard-grid">
        <div className="lg:col-span-4" data-panel="supervisor">
          <SupervisorPanel frame={frame} mock={mock} historical={historical} />
        </div>
        <div className="lg:col-span-5" data-panel="faults">
          <FaultControls
            activeFaults={activeFaults}
            pending={state.pending}
            connected={faults.allowed}
            unavailableReason={faults.allowed ? undefined : faults.reason}
            error={state.lastError}
            onInject={onInject}
          />
        </div>
        <div className="lg:col-span-3" data-panel="recovery">
          <RecoveryControls
            state={frame?.supervisor.state ?? null}
            faultsActive={activeFaults.length > 0 || naiveDown}
            activeFaults={activeFaults}
            connected={connected}
            recoverAllowed={recover.allowed || recover.reason === 'Recover is available in SAFE STOP'}
            recoverBlockedReason={recover.allowed ? undefined : recover.reason}
            clearAllowed={clear.allowed}
            resetAllowed={reset.allowed}
            pending={state.pending}
            onRecover={onRecover}
            onClearFaults={onClear}
            onReset={onReset}
          />
        </div>
        <div className="lg:col-span-12" data-panel="latency">
          <LatencyCharts history={state.chartHistory} timing={frame?.timing ?? null} mock={mock} historical={historical} />
        </div>
        <div className="lg:col-span-7" data-panel="comparison">
          <ComparisonPanel frame={frame} mock={mock} historical={historical} />
        </div>
        <div className="lg:col-span-5" data-panel="robot">
          <RobotView frame={frame} mock={mock} historical={historical} />
        </div>
        <div className="lg:col-span-4" data-panel="vitals">
          <VitalsPanel vitals={frame?.vitals ?? null} history={state.chartHistory} mock={mock} historical={historical} />
        </div>
        <div className="lg:col-span-8" data-panel="events">
          <EventLog events={state.events} capacity={EVENT_CAPACITY} />
        </div>
      </main>
      <Footer timing={frame?.timing ?? null} />
    </div>
  );
}
