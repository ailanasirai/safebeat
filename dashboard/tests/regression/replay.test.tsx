/** Recorded QNX VM replay: parsing of the real results/ CSVs, totals, timing, playback and presentation. */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '@/App';
import { insideRecordedKeepOut, keepOutSoFar, parseRecordedRun, RECORDED_KEEP_OUT, rowIndexAt, type RecordedRun } from '@/domain/recordedRun';
import { loadRecordedSources } from '@/replay/recordedSources';
import { MockTelemetryAdapter } from '@/transport/MockTelemetryAdapter';

async function realRuns(): Promise<{ naive: RecordedRun; safe: RecordedRun }> {
  const src = await loadRecordedSources();
  const n = parseRecordedRun(src.naive, 'Naive');
  const s = parseRecordedRun(src.safebeat, 'SafeBeat');
  if (!n.ok || !s.ok) throw new Error('parse failed');
  return { naive: n.run, safe: s.run };
}

const HEADER = 'cycle,t_ms,arm_x,arm_y,in_keepout,verdict,vx_sent,vy_sent';

describe('recorded CSV parsing (actual repository files)', () => {
  it('naive: 300 cycles, 46 in keep-out, 300 OK, max x 1.28, y 0.30', async () => {
    const { naive } = await realRuns();
    expect(naive.totals).toMatchObject({ cycles: 300, inKeepOut: 46, verdicts: { 0: 300, 1: 0, 2: 0 }, maxX: 1.28, minY: 0.3, maxY: 0.3 });
  });

  it('SafeBeat: 300 cycles, 0 in keep-out, 164 clamped, 136 stopped, max x 0.29, y 0.30', async () => {
    const { safe } = await realRuns();
    expect(safe.totals).toMatchObject({ cycles: 300, inKeepOut: 0, verdicts: { 0: 0, 1: 164, 2: 136 }, maxX: 0.29, minY: 0.3, maxY: 0.3 });
  });

  it('different start timestamps are normalised per run; originals kept', async () => {
    const { naive, safe } = await realRuns();
    expect(naive.rows[0]?.tMs).not.toBe(safe.rows[0]?.tMs);
    expect(naive.rows[0]?.elapsedMs).toBe(0);
    expect(safe.rows[0]?.elapsedMs).toBe(0);
    expect(naive.rows[0]?.tMs).toBe(35400);
    expect(safe.rows[0]?.tMs).toBe(23170);
  });

  it('irregular intervals follow recorded time, not 10 ms per row', async () => {
    const { safe } = await realRuns();
    const gaps = safe.rows.slice(1).map((r, i) => r.tMs - (safe.rows[i]?.tMs ?? 0));
    expect(new Set(gaps)).toEqual(new Set([10, 20, 50]));
    expect(safe.durationMs).toBe(26270 - 23170); // not 299 * 10
    expect(safe.durationMs).not.toBe(2990);
    const big = gaps.indexOf(50) + 1; // row after the 50 ms gap
    const before = safe.rows[big - 1]?.elapsedMs ?? 0;
    expect(rowIndexAt(safe, before + 40)).toBe(big - 1);
    expect(rowIndexAt(safe, before + 50)).toBe(big);
  });

  it('cumulative keep-out counts every reached row, even when many rows pass in one update', async () => {
    const { naive } = await realRuns();
    expect(keepOutSoFar(naive, -1)).toBe(0);
    expect(keepOutSoFar(naive, rowIndexAt(naive, naive.durationMs))).toBe(46);
    const firstInside = naive.rows.findIndex((r) => r.inKeepOut);
    expect(keepOutSoFar(naive, firstInside - 1)).toBe(0);
    expect(keepOutSoFar(naive, firstInside + 9)).toBe(10);
  });

  it.each([
    ['missing column', 'cycle,t_ms,arm_x,arm_y,in_keepout,verdict,vx_sent\n0,1,0,0,0,0,0', /missing column\(s\) vy_sent/],
    ['unknown verdict', `${HEADER}\n0,1,0,0,0,5,0,0`, /unknown verdict 5/],
    ['non-number', `${HEADER}\n0,1,abc,0,0,0,0,0`, /arm_x is not a number/],
    ['bad in_keepout', `${HEADER}\n0,1,0,0,2,0,0,0`, /in_keepout must be 0 or 1/],
    ['cycle not increasing', `${HEADER}\n1,1,0,0,0,0,0,0\n1,2,0,0,0,0,0,0`, /does not increase/],
    ['time going backwards', `${HEADER}\n0,10,0,0,0,0,0,0\n1,5,0,0,0,0,0,0`, /goes backwards/],
    ['empty file', HEADER, /no data rows/],
  ])('rejects %s with a clear error', (_n, text, re) => {
    const r = parseRecordedRun(text, 'Test');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(re);
  });

  it('rectangular keep-out geometry matches the supervisor (0.30-0.50 x 0.20-0.40)', () => {
    expect(RECORDED_KEEP_OUT).toEqual({ xMin: 0.3, xMax: 0.5, yMin: 0.2, yMax: 0.4 });
    expect(insideRecordedKeepOut(0.4, 0.3)).toBe(true);
    expect(insideRecordedKeepOut(0.29, 0.3)).toBe(false);
    expect(insideRecordedKeepOut(0.51, 0.3)).toBe(false);
    expect(insideRecordedKeepOut(0.4, 0.41)).toBe(false);
  });
});

