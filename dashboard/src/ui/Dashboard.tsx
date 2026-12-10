import { useCallback } from 'react';
import { EVENT_CAPACITY } from '@/domain/constants';
import type { FaultKind } from '@/domain/telemetry';
import { useCommands, useDashboardState } from '@/state/hooks';
import { Footer } from './layout/Footer';
import { Header } from './layout/Header';
import { MockBanner } from './layout/MockBanner';
import { StateAnnouncer } from './layout/StateAnnouncer';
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
 */
export function Dashboard() {
  const state = useDashboardState();
  const { send } = useCommands();
  const mock = state.source === 'mock';
  const frame = state.latest;
  const connected = state.status === 'connected';

  const onInject = useCallback((fault: FaultKind) => void send({ type: 'INJECT_FAULT', fault }), [send]);
  const onRecover = useCallback(() => void send({ type: 'REQUEST_RECOVERY' }), [send]);
  const onClear = useCallback(() => void send({ type: 'CLEAR_FAULTS' }), [send]);
  const onReset = useCallback(() => void send({ type: 'RESET_SCENARIO' }), [send]);

  return (
    <div className="min-h-screen bg-surface text-ink">
      {mock && <MockBanner />}
      <Header source={state.source} status={state.status} tMs={frame?.tMs ?? null} seq={frame?.seq ?? null} droppedFrames={state.droppedFrames} />
      <StateAnnouncer state={frame?.supervisor.state ?? null} />
      <main className="grid grid-cols-1 gap-3 p-3 lg:grid-cols-12 lg:gap-4 lg:p-4" data-testid="dashboard-grid">
        <div className="lg:col-span-4" data-panel="supervisor">
          <SupervisorPanel frame={frame} mock={mock} />
        </div>
        <div className="lg:col-span-5" data-panel="faults">
          <FaultControls
            activeFaults={frame?.activeFaults ?? []}
            pending={state.pending}
            connected={connected}
            error={state.lastError}
            onInject={onInject}
          />
        </div>
        <div className="lg:col-span-3" data-panel="recovery">
          <RecoveryControls
            state={frame?.supervisor.state ?? null}
            faultsActive={(frame?.activeFaults.length ?? 0) > 0}
            connected={connected}
            pending={state.pending}
            onRecover={onRecover}
            onClearFaults={onClear}
            onReset={onReset}
          />
        </div>
        <div className="lg:col-span-12" data-panel="latency">
          <LatencyCharts history={state.history} timing={frame?.timing ?? null} mock={mock} />
        </div>
        <div className="lg:col-span-7" data-panel="comparison">
          <ComparisonPanel frame={frame} mock={mock} />
        </div>
        <div className="lg:col-span-5" data-panel="robot">
          <RobotView frame={frame} mock={mock} />
        </div>
        <div className="lg:col-span-4" data-panel="vitals">
          <VitalsPanel vitals={frame?.vitals ?? null} history={state.history} mock={mock} />
        </div>
        <div className="lg:col-span-8" data-panel="events">
          <EventLog events={state.events} capacity={EVENT_CAPACITY} />
        </div>
      </main>
      <Footer timing={frame?.timing ?? null} />
    </div>
  );
}
