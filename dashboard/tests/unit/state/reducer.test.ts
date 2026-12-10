import { describe, expect, it } from 'vitest';
import { EVENT_CAPACITY, HISTORY_CAPACITY } from '@/domain/constants';
import type { SafetyEvent } from '@/domain/telemetry';
import { appendBounded, prependBounded } from '@/state/appendBounded';
import { commandKey, dashboardReducer, initDashboardState, type QueueItem } from '@/state/dashboardReducer';
import { makeFrame } from '../../helpers/frames';

const ev = (id: string): SafetyEvent => ({ id, tMs: 0, severity: 'info', source: 'operator', message: id });

describe('appendBounded / prependBounded', () => {
  it('keeps the newest items', () => {
    expect(appendBounded([1, 2, 3], [4, 5], 4)).toEqual([2, 3, 4, 5]);
    expect(prependBounded([3, 2, 1], [4, 5], 4)).toEqual([5, 4, 3, 2]);
    expect(appendBounded([1], [2], 0)).toEqual([]);
    expect(prependBounded([1], [2], 0)).toEqual([]);
  });
});

describe('dashboardReducer', () => {
  it('BATCH stores latest frame, history samples and events newest first', () => {
    const items: QueueItem[] = [
      { kind: 'frame', frame: makeFrame({ seq: 1, tMs: 50 }) },
      { kind: 'event', event: ev('a') },
      { kind: 'frame', frame: makeFrame({ seq: 2, tMs: 100 }) },
      { kind: 'event', event: ev('b') },
    ];
    const s = dashboardReducer(initDashboardState('mock'), { type: 'BATCH', items });
    expect(s.latest?.seq).toBe(2);
    expect(s.history.map((h) => h.tMs)).toEqual([50, 100]);
    expect(s.events.map((e) => e.id)).toEqual(['b', 'a']);
  });

  it('bounds history and events', () => {
    const frames: QueueItem[] = Array.from({ length: HISTORY_CAPACITY + 50 }, (_, i) => ({ kind: 'frame', frame: makeFrame({ seq: i, tMs: i }) }));
    const events: QueueItem[] = Array.from({ length: EVENT_CAPACITY + 50 }, (_, i) => ({ kind: 'event', event: ev(String(i)) }));
    const s = dashboardReducer(initDashboardState('mock'), { type: 'BATCH', items: [...frames, ...events] });
    expect(s.history).toHaveLength(HISTORY_CAPACITY);
    expect(s.history[0]?.tMs).toBe(50);
    expect(s.events).toHaveLength(EVENT_CAPACITY);
    expect(s.events[0]?.id).toBe(String(EVENT_CAPACITY + 49));
  });

  it('records dropped frames as a warning event', () => {
    const s = dashboardReducer(initDashboardState('qnx'), { type: 'BATCH', items: [{ kind: 'dropped', reason: 'frame.seq: expected integer', total: 3 }] });
    expect(s.droppedFrames).toBe(3);
    expect(s.events[0]).toMatchObject({ severity: 'warning', source: 'adapter' });
    expect(s.events[0]?.message).toContain('frame.seq');
  });

  it('empty BATCH returns the same state', () => {
    const s0 = initDashboardState('mock');
    expect(dashboardReducer(s0, { type: 'BATCH', items: [] })).toBe(s0);
  });

  it('STATUS logs connection changes once', () => {
    let s = dashboardReducer(initDashboardState('mock'), { type: 'STATUS', status: 'connected' });
    s = dashboardReducer(s, { type: 'STATUS', status: 'connected' });
    expect(s.status).toBe('connected');
    expect(s.events).toHaveLength(1);
    s = dashboardReducer(s, { type: 'STATUS', status: 'lost' });
    expect(s.events[0]?.severity).toBe('critical');
    expect(new Set(s.events.map((e) => e.id)).size).toBe(2);
  });

  it('tracks pending commands and surfaces failures', () => {
    let s = dashboardReducer(initDashboardState('mock'), { type: 'COMMAND_PENDING', key: 'CLEAR_FAULTS' });
    expect(s.pending).toEqual(['CLEAR_FAULTS']);
    s = dashboardReducer(s, { type: 'COMMAND_DONE', key: 'CLEAR_FAULTS', label: 'Clear faults', result: { ok: false, reason: 'No active faults' } });
    expect(s.pending).toEqual([]);
    expect(s.lastError).toBe('Clear faults failed: No active faults');
    expect(s.events[0]?.message).toBe('Clear faults failed: No active faults');
    s = dashboardReducer(s, { type: 'COMMAND_PENDING', key: 'X' });
    expect(s.lastError).toBeNull();
  });

  it('RESET clears data but keeps source and status', () => {
    let s = dashboardReducer(initDashboardState('mock'), { type: 'STATUS', status: 'connected' });
    s = dashboardReducer(s, { type: 'BATCH', items: [{ kind: 'frame', frame: makeFrame() }] });
    s = dashboardReducer(s, { type: 'RESET' });
    expect(s.latest).toBeNull();
    expect(s.history).toEqual([]);
    expect(s.events).toEqual([]);
    expect(s.status).toBe('connected');
    expect(s.source).toBe('mock');
  });

  it('commandKey distinguishes faults', () => {
    expect(commandKey({ type: 'INJECT_FAULT', fault: 'AI_DELAY' })).toBe('INJECT_FAULT:AI_DELAY');
    expect(commandKey({ type: 'RESET_SCENARIO' })).toBe('RESET_SCENARIO');
  });
});
