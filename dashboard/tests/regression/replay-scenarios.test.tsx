/** Recorded replay scenarios: baseline, S3 (AI delay) and S4 (AI killed). Real repository CSVs plus synthetic malformed data. */
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '@/App';
import { keepOutSoFar, parseRecordedRun, RECORDED_COLUMNS, RECORDED_VERDICTS, rowIndexAt, VERDICT_LABEL, type RecordedVerdict } from '@/domain/recordedRun';
import { findScenario, REPLAY_SCENARIOS } from '@/replay/recordedSources';
import { MockTelemetryAdapter } from '@/transport/MockTelemetryAdapter';
import { ReplayDashboard } from '@/ui/replay/ReplayDashboard';

const HEADER = RECORDED_COLUMNS.join(',');
const EXTRA = ['decision_us', 'period_us', 'prop_seq', 'prop_age_us'];
const HEADER12 = `${HEADER},${EXTRA.join(',')}`;

type Counts = Record<RecordedVerdict, number>;
const counts = (partial: Partial<Counts>): Counts => ({ 0: 0, 1: 0, 2: 0, 3: 0, 4: 0, ...partial });

/** Totals taken from the committed CSV files (see results/). The in_keepout counts match the README results table. */
const EXPECTED = {
  baseline: { naive: { inKeepOut: 46, verdicts: counts({ 0: 300 }) }, safe: { inKeepOut: 0, verdicts: counts({ 1: 164, 2: 136 }) }, extra: [] as string[] },
  s3: { naive: { inKeepOut: 66, verdicts: counts({ 0: 300 }) }, safe: { inKeepOut: 0, verdicts: counts({ 0: 77, 3: 223 }) }, extra: EXTRA },
  s4: { naive: { inKeepOut: 80, verdicts: counts({ 0: 300 }) }, safe: { inKeepOut: 0, verdicts: counts({ 0: 141, 3: 1, 4: 158 }) }, extra: EXTRA },
} as const;
const IDS = ['baseline', 's3', 's4'] as const;

async function loadPair(id: string) {
  const scenario = findScenario(id);
  if (!scenario) throw new Error(`unknown scenario ${id}`);
  const src = await scenario.load();
  const naive = parseRecordedRun(src.naive, 'Naive');
  const safe = parseRecordedRun(src.safebeat, 'SafeBeat');
  if (!naive.ok) throw new Error(naive.error);
  if (!safe.ok) throw new Error(safe.error);
  return { src, naive: naive.run, safe: safe.run };
}

/** Independent count straight from the CSV text (no parser code involved). */
function rawCounts(text: string) {
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== '');
  const header = (lines[0] ?? '').split(',');
  const iKeep = header.indexOf('in_keepout');
  const iVerdict = header.indexOf('verdict');
  const verdicts = counts({});
  let inKeepOut = 0;
  for (const line of lines.slice(1)) {
    const cells = line.split(',');
    if (cells[iKeep] === '1') inKeepOut += 1;
    verdicts[Number(cells[iVerdict]) as RecordedVerdict] += 1;
  }
  return { rows: lines.length - 1, inKeepOut, verdicts };
}

describe('scenario registry', () => {
  it('offers the baseline pair first, then S3 and S4, with their repository files', () => {
    expect(REPLAY_SCENARIOS.map((s) => s.id)).toEqual(['baseline', 's3', 's4']);
    expect(REPLAY_SCENARIOS.map((s) => s.files)).toEqual([
      { naive: 'results/safebeat_naive.csv', safebeat: 'results/safebeat_safe.csv' },
      { naive: 'results/s3_naive.csv', safebeat: 'results/s3_safe.csv' },
      { naive: 'results/s4_naive.csv', safebeat: 'results/s4_safe.csv' },
    ]);
    expect(findScenario('s3')?.label).toBe('S3 · slow AI');
    expect(findScenario('nope')).toBeUndefined();
    expect(findScenario(undefined)).toBeUndefined();
  });
});

