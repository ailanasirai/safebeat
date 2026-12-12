import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { SafetyEvent } from '@/domain/telemetry';
import type { HistorySample } from '@/state/dashboardReducer';
import { ComparisonPanel } from '@/ui/panels/ComparisonPanel';
import { EventLog } from '@/ui/panels/EventLog';
import { FaultControls } from '@/ui/panels/FaultControls';
import { LatencyCharts } from '@/ui/panels/LatencyCharts';
import { RecoveryControls } from '@/ui/panels/RecoveryControls';
import { RobotView } from '@/ui/panels/RobotView';
import { SupervisorPanel } from '@/ui/panels/SupervisorPanel';
import { VitalsPanel } from '@/ui/panels/VitalsPanel';
import { MockBanner } from '@/ui/layout/MockBanner';
import { StateAnnouncer } from '@/ui/layout/StateAnnouncer';
import { Footer } from '@/ui/layout/Footer';
import { INITIAL_TIMING } from '@/domain/constants';
import { makeFrame, makePath } from '../helpers/frames';

describe('SupervisorPanel', () => {
  it('shows the reported state with text, rule and reason', () => {
    const frame = makeFrame({
      tMs: 3000,
      supervisor: { state: 'SAFE_STOP', sinceMs: 1000, reason: 'AI heartbeat missing', activeRule: 'R5' },
      activeFaults: ['AI_TERMINATION'],
    });
    render(<SupervisorPanel frame={frame} mock />);
    const badge = screen.getByTestId('supervisor-state');
    expect(badge).toHaveAttribute('data-state', 'SAFE_STOP');
    expect(within(badge).getByText('SAFE STOP')).toBeInTheDocument();
    expect(screen.getByTestId('active-rule')).toHaveTextContent('R5 · AI lost');
    expect(screen.getByTestId('state-reason')).toHaveTextContent('AI heartbeat missing');
    expect(screen.getByTestId('time-in-state')).toHaveTextContent('2.0 s');
    expect(screen.getByTestId('active-faults')).toHaveTextContent('AI process termination');
    expect(screen.getByText('MOCK')).toBeInTheDocument();
  });

  it.each(['NORMAL', 'DEGRADED', 'RECOVER'] as const)('marks %s as the current step', (state) => {
    render(<SupervisorPanel frame={makeFrame({ supervisor: { state, sinceMs: 0, reason: null, activeRule: null } })} mock={false} />);
    const current = screen.getByRole('list', { name: 'Supervisor state sequence' }).querySelector('[aria-current="step"]');
    expect(current).toHaveTextContent(state === 'RECOVER' ? 'RECOVER' : state);
    expect(screen.queryByText('MOCK')).not.toBeInTheDocument();
  });

  it('shows a waiting message without telemetry', () => {
    render(<SupervisorPanel frame={null} mock />);
    expect(screen.getByText(/Waiting for telemetry/)).toBeInTheDocument();
  });
});

describe('FaultControls', () => {
  it('renders the three faults and sends the selected one', () => {
    const onInject = vi.fn();
    render(<FaultControls activeFaults={[]} pending={[]} connected error={null} onInject={onInject} />);
    for (const name of ['CPU overload', 'AI delay 200 ms', 'AI process termination']) {
      expect(screen.getByRole('button', { name: new RegExp(name) })).toBeEnabled();
    }
    fireEvent.click(screen.getByRole('button', { name: /AI delay 200 ms/ }));
    expect(onInject).toHaveBeenCalledWith('AI_DELAY');
  });

  it('marks active faults pressed and disables pending ones', () => {
    render(<FaultControls activeFaults={['CPU_OVERLOAD']} pending={['INJECT_FAULT:AI_DELAY']} connected error="Boom" onInject={vi.fn()} />);
    const cpu = screen.getByRole('button', { name: /CPU overload/ });
    expect(cpu).toHaveAttribute('aria-pressed', 'true');
    expect(cpu).toBeDisabled();
    expect(screen.getByRole('button', { name: /AI delay/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: /AI process termination/ })).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByText('Boom')).toBeInTheDocument();
  });

  it('disables all controls with an explanation when not connected', () => {
    render(<FaultControls activeFaults={[]} pending={[]} connected={false} error={null} onInject={vi.fn()} />);
    expect(screen.getAllByRole('button').every((b) => (b as HTMLButtonElement).disabled)).toBe(true);
    expect(screen.getByText(/telemetry not connected/)).toBeInTheDocument();
  });
});

