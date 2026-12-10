import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConnectionStatus, SafetyEvent, TelemetryFrame } from '@/domain/telemetry';
import { AdapterBase } from '@/transport/AdapterBase';
import { DEFAULT_CONFIG, readConfig } from '@/transport/config';
import { createAdapter } from '@/transport/createAdapter';
import { MockTelemetryAdapter } from '@/transport/MockTelemetryAdapter';
import { QnxTelemetryAdapter } from '@/transport/QnxTelemetryAdapter';
import { makeFrame } from '../../helpers/frames';

class TestAdapter extends AdapterBase {
  readonly source = 'qnx' as const;
  connect(): void {
    this.setStatus('connected');
  }
  disconnect(): void {
    this.setStatus('idle');
  }
  sendCommand() {
    return Promise.resolve({ ok: true as const });
  }
  push(raw: unknown) {
    return this.ingestFrame(raw);
  }
  pushEvent(raw: unknown) {
    return this.ingestEvent(raw);
  }
}

describe('AdapterBase validation', () => {
  it('emits valid frames and drops and counts invalid ones', () => {
    const a = new TestAdapter();
    const frames: TelemetryFrame[] = [];
    const drops: [string, number][] = [];
    a.onFrame((f) => frames.push(f));
    a.onDroppedFrame((r, n) => drops.push([r, n]));
    expect(a.push(makeFrame())).toBe(true);
    expect(a.push({ schemaVersion: 0 })).toBe(false);
    expect(a.push('garbage')).toBe(false);
    expect(frames).toHaveLength(1);
    expect(drops.map((d) => d[1])).toEqual([1, 2]);
    expect(a.droppedFrames).toBe(2);
  });

  it('unsubscribe stops delivery; invalid events are ignored', () => {
    const a = new TestAdapter();
    const events: SafetyEvent[] = [];
    const off = a.onEvent((e) => events.push(e));
    expect(a.pushEvent({ id: '1', tMs: 0, severity: 'info', source: 'operator', message: 'x' })).toBe(true);
    expect(a.pushEvent({ id: '2' })).toBe(false);
    off();
    a.pushEvent({ id: '3', tMs: 0, severity: 'info', source: 'operator', message: 'y' });
    expect(events.map((e) => e.id)).toEqual(['1']);
  });
});

describe('MockTelemetryAdapter', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('streams one validated frame per tick and stops on disconnect', () => {
    const a = new MockTelemetryAdapter({ seed: 1, tickMs: 50 });
    const frames: TelemetryFrame[] = [];
    const statuses: ConnectionStatus[] = [];
    a.onFrame((f) => frames.push(f));
    a.onStatus((s) => statuses.push(s));
    a.connect();
    a.connect(); // idempotent: still a single timer
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(500);
    expect(frames).toHaveLength(10);
    expect(frames.map((f) => f.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    a.disconnect();
    expect(vi.getTimerCount()).toBe(0);
    expect(a.running).toBe(false);
    vi.advanceTimersByTime(500);
    expect(frames).toHaveLength(10);
    expect(statuses).toEqual(['connecting', 'connected', 'idle']);
  });

  it('executes commands only while connected and emits their events', async () => {
    const a = new MockTelemetryAdapter({ seed: 1, tickMs: 50 });
    const events: SafetyEvent[] = [];
    a.onEvent((e) => events.push(e));
    expect(await a.sendCommand({ type: 'INJECT_FAULT', fault: 'AI_DELAY' })).toEqual({ ok: false, reason: 'Not connected' });
    a.connect();
    expect(await a.sendCommand({ type: 'INJECT_FAULT', fault: 'AI_DELAY' })).toEqual({ ok: true });
    expect(events.some((e) => e.message.includes('AI delay 200 ms'))).toBe(true);
    a.disconnect();
  });

  it('catches up on delayed timers with bounded steps and keeps the same frame sequence', () => {
    const clock = { t: 0 };
    const a = new MockTelemetryAdapter({ seed: 1, tickMs: 50, now: () => clock.t });
    const frames: TelemetryFrame[] = [];
    a.onFrame((f) => frames.push(f));
    a.connect();
    clock.t = 500; // the browser delayed the timer by 450 ms
    vi.advanceTimersByTime(50);
    expect(frames.map((f) => f.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    clock.t = 60_000; // long stall: run at most MAX_CATCH_UP_STEPS, drop the rest
    vi.advanceTimersByTime(50);
    expect(frames).toHaveLength(20);
    clock.t = 60_050;
    vi.advanceTimersByTime(50);
    expect(frames).toHaveLength(21);
    a.disconnect();

    const reference = new MockTelemetryAdapter({ seed: 1, tickMs: 50 });
    const direct: TelemetryFrame[] = [];
    reference.onFrame((f) => direct.push(f));
    for (let i = 0; i < 21; i++) reference.tick();
    expect(frames).toEqual(direct);
  });

  it('is deterministic across instances with the same seed', () => {
    const collect = () => {
      const a = new MockTelemetryAdapter({ seed: 3, tickMs: 50 });
      const out: TelemetryFrame[] = [];
      a.onFrame((f) => out.push(f));
      for (let i = 0; i < 40; i++) a.tick();
      return out;
    };
    expect(collect()).toEqual(collect());
  });
});

describe('QnxTelemetryAdapter stub', () => {
  it('reports error status and rejects commands', async () => {
    const a = new QnxTelemetryAdapter({ bridgeUrl: 'ws://localhost:0' });
    a.connect();
    expect(a.status).toBe('error');
    const r = await a.sendCommand({ type: 'CLEAR_FAULTS' });
    expect(r.ok).toBe(false);
    a.disconnect();
    expect(a.status).toBe('idle');
  });
});

describe('config and factory', () => {
  it('defaults to mock and rejects invalid numbers', () => {
    expect(readConfig({})).toEqual(DEFAULT_CONFIG);
    expect(readConfig({ VITE_TELEMETRY_SOURCE: 'tcp', VITE_MOCK_TICK_MS: '5', VITE_MOCK_SEED: 'abc' })).toEqual(DEFAULT_CONFIG);
    expect(readConfig({ VITE_TELEMETRY_SOURCE: 'qnx', VITE_MOCK_SEED: '9', VITE_MOCK_TICK_MS: '100', VITE_QNX_BRIDGE_URL: 'ws://x' })).toEqual({
      source: 'qnx',
      seed: 9,
      tickMs: 100,
      bridgeUrl: 'ws://x',
    });
    expect(readConfig({ DEV: true, MODE: 'test' }).source).toBe('mock');
  });

  it('creates the configured adapter', () => {
    expect(createAdapter(DEFAULT_CONFIG)).toBeInstanceOf(MockTelemetryAdapter);
    expect(createAdapter({ ...DEFAULT_CONFIG, source: 'qnx' })).toBeInstanceOf(QnxTelemetryAdapter);
  });
});