describe('replay mode UI', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  async function mountReplay(adapter = new MockTelemetryAdapter({ seed: 1, tickMs: 50 })) {
    const spy = vi.spyOn(adapter, 'sendCommand');
    render(<App adapter={adapter} initialMode="replay" />);
    await act(async () => {
      await vi.dynamicImportSettled();
    });
    await act(async () => undefined);
    return { adapter, spy };
  }
  const text = (id: string) => screen.getByTestId(id).textContent;
  const advance = (ms: number) =>
    act(() => {
      vi.advanceTimersByTime(ms);
    });

  it('identifies recorded data, hides live controls and marks missing metrics', async () => {
    const { adapter } = await mountReplay();
    expect(screen.getByTestId('replay-banner')).toHaveTextContent('RECORDED QNX VM REPLAY — NOT LIVE DATA');
    expect(screen.getByTestId('replay-banner')).toHaveTextContent('One recorded run per controller on VMware. Results are indicative.');
    expect(screen.queryByTestId('mock-banner')).not.toBeInTheDocument();
    expect(screen.queryByText('MOCK')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /CPU overload|AI delay|AI process|Recover|Clear faults|Reset scenario/ })).not.toBeInTheDocument();
    expect(screen.queryByTestId('latency-charts')).not.toBeInTheDocument();
    expect(screen.queryByTestId('vitals-panel')).not.toBeInTheDocument();
    const missing = screen.getByTestId('replay-not-recorded');
    for (const m of ['AI response time', 'AI heartbeat', 'Patient vitals', 'Full supervisor state', 'latency']) expect(missing).toHaveTextContent(m);
    expect(adapter.running).toBe(false); // the mock adapter does not run in replay mode
  });

  it('shows final totals separately from playback progress', async () => {
    await mountReplay();
    expect(text('naive-final')).toContain('300 cycles · 46 in keep-out · OK 300 · clamped 0 · stopped 0 · max x 1.28');
    expect(text('safebeat-final')).toContain('300 cycles · 0 in keep-out · OK 0 · clamped 164 · stopped 136 · max x 0.29');
    expect(text('naive-so-far')).toBe('0');
    expect(text('naive-cycle')).toBe('0 (1 of 300)');
  });

  it('play, pause, restart, seek and end-of-run behaviour; commands are never sent', async () => {
    const { spy } = await mountReplay();
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    advance(1000);
    const midCycle = text('naive-cycle');
    expect(text('naive-tms')).not.toBe('35400');
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
    advance(1000);
    expect(text('naive-cycle')).toBe(midCycle); // paused
    fireEvent.change(screen.getByTestId('replay-scrubber'), { target: { value: '100000' } });
    expect(text('naive-so-far')).toBe('46');
    expect(text('safebeat-so-far')).toBe('0');
    expect(text('safebeat-verdict')).toMatch(/^[12] · (Speed clamped|Stopped before the keep-out zone)$/);
    expect(text('replay-time')).toContain('end of recorded runs');
    fireEvent.change(screen.getByTestId('replay-scrubber'), { target: { value: '0' } }); // seek backwards
    expect(text('naive-so-far')).toBe('0');
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    advance(4000); // longer than both runs
    expect(text('naive-so-far')).toBe('46');
    expect(screen.getByRole('button', { name: 'Play' })).toBeInTheDocument(); // stopped, not looping
    advance(2000);
    expect(text('naive-so-far')).toBe('46');
    fireEvent.click(screen.getByRole('button', { name: 'Restart' }));
    expect(text('naive-so-far')).toBe('0');
    expect(text('naive-cycle')).toBe('0 (1 of 300)');
    expect(spy).not.toHaveBeenCalled();
  });

  it('shows a clear error when recorded files cannot be loaded or parsed', async () => {
    render(<App adapter={new MockTelemetryAdapter({ seed: 1, tickMs: 50 })} initialMode="replay" loadRecorded={() => Promise.reject(new Error('not found'))} />);
    await act(async () => undefined);
    expect(screen.getByTestId('replay-error')).toHaveTextContent('Could not load recorded runs: not found');
  });

  it('shows a parse error for an invalid file', async () => {
    render(<App adapter={new MockTelemetryAdapter({ seed: 1, tickMs: 50 })} initialMode="replay" loadRecorded={() => Promise.resolve({ naive: 'x,y\n1,2', safebeat: HEADER })} />);
    await act(async () => undefined);
    expect(screen.getByTestId('replay-error')).toHaveTextContent('Naive: missing column(s)');
  });

  it('mock mode stays available and separate', async () => {
    await mountReplay();
    fireEvent.click(screen.getByRole('button', { name: 'Mock demo (simulated)' }));
    advance(300);
    expect(screen.getByTestId('mock-banner')).toBeInTheDocument();
    expect(screen.queryByTestId('replay-banner')).not.toBeInTheDocument();
  });
});