describe('RecoveryControls', () => {
  const base = { connected: true, pending: [], onRecover: vi.fn(), onClearFaults: vi.fn(), onReset: vi.fn() };

  it('enables Recover only in SAFE STOP', () => {
    const { rerender } = render(<RecoveryControls {...base} state="DEGRADED" faultsActive />);
    expect(screen.getByRole('button', { name: 'Recover' })).toBeDisabled();
    rerender(<RecoveryControls {...base} state="SAFE_STOP" faultsActive={false} />);
    expect(screen.getByRole('button', { name: 'Recover' })).toBeEnabled();
  });

  it('enables Clear faults only with active faults', () => {
    const { rerender } = render(<RecoveryControls {...base} state="NORMAL" faultsActive={false} />);
    expect(screen.getByRole('button', { name: 'Clear faults' })).toBeDisabled();
    rerender(<RecoveryControls {...base} state="DEGRADED" faultsActive />);
    expect(screen.getByRole('button', { name: 'Clear faults' })).toBeEnabled();
  });

  it('resets immediately without faults', () => {
    const onReset = vi.fn();
    render(<RecoveryControls {...base} onReset={onReset} state="NORMAL" faultsActive={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'Reset scenario' }));
    expect(onReset).toHaveBeenCalledTimes(1);
  });

  it('asks for one inline confirmation when a fault is active', () => {
    const onReset = vi.fn();
    render(<RecoveryControls {...base} onReset={onReset} state="DEGRADED" faultsActive />);
    fireEvent.click(screen.getByRole('button', { name: 'Reset scenario' }));
    expect(onReset).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('button', { name: 'Reset scenario' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Reset scenario' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm reset' }));
    expect(onReset).toHaveBeenCalledTimes(1);
  });
});

describe('LatencyCharts', () => {
  const history: HistorySample[] = [
    { tMs: 50, safebeatPeriodMs: 10.1, naivePeriodMs: 10, aiLatencyMs: 20, heartRateBpm: 72, spo2Pct: 98 },
    { tMs: 100, safebeatPeriodMs: 9.9, naivePeriodMs: 35, aiLatencyMs: 205, heartRateBpm: 72, spo2Pct: 98 },
    { tMs: 150, safebeatPeriodMs: 10, naivePeriodMs: null, aiLatencyMs: null, heartRateBpm: 72, spo2Pct: 98 },
  ];

  it('labels the separate metrics and their references', () => {
    render(<LatencyCharts history={history} timing={INITIAL_TIMING} mock />);
    expect(screen.getByText('Control-loop period')).toBeInTheDocument();
    expect(screen.getByText('AI response latency')).toBeInTheDocument();
    expect(screen.getByText(/reference 10 ms target/)).toBeInTheDocument();
    expect(screen.getByText(/reference 50 ms validity window/)).toBeInTheDocument();
  });

  it('shows current, peak and over-reference counts per series', () => {
    render(<LatencyCharts history={history} timing={INITIAL_TIMING} mock />);
    const sb = screen.getByTestId('stats-safebeat');
    expect(sb).toHaveTextContent('10.0 ms');
    expect(sb).toHaveTextContent('10.1 ms');
    const nv = screen.getByTestId('stats-naive');
    expect(nv).toHaveTextContent('--');
    expect(nv).toHaveTextContent('35.0 ms');
    expect(within(nv).getByText('Over 10 ms').nextSibling).toHaveTextContent('1');
    const ai = screen.getByTestId('stats-ai');
    expect(ai).toHaveTextContent('205.0 ms');
    expect(within(ai).getByText('Over 50 ms').nextSibling).toHaveTextContent('1');
  });

  it('uses timing targets from telemetry', () => {
    render(<LatencyCharts history={history} timing={{ controlLoopPeriodMs: 5, aiCommandValidityMs: 40, aiHeartbeatTimeoutMs: 80 }} mock={false} />);
    expect(screen.getByText(/reference 5 ms target/)).toBeInTheDocument();
    expect(screen.getByText(/reference 40 ms validity window/)).toBeInTheDocument();
  });
});

describe('ComparisonPanel', () => {
  it('shows both designs with separate metrics', () => {
    const frame = makeFrame({
      naive: makePath({ status: 'ACTING_ON_STALE_COMMAND', loop: { controlLoopPeriodMs: 42.5, executionDurationMs: 40, jitterMs: 32.5, deadlineMissCount: 17 } }),
    });
    render(<ComparisonPanel frame={frame} mock />);
    expect(screen.getByRole('columnheader', { name: /Naive/ })).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: /SafeBeat/ })).toBeInTheDocument();
    for (const label of ['Control-loop period', 'Execution duration', 'Jitter', 'Deadline misses', 'Keep-out zone']) {
      expect(screen.getByRole('rowheader', { name: new RegExp(label) })).toBeInTheDocument();
    }
    expect(screen.getByText('42.50 ms')).toBeInTheDocument();
    expect(screen.getByText('17')).toBeInTheDocument();
    expect(screen.getByText('Acting on stale command')).toBeInTheDocument();
    expect(screen.getByTestId('ai-latency')).toHaveTextContent('22.0 ms');
  });

  it('flags a reported keep-out violation and a dead loop', () => {
    const { rerender } = render(<ComparisonPanel frame={makeFrame({ naive: makePath({ insideKeepOut: true }) })} mock />);
    expect(screen.getByTestId('verdict-naive')).toHaveTextContent('KEEP-OUT VIOLATION');
    expect(screen.getByTestId('verdict-safebeat')).toHaveTextContent('Keep-out zone clear');
    rerender(
      <ComparisonPanel
        frame={makeFrame({
          naive: makePath({ status: 'CONTROL_LOOP_DOWN', loop: { controlLoopPeriodMs: null, executionDurationMs: null, jitterMs: null, deadlineMissCount: 5 } }),
          ai: { link: 'LOST', responseLatencyMs: null, commandAgeMs: 400, heartbeatAgeMs: 400 },
        })}
        mock
      />,
    );
    expect(screen.getByTestId('verdict-naive')).toHaveTextContent('CONTROL LOOP DOWN');
    expect(screen.getByTestId('ai-latency')).toHaveTextContent('no response');
  });
});