describe.each(IDS)('recorded CSV files: %s (actual repository files)', (id) => {
  it('parses to the expected totals and matches an independent count of the raw text', async () => {
    const { src, naive, safe } = await loadPair(id);
    const want = EXPECTED[id];
    expect(naive.totals.cycles).toBe(300);
    expect(safe.totals.cycles).toBe(300);
    expect(naive.totals.inKeepOut).toBe(want.naive.inKeepOut);
    expect(safe.totals.inKeepOut).toBe(want.safe.inKeepOut);
    expect(naive.totals.verdicts).toEqual(want.naive.verdicts);
    expect(safe.totals.verdicts).toEqual(want.safe.verdicts);
    const rawN = rawCounts(src.naive);
    const rawS = rawCounts(src.safebeat);
    expect([rawN.rows, rawN.inKeepOut, rawN.verdicts]).toEqual([300, naive.totals.inKeepOut, naive.totals.verdicts]);
    expect([rawS.rows, rawS.inKeepOut, rawS.verdicts]).toEqual([300, safe.totals.inKeepOut, safe.totals.verdicts]);
  });

  it('lists the extra columns it does not read', async () => {
    const { naive, safe } = await loadPair(id);
    expect(naive.extraColumns).toEqual(EXPECTED[id].extra);
    expect(safe.extraColumns).toEqual(EXPECTED[id].extra);
  });

  it('rows run from cycle 0 to 299 with a normalised time axis, and SafeBeat never enters the keep-out zone', async () => {
    const { naive, safe } = await loadPair(id);
    for (const run of [naive, safe]) {
      expect(run.rows.map((r) => r.cycle)).toEqual(Array.from({ length: 300 }, (_, i) => i));
      expect(run.rows[0]?.elapsedMs).toBe(0);
      expect(run.durationMs).toBeGreaterThan(2900);
    }
    expect(safe.rows.some((r) => r.inKeepOut)).toBe(false);
    expect(keepOutSoFar(naive, rowIndexAt(naive, naive.durationMs))).toBe(EXPECTED[id].naive.inKeepOut);
  });

  it('every hold row (verdict 3 or 4) sends zero velocity and is outside the keep-out zone', async () => {
    const { naive, safe } = await loadPair(id);
    const holds = [...naive.rows, ...safe.rows].filter((r) => r.verdict === 3 || r.verdict === 4);
    expect(holds.length).toBe(EXPECTED[id].safe.verdicts[3] + EXPECTED[id].safe.verdicts[4]);
    for (const r of holds) {
      expect([r.vxSent, r.vySent, r.inKeepOut]).toEqual([0, 0, false]);
    }
  });
});

describe('verdicts 3 and 4', () => {
  it.each(RECORDED_VERDICTS)('accepts verdict %i and counts it', (v) => {
    const r = parseRecordedRun(`${HEADER}\n0,10,0.1,0.3,0,${v},0,0\n1,20,0.1,0.3,0,${v},0,0`, 'Test');
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.run.rows.map((row) => row.verdict)).toEqual([v, v]);
      expect(r.run.totals.verdicts[v]).toBe(2);
    }
  });

  it('has exact labels naming the supervisor verdicts', () => {
    expect(VERDICT_LABEL[3]).toBe('Held: AI command late (V_HOLD_LATE)');
    expect(VERDICT_LABEL[4]).toBe('Held: AI link lost (V_HOLD_LOST)');
    expect(Object.keys(VERDICT_LABEL)).toEqual(['0', '1', '2', '3', '4']);
  });

  it('keeps the original three labels unchanged', () => {
    expect(VERDICT_LABEL[0]).toBe('OK');
    expect(VERDICT_LABEL[1]).toBe('Speed clamped');
    expect(VERDICT_LABEL[2]).toBe('Stopped before the keep-out zone');
  });

  it.each([['5'], ['-1'], ['3.5'], ['9']])('rejects verdict %s', (v) => {
    const r = parseRecordedRun(`${HEADER}\n0,10,0,0,0,${v},0,0`, 'Test');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe(`Test: line 2: unknown verdict ${v}`);
  });

  it.each([[''], ['abc'], ['NaN']])('rejects a non-numeric verdict "%s"', (v) => {
    const r = parseRecordedRun(`${HEADER}\n0,10,0,0,0,${v},0,0`, 'Test');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/verdict is not a number/);
  });

  it('counts a hold row inside the keep-out zone from the recorded in_keepout column', () => {
    const r = parseRecordedRun(`${HEADER}\n0,10,0.2,0.3,0,3,0,0\n1,20,0.4,0.3,1,3,0,0\n2,30,0.4,0.3,1,4,0,0`, 'Test');
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.run.totals.inKeepOut).toBe(2);
      expect(keepOutSoFar(r.run, 1)).toBe(1);
      expect(r.run.totals.verdicts).toEqual(counts({ 3: 2, 4: 1 }));
    }
  });
});

