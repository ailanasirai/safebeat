import { describe, expect, it } from 'vitest';
import { parseEvent, parseFrame } from '@/domain/guards';
import { makeFrame } from '../../helpers/frames';

function clone<T>(v: T): Record<string, unknown> {
  return JSON.parse(JSON.stringify(v)) as Record<string, unknown>;
}

describe('parseFrame', () => {
  it('accepts a valid frame and survives JSON round trip', () => {
    const f = makeFrame();
    const r = parseFrame(clone(f));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value).toEqual(f);
  });

  it('accepts null metrics for a dead loop and lost AI', () => {
    const f = clone(makeFrame());
    (f.naive as Record<string, unknown>).loop = { controlLoopPeriodMs: null, executionDurationMs: null, jitterMs: null, deadlineMissCount: 3 };
    f.ai = { link: 'LOST', responseLatencyMs: null, commandAgeMs: 300, heartbeatAgeMs: 300 };
    expect(parseFrame(f).ok).toBe(true);
  });

  it.each([
    ['non-object', 42],
    ['null', null],
    ['array', []],
  ])('rejects %s', (_n, raw) => {
    expect(parseFrame(raw).ok).toBe(false);
  });

  const mutations: [string, (f: Record<string, unknown>) => void][] = [
    ['wrong schema version', (f) => (f.schemaVersion = 1)],
    ['unknown source', (f) => (f.source = 'tcp')],
    ['non-integer seq', (f) => (f.seq = 1.5)],
    ['negative tMs', (f) => (f.tMs = -1)],
    ['unknown state', (f) => ((f.supervisor as Record<string, unknown>).state = 'PANIC')],
    ['unknown rule', (f) => ((f.supervisor as Record<string, unknown>).activeRule = 'R9')],
    ['unknown fault', (f) => (f.activeFaults = ['GPU_MELT'])],
    ['NaN latency', (f) => ((f.ai as Record<string, unknown>).responseLatencyMs = Number.NaN)],
    ['string arm x', (f) => (((f.safebeat as Record<string, unknown>).arm as Record<string, unknown>).x = '0.1')],
    ['negative misses', (f) => (((f.naive as Record<string, unknown>).loop as Record<string, unknown>).deadlineMissCount = -1)],
    ['missing vitals', (f) => delete f.vitals],
    ['non-boolean keep-out flag', (f) => ((f.naive as Record<string, unknown>).insideKeepOut = 'yes')],
  ];

  it.each(mutations)('rejects %s with a path in the error', (_name, mutate) => {
    const f = clone(makeFrame());
    mutate(f);
    const r = parseFrame(f);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/^frame/);
  });
});

describe('parseEvent', () => {
  it('accepts a valid event and truncates long messages', () => {
    const r = parseEvent({ id: 'a', tMs: 1, severity: 'info', source: 'operator', message: 'x'.repeat(900) });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.message).toHaveLength(500);
  });

  it('rejects an unknown severity', () => {
    expect(parseEvent({ id: 'a', tMs: 1, severity: 'fatal', source: 'operator', message: 'x' }).ok).toBe(false);
  });
});