describe('EventLog', () => {
  const events: SafetyEvent[] = [
    { id: '3', tMs: 3000, severity: 'critical', source: 'supervisor', message: 'SAFE STOP [R5]' },
    { id: '2', tMs: 2000, severity: 'warning', source: 'fault', message: 'Fault injected' },
    { id: '1', tMs: 1000, severity: 'info', source: 'operator', message: 'Connected' },
  ];

  it('lists events newest first in a polite log region', () => {
    render(<EventLog events={events} capacity={200} />);
    const log = screen.getByRole('log');
    expect(log).toHaveAttribute('aria-live', 'polite');
    const items = within(log).getAllByRole('listitem');
    expect(items[0]).toHaveTextContent('SAFE STOP [R5]');
    expect(items[0]).toHaveTextContent('CRIT');
    expect(items[0]).toHaveTextContent('00:03.000');
    expect(items[2]).toHaveTextContent('Connected');
  });

  it('filters by severity', () => {
    render(<EventLog events={events} capacity={200} />);
    fireEvent.click(screen.getByRole('button', { name: 'warning' }));
    expect(screen.getByRole('button', { name: 'warning' })).toHaveAttribute('aria-pressed', 'true');
    expect(within(screen.getByRole('log')).getAllByRole('listitem')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'all' }));
    expect(within(screen.getByRole('log')).getAllByRole('listitem')).toHaveLength(3);
  });

  it('shows an empty state', () => {
    render(<EventLog events={[]} capacity={200} />);
    expect(screen.getByText('No events.')).toBeInTheDocument();
  });
});

describe('VitalsPanel', () => {
  it('shows simulated values with status text', () => {
    render(<VitalsPanel vitals={{ heartRateBpm: 118, spo2Pct: 97.6 }} history={[]} mock />);
    expect(screen.getByText(/SIMULATED/)).toBeInTheDocument();
    expect(screen.getByTestId('vital-hr')).toHaveTextContent('118');
    expect(screen.getByTestId('vital-hr')).toHaveTextContent('warning');
    expect(screen.getByTestId('vital-spo2')).toHaveTextContent('97.6');
    expect(screen.getByTestId('vital-spo2')).toHaveTextContent('normal');
  });
});

describe('RobotView', () => {
  it('draws the workspace with an accessible description', () => {
    render(<RobotView frame={makeFrame()} mock />);
    expect(screen.getByRole('img', { name: /Robot arm workspace/ })).toBeInTheDocument();
    expect(screen.getByText('PATIENT KEEP-OUT')).toBeInTheDocument();
    expect(screen.getByTestId('keep-out')).toHaveAttribute('data-violated', 'false');
    expect(screen.getByTestId('robot-keepout-text')).toHaveTextContent('Both arms reported clear');
  });

  it('highlights a reported naive violation', () => {
    render(<RobotView frame={makeFrame({ naive: makePath({ arm: { x: 0.36, y: 0.25 }, insideKeepOut: true }) })} mock />);
    expect(screen.getByTestId('keep-out')).toHaveAttribute('data-violated', 'true');
    expect(screen.getByText('NAIVE VIOLATION')).toBeInTheDocument();
    expect(screen.getByTestId('robot-keepout-text')).toHaveTextContent('Naive arm is inside');
  });
});

describe('layout pieces', () => {
  it('mock banner states the data is not measured', () => {
    render(<MockBanner />);
    expect(screen.getByTestId('mock-banner')).toHaveTextContent('MOCK TELEMETRY: simulated data, not measured QNX results');
  });

  it('announces SAFE STOP assertively and other states politely', () => {
    const { rerender } = render(<StateAnnouncer state="DEGRADED" />);
    expect(screen.getByTestId('announce-polite')).toHaveTextContent('Supervisor state DEGRADED');
    expect(screen.getByTestId('announce-assertive')).toBeEmptyDOMElement();
    rerender(<StateAnnouncer state="SAFE_STOP" />);
    expect(screen.getByTestId('announce-assertive')).toHaveTextContent('SAFE STOP');
    expect(screen.getByTestId('announce-assertive')).toHaveAttribute('aria-live', 'assertive');
  });

  it('footer states limitations and that timings are targets', () => {
    render(<Footer timing={null} />);
    const f = screen.getByTestId('footer');
    expect(f).toHaveTextContent('initial targets, not proven guarantees');
    expect(f).toHaveTextContent('not a medical device');
  });
});