describe('malformed and extended CSV data', () => {
  it('finds required columns by name when extra columns sit anywhere', () => {
    const header = 'prop_seq,cycle,t_ms,decision_us,arm_x,arm_y,in_keepout,period_us,verdict,vx_sent,vy_sent,prop_age_us';
    const r = parseRecordedRun(`${header}\n9,0,100,5,0.1,0.3,1,10,3,0.0,0.0,7\n9,1,110,5,0.2,0.3,0,10,4,0.0,0.0,7`, 'Test');
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.run.extraColumns).toEqual(['prop_seq', 'decision_us', 'period_us', 'prop_age_us']);
      expect(r.run.rows[0]).toMatchObject({ cycle: 0, tMs: 100, armX: 0.1, armY: 0.3, inKeepOut: true, verdict: 3 });
      expect(r.run.rows[1]).toMatchObject({ cycle: 1, tMs: 110, armX: 0.2, inKeepOut: false, verdict: 4 });
    }
  });

  it.each(RECORDED_COLUMNS)('rejects an extended header without the required column %s', (missing) => {
    const header = HEADER12.split(',').filter((h) => h !== missing).join(',');
    const row = header.split(',').map(() => '0').join(',');
    const r = parseRecordedRun(`${header}\n${row}`, 'Test');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe(`Test: missing column(s) ${missing}`);
  });

  it.each([
    ['a row missing a required cell', `${HEADER12}\n0,10,0.1,0.3,0`, /verdict is not a number/],
    ['a blank required cell', `${HEADER12}\n0,10,,0.3,0,3,0,0,1,2,-1,-1`, /arm_x is not a number/],
    ['a non-number required cell', `${HEADER12}\n0,10,0.1,0.3,0,3,fast,0,1,2,-1,-1`, /vx_sent is not a number/],
    ['an in_keepout other than 0 or 1', `${HEADER12}\n0,10,0.1,0.3,2,3,0,0,1,2,-1,-1`, /in_keepout must be 0 or 1/],
    ['a repeated cycle with hold verdicts', `${HEADER12}\n0,10,0.1,0.3,0,3,0,0,1,2,-1,-1\n0,20,0.1,0.3,0,3,0,0,1,2,-1,-1`, /does not increase/],
    ['time going backwards with hold verdicts', `${HEADER12}\n0,20,0.1,0.3,0,4,0,0,1,2,-1,-1\n1,10,0.1,0.3,0,4,0,0,1,2,-1,-1`, /goes backwards/],
    ['no data rows', HEADER12, /no data rows/],
    ['an empty file', '', /no data rows/],
  ])('rejects %s', (_name, text, re) => {
    const r = parseRecordedRun(text, 'Test');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(re);
  });

  it('ignores the sentinel -1 values in prop_seq and prop_age_us', () => {
    const r = parseRecordedRun(`${HEADER12}\n0,10,0.0,0.3,0,3,0.0,0.0,263,0,-1,-1`, 'Test');
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.run.rows).toHaveLength(1);
  });
});

