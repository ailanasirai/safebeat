import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '@/App';
import { MockTelemetryAdapter } from '@/transport/MockTelemetryAdapter';
import { QnxTelemetryAdapter } from '@/transport/QnxTelemetryAdapter';

const TICK = 50;

function advance(ms: number) {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

async function click(name: RegExp | string) {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name }));
  });
}

function supervisorState() {
  return screen.getByTestId('supervisor-state').getAttribute('data-state');
}

function setup(seed = 1) {
  const adapter = new MockTelemetryAdapter({ seed, tickMs: TICK });
  const utils = render(<App adapter={adapter} />);
  advance(1000);
  return { adapter, ...utils };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('dashboard end to end (mock adapter, fake timers)', () => {
  it('starts NORMAL with the mock banner, connected status and panels in mobile order', () => {
    setup();
    expect(screen.getByTestId('mock-banner')).toBeInTheDocument();
    expect(screen.getByTestId('header-status')).toHaveTextContent('Connected');
    expect(supervisorState()).toBe('NORMAL');
    const order = Array.from(screen.getByTestId('dashboard-grid').children).map((c) => c.getAttribute('data-panel'));
    expect(order).toEqual(['supervisor', 'faults', 'recovery', 'latency', 'comparison', 'robot', 'vitals', 'events']);
    expect(screen.getAllByText('MOCK').length).toBeGreaterThanOrEqual(5);
  });

  it('S2 CPU overload: DEGRADED, never SAFE STOP, SafeBeat loop holds', async () => {
    setup();
    await click(/CPU overload/);
    advance(100); // pressed state follows the reported activeFaults in the next frame
    expect(screen.getByRole('button', { name: /CPU overload/ })).toHaveAttribute('aria-pressed', 'true');
    const seen = new Set<string | null>();
    for (let i = 0; i < 40; i++) {
      advance(250);
      seen.add(supervisorState());
    }
    expect(seen.has('DEGRADED')).toBe(true);
    expect(seen.has('SAFE_STOP')).toBe(false);
    expect(within(screen.getByRole('log')).getByText(/Fault injected: CPU overload/)).toBeInTheDocument();
    expect(screen.getByTestId('verdict-safebeat')).toHaveTextContent('Keep-out zone clear');
    expect(screen.getByTestId('verdict-naive')).toHaveTextContent('KEEP-OUT VIOLATION');
  });

  it('S3 AI delay: DEGRADED then SAFE STOP, then clear and recover to NORMAL', async () => {
    setup();
    await click(/AI delay 200 ms/);
    advance(200);
    expect(supervisorState()).toBe('DEGRADED');
    advance(2500);
    expect(supervisorState()).toBe('SAFE_STOP');
    expect(screen.getByTestId('announce-assertive')).toHaveTextContent('SAFE STOP');
    expect(screen.getByRole('button', { name: 'Recover' })).toBeEnabled();
    await click('Clear faults');
    await click('Recover');
    advance(200);
    expect(supervisorState()).toBe('RECOVER');
    advance(1600);
    expect(supervisorState()).toBe('NORMAL');
  });

  it('S4 AI termination: SAFE STOP via R5 and naive loop down', async () => {
    setup();
    await click(/AI process termination/);
    advance(300);
    expect(supervisorState()).toBe('SAFE_STOP');
    expect(screen.getByTestId('active-rule')).toHaveTextContent('R5');
    expect(screen.getByTestId('verdict-naive')).toHaveTextContent(/CONTROL LOOP DOWN|KEEP-OUT VIOLATION/);
    await click('Recover');
    advance(1800);
    expect(supervisorState()).toBe('NORMAL');
  });

  it('reset with an active fault confirms, then restores the initial state and clears the log', async () => {
    setup();
    await click(/AI process termination/);
    advance(500);
    await click('Reset scenario');
    await click('Confirm reset');
    advance(100);
    expect(supervisorState()).toBe('NORMAL');
    expect(screen.getByTestId('active-faults')).toHaveTextContent('None');
    const log = screen.getByRole('log');
    expect(within(log).getByText('Scenario reset')).toBeInTheDocument();
    expect(within(log).queryByText(/Fault injected/)).not.toBeInTheDocument();
  });

  it('a rejected command is shown and logged', async () => {
    const { adapter } = setup();
    // Inject directly so the button is still enabled for one render, then try again through the UI path.
    await act(async () => {
      await adapter.sendCommand({ type: 'INJECT_FAULT', fault: 'CPU_OVERLOAD' });
    });
    await click(/CPU overload/);
    advance(100);
    expect(within(screen.getByTestId('fault-controls')).getByText(/CPU overload failed: CPU overload is already active/)).toBeInTheDocument();
    expect(within(screen.getByRole('log')).getByText(/CPU overload failed/)).toBeInTheDocument();
  });

  it('stops all timers on unmount (no leaks)', () => {
    const { unmount, adapter } = setup();
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
    expect(adapter.running).toBe(false);
  });

  it('is deterministic: same seed renders the same values', () => {
    const read = () => {
      const { unmount } = setup(5);
      advance(2000);
      const text = screen.getByTestId('comparison-panel').textContent;
      unmount();
      return text;
    };
    expect(read()).toEqual(read());
  });

  it('QNX stub shows an unavailable source without the mock banner', () => {
    render(<App adapter={new QnxTelemetryAdapter({ bridgeUrl: '' })} />);
    advance(100);
    expect(screen.queryByTestId('mock-banner')).not.toBeInTheDocument();
    expect(screen.getByTestId('header-status')).toHaveTextContent('Source unavailable');
    expect(screen.getByTestId('header-source')).toHaveTextContent('qnx');
    expect(screen.getAllByRole('button', { name: /CPU overload|AI delay|AI process/ }).every((b) => (b as HTMLButtonElement).disabled)).toBe(true);
  });
});
