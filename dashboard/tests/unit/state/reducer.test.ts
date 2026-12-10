import { describe, expect, it } from 'vitest';
import { EVENT_CAPACITY, HISTORY_CAPACITY } from '@/domain/constants';
import type { SafetyEvent } from '@/domain/telemetry';
import { appendBounded, prependBounded } from '@/state/appendBounded';
import { commandKey, dashboardReducer, initDashboardState, type QueueItem } from '@/state/dashboardReducer';
import { makeFrame } from '../../helpers/frames';
import { authorize, batch, close, dItem, eItem, fItem, liveState, open } from '../../helpers/lifecycle';

// D02: the reducer accepts frames only from an authorized session on the open
// connection, so each test now starts from `liveState()` (connection 1, session
// authorized) instead of an unconnected initial state. Assertions are unchanged
// except where noted.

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
    const items: QueueItem[] = [fItem(makeFrame({ seq: 1, tMs: 50 })), eItem(ev('a')), fItem(makeFrame({ seq: 2, tMs: 100 })), eItem(ev('b'))];
    const s = dashboardReducer({ ...liveState(), events: [] }, { type: 'BATCH', items });
    expect(s.latest?.seq).toBe(2);
    expect(s.history.map((h) => h.tMs)).toEqual([50, 100]);
    expect(s.events.map((e) => e.id)).toEqual(['b', 'a']);
  });

  it('bounds history and events', () => {
    const frames: QueueItem[] = Array.from({ length: HISTORY_CAPACITY + 50 }, (_, i) => fItem(makeFrame({ seq: i, tMs: i })));
    const events: QueueItem[] = Array.from({ length: EVENT_CAPACITY + 50 }, (_, i) => eItem(ev(String(i))));
    const s = dashboardReducer(liveState(), { type: 'BATCH', items: [...frames, ...events] });
    expect(s.history).toHaveLength(HISTORY_CAPACITY);
    expect(s.history[0]?.tMs).toBe(50);
    expect(s.events).toHaveLength(EVENT_CAPACITY);
    expect(s.events[0]?.id).toBe(String(EVENT_CAPACITY + 49));
  });

  it('records dropped frames as a warning event', () => {
    const s = batch(liveState(undefined, 'qnx'), dItem('frame.seq: expected integer', 3));
    expect(s.droppedFrames).toBe(3);
    expect(s.events[0]).toMatchObject({ severity: 'warning', source: 'adapter' });
    expect(s.events[0]?.message).toContain('frame.seq');
  });

  it('empty BATCH returns the same state', () => {
    const s0 = initDashboardState('mock');
    expect(dashboardReducer(s0, { type: 'BATCH', items: [] })).toBe(s0);
  });

  // Was "STATUS logs connection changes once"; connection changes are lifecycle events now.
  it('lifecycle logs connection changes once', () => {
    let s = open(initDashboardState('mock'), 1);
    s = open(s, 1); // duplicate notification
    expect(s.status).toBe('connected');
    expect(s.events).toHaveLength(1);
    s = close(s, 1, 'lost');
    expect(s.events[0]?.severity).toBe('critical');
    expect(new Set(s.events.map((e) => e.id)).size).toBe(2);
  });

  it('tracks pending commands and surfaces failures', () => {
    let s = dashboardReducer(initDashboardState('mock'), { type: 'COMMAND_PENDING', requestId: 'r1', key: 'CLEAR_FAULTS' });
    expect(s.pending).toEqual(['CLEAR_FAULTS']);
    s = dashboardReducer(s, { type: 'COMMAND_DONE', requestId: 'r1', key: 'CLEAR_FAULTS', label: 'Clear faults', outcome: 'rejected', reason: 'No active faults' });
    expect(s.pending).toEqual([]);
    expect(s.lastError).toBe('Clear faults failed: No active faults');
    expect(s.events[0]?.message).toBe('Clear faults failed: No active faults');
    s = dashboardReducer(s, { type: 'COMMAND_PENDING', requestId: 'r2', key: 'X' });
    expect(s.lastError).toBeNull();
  });

  // Was "RESET clears data but keeps source and status". D02: reset is a lifecycle
  // transition; the adapter authorizes the new session with reason 'reset'.
  it('reset session authorization clears history and the log but keeps source and status', () => {
    let s = batch(liveState(), fItem(makeFrame()));
    s = authorize(s, 1, 'after-reset', 'reset');
    expect(s.history).toEqual([]);
    expect(s.events.map((e) => e.message)).toEqual(['Telemetry session after-reset authorized (reset); timing history restarted']);
    expect(s.health).not.toBe('live'); // the old frame is historical, not cleared and not current
    expect(s.status).toBe('connected');
    expect(s.source).toBe('mock');
  });

  it('commandKey distinguishes faults', () => {
    expect(commandKey({ type: 'INJECT_FAULT', fault: 'AI_DELAY' })).toBe('INJECT_FAULT:AI_DELAY');
    expect(commandKey({ type: 'RESET_SCENARIO' })).toBe('RESET_SCENARIO');
  });
});