describe('scenario selection in the replay UI', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    window.history.replaceState(null, '', window.location.pathname);
  });
  afterEach(() => {
    vi.useRealTimers();
    window.history.replaceState(null, '', window.location.pathname);
  });

  const text = (id: string) => screen.getByTestId(id).textContent;
  const advance = (ms: number) =>
    act(() => {
      vi.advanceTimersByTime(ms);
    });
  async function settle() {
    await act(async () => {
      await vi.dynamicImportSettled();
    });
    await act(async () => undefined);
  }
  async function mount(props: { initialMode?: 'mock' | 'replay'; initialScenario?: 'baseline' | 's3' | 's4' } = { initialMode: 'replay' }) {
    const adapter = new MockTelemetryAdapter({ seed: 1, tickMs: 50 });
    const spy = vi.spyOn(adapter, 'sendCommand');
    render(<App adapter={adapter} {...props} />);
    await settle();
    return { adapter, spy };
  }
  async function choose(label: string) {
    fireEvent.click(screen.getByRole('button', { name: label }));
    await settle();
  }

  it('shows the picker with the baseline selected and its original totals unchanged', async () => {
    await mount();
    const buttons = within(screen.getByTestId('scenario-switch')).getAllByRole('button');
    expect(buttons.map((b) => b.textContent)).toEqual(['Baseline', 'S3 · slow AI', 'S4 · AI killed']);
    expect(buttons.map((b) => b.getAttribute('aria-pressed'))).toEqual(['true', 'false', 'false']);
    expect(text('naive-final')).toContain('300 cycles · 46 in keep-out · OK 300 · clamped 0 · stopped 0 · max x 1.28');
    expect(text('safebeat-final')).toContain('300 cycles · 0 in keep-out · OK 0 · clamped 164 · stopped 136 · max x 0.29');
    expect(text('safebeat-final')).not.toContain('held');
    expect(window.location.hash).toBe('#replay');
    expect(screen.getByTestId('replay-not-recorded')).not.toHaveTextContent('decision_us');
  });

  it('S3: loads its own files, shows 66 vs 0 and the hold counts, and labels verdict 3', async () => {
    await mount();
    await choose('S3 · slow AI');
    expect(screen.getByRole('button', { name: 'S3 · slow AI' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('results/s3_naive.csv')).toBeInTheDocument();
    expect(screen.getByText('results/s3_safe.csv')).toBeInTheDocument();
    expect(text('naive-final')).toContain('300 cycles · 66 in keep-out · OK 300 · clamped 0 · stopped 0 · max x');
    expect(text('safebeat-final')).toContain('300 cycles · 0 in keep-out · OK 77 · clamped 0 · stopped 0 · held late 223 · max x');
    expect(text('safebeat-final')).not.toContain('held lost');
    expect(text('scenario-summary')).toContain('V_HOLD_LATE');
    expect(text('safebeat-verdict')).toBe('3 · Held: AI command late (V_HOLD_LATE)');
    expect(text('naive-verdict')).toBe('0 · OK');
    expect(window.location.hash).toBe('#replay/s3');
    expect(screen.getByTestId('replay-not-recorded')).toHaveTextContent('decision_us, period_us, prop_seq, prop_age_us');
    expect(screen.getByTestId('verdict-legend')).toHaveTextContent('3 = Held: AI command late (V_HOLD_LATE), 4 = Held: AI link lost (V_HOLD_LOST)');
  });

  it('S3: playback, seek and restart reach 66 vs 0 and end on the recorded last SafeBeat verdict', async () => {
    await mount();
    await choose('S3 · slow AI');
    const { safe } = await loadPair('s3');
    const last = safe.rows[safe.rows.length - 1];
    fireEvent.change(screen.getByTestId('replay-scrubber'), { target: { value: '100000' } });
    expect(text('naive-so-far')).toBe('66');
    expect(text('safebeat-so-far')).toBe('0');
    expect(text('replay-time')).toContain('end of recorded runs');
    expect(text('safebeat-verdict')).toBe(`${last?.verdict} · ${VERDICT_LABEL[last?.verdict ?? 0]}`);
    fireEvent.click(screen.getByRole('button', { name: 'Restart' }));
    expect(text('naive-so-far')).toBe('0');
    expect(text('naive-cycle')).toBe('0 (1 of 300)');
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    advance(4000);
    expect(text('naive-so-far')).toBe('66');
    expect(screen.getByRole('button', { name: 'Play' })).toBeInTheDocument(); // stopped, not looping
  });

  it('S4: loads its own files, shows 80 vs 0, and passes through verdict 4 during playback', async () => {
    await mount();
    await choose('S4 · AI killed');
    expect(screen.getByText('results/s4_naive.csv')).toBeInTheDocument();
    expect(text('naive-final')).toContain('300 cycles · 80 in keep-out · OK 300 · clamped 0 · stopped 0 · max x');
    expect(text('safebeat-final')).toContain('300 cycles · 0 in keep-out · OK 141 · clamped 0 · stopped 0 · held late 1 · held lost 158 · max x');
    expect(text('scenario-summary')).toContain('V_HOLD_LOST');
    expect(window.location.hash).toBe('#replay/s4');
    const { safe } = await loadPair('s4');
    const firstLost = safe.rows.find((r) => r.verdict === 4);
    expect(firstLost).toBeDefined();
    fireEvent.change(screen.getByTestId('replay-scrubber'), { target: { value: String(firstLost?.elapsedMs) } });
    expect(text('safebeat-verdict')).toBe('4 · Held: AI link lost (V_HOLD_LOST)');
    fireEvent.change(screen.getByTestId('replay-scrubber'), { target: { value: '100000' } });
    expect(text('naive-so-far')).toBe('80');
    expect(text('safebeat-so-far')).toBe('0');
  });

  it('switching scenario stops playback, resets the clock and the counts; switching back restores the baseline; no commands are sent', async () => {
    const { adapter, spy } = await mount();
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    advance(1500);
    expect(text('replay-time')).not.toMatch(/^00:00\.000/);
    await choose('S3 · slow AI');
    expect(text('replay-time')).toMatch(/^00:00\.000/);
    expect(screen.getByRole('button', { name: 'Play' })).toBeInTheDocument();
    expect(text('naive-so-far')).toBe('0');
    advance(1000); // nothing keeps running after the switch
    expect(text('replay-time')).toMatch(/^00:00\.000/);
    await choose('Baseline');
    expect(text('naive-final')).toContain('46 in keep-out');
    expect(window.location.hash).toBe('#replay');
    expect(spy).not.toHaveBeenCalled();
    expect(adapter.running).toBe(false);
  });

  it('opens the scenario named in the URL hash and normalises an unknown one to the baseline', async () => {
    window.location.hash = '#replay/s4';
    await mount({});
    expect(screen.getByTestId('replay-banner')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'S4 · AI killed' })).toHaveAttribute('aria-pressed', 'true');
    expect(text('naive-final')).toContain('80 in keep-out');
    expect(window.location.hash).toBe('#replay/s4');
  });

  it('falls back to the baseline for an unknown scenario id', async () => {
    window.location.hash = '#replay/zzz';
    await mount({});
    expect(screen.getByRole('button', { name: 'Baseline' })).toHaveAttribute('aria-pressed', 'true');
    expect(text('naive-final')).toContain('46 in keep-out');
    expect(window.location.hash).toBe('#replay');
  });

  it('initialScenario selects a scenario without a hash, and leaving replay clears the hash', async () => {
    await mount({ initialMode: 'replay', initialScenario: 's3' });
    expect(text('naive-final')).toContain('66 in keep-out');
    fireEvent.click(screen.getByRole('button', { name: 'Mock demo (simulated)' }));
    advance(300);
    expect(window.location.hash).toBe('');
    expect(screen.getByTestId('mock-banner')).toBeInTheDocument();
  });

  it('a plain #replay URL stays on the baseline and mock mode stays the default', async () => {
    window.location.hash = '#replay';
    await mount({});
    expect(text('naive-final')).toContain('46 in keep-out');
    window.location.hash = '';
  });
});

describe('ReplayDashboard with injected data', () => {
  const settleOnly = async () => {
    await act(async () => undefined);
  };
  const row = (c: number, t: number, v: number, k = 0) => `${c},${t},0.${c},0.3,${k},${v},0.000,0.000,10,10,-1,-1`;

  it('shows no picker when no scenarios are given (single-pair use is unchanged)', async () => {
    render(<ReplayDashboard load={() => Promise.resolve({ naive: `${HEADER12}\n${row(0, 0, 0)}`, safebeat: `${HEADER12}\n${row(0, 0, 3)}` })} files={{ naive: 'n.csv', safebeat: 's.csv' }} />);
    await settleOnly();
    expect(screen.queryByTestId('scenario-switch')).not.toBeInTheDocument();
    expect(screen.getByTestId('safebeat-final')).toHaveTextContent('1 cycles · 0 in keep-out · OK 0 · clamped 0 · stopped 0 · held late 1 · max x 0.00');
  });

  it('calls onScenarioChange with the chosen id', async () => {
    const onChange = vi.fn();
    const scenarios = [
      { id: 'a', label: 'Alpha', summary: 'first' },
      { id: 'b', label: 'Beta', summary: 'second' },
    ];
    render(<ReplayDashboard load={() => Promise.resolve({ naive: `${HEADER}\n0,0,0,0,0,0,0,0`, safebeat: `${HEADER}\n0,0,0,0,0,0,0,0` })} files={{ naive: 'n', safebeat: 's' }} scenarios={scenarios} scenarioId="a" onScenarioChange={onChange} />);
    await settleOnly();
    expect(screen.getByTestId('scenario-summary')).toHaveTextContent('first');
    fireEvent.click(screen.getByRole('button', { name: 'Beta' }));
    expect(onChange).toHaveBeenCalledWith('b');
  });

  it.each([
    ['a load failure', () => Promise.reject(new Error('gone')), 'Could not load recorded runs: gone'],
    [
      'a naive file missing a column',
      () => Promise.resolve({ naive: `${HEADER12.replace(',vy_sent', '')}\n0,0,0.0,0.3,0,0,0.000,10,10,-1,-1`, safebeat: `${HEADER12}\n${row(0, 0, 3)}` }),
      'Naive: missing column(s) vy_sent',
    ],
    ['an unknown verdict in the SafeBeat file', () => Promise.resolve({ naive: `${HEADER12}\n${row(0, 0, 0)}`, safebeat: `${HEADER12}\n${row(0, 0, 9)}` }), 'SafeBeat: line 2: unknown verdict 9'],
    ['an empty SafeBeat file', () => Promise.resolve({ naive: `${HEADER12}\n${row(0, 0, 0)}`, safebeat: '' }), 'SafeBeat: no data rows'],
  ])('shows a clear error for %s', async (_name, load, message) => {
    render(<ReplayDashboard load={load} files={{ naive: 'n.csv', safebeat: 's.csv' }} />);
    await settleOnly();
    expect(screen.getByTestId('replay-error')).toHaveTextContent(message);
    expect(screen.queryByTestId('replay-controls')).not.toBeInTheDocument();
  });
});
