import { useEffect, useMemo, useState } from 'react';
import { CircleAlert, Film, Pause, Play, RotateCcw } from 'lucide-react';
import { formatClock } from '@/domain/format';
import { keepOutSoFar, parseRecordedRun, RECORDED_VERDICTS, rowIndexAt, VERDICT_LABEL, type RecordedRun } from '@/domain/recordedRun';
import { Button } from '../primitives/Button';
import { Card } from '../primitives/Card';
import { SERIES } from '../theme';
import { RecordedWorkspace, workspaceBounds } from './RecordedWorkspace';
import { useReplayClock } from './useReplayClock';

export interface ReplaySources {
  naive: string;
  safebeat: string;
}

/** One selectable recorded scenario (the app's registry entries satisfy this shape). */
export interface ReplayScenarioOption {
  id: string;
  label: string;
  summary: string;
}

export interface ReplayDashboardProps {
  /** Loads the CSV texts. The app passes the repository results/ loader. */
  load: () => Promise<ReplaySources>;
  /** File names shown to the user. */
  files: { naive: string; safebeat: string };
  /** Optional scenario picker. Without it the view replays the single pair given by `load`. */
  scenarios?: readonly ReplayScenarioOption[];
  scenarioId?: string;
  onScenarioChange?: (id: string) => void;
}

type LoadState = { kind: 'loading' } | { kind: 'error'; message: string } | { kind: 'ready'; naive: RecordedRun; safebeat: RecordedRun };

const NOT_RECORDED = ['Control-loop latency and jitter', 'AI response time', 'AI heartbeat', 'Patient vitals (heart rate, SpO₂)', 'Full supervisor state (NORMAL / DEGRADED / SAFE STOP / RECOVER)'];
/** Items for which a recording that has extra columns (decision_us, period_us, ...) may hold related data that replay does not read. */
const MAY_HAVE_EXTRA_COLUMNS = new Set(['Control-loop latency and jitter', 'AI response time']);

/** Final totals line. Hold counts appear only when a run has holds, so runs without them read exactly as before. */
function totalsLine(run: RecordedRun): string {
  const v = run.totals.verdicts;
  const holds = [v[3] > 0 ? ` · held late ${v[3]}` : '', v[4] > 0 ? ` · held lost ${v[4]}` : ''].join('');
  return `${run.totals.cycles} cycles · ${run.totals.inKeepOut} in keep-out · OK ${v[0]} · clamped ${v[1]} · stopped ${v[2]}${holds} · max x ${run.totals.maxX.toFixed(2)}`;
}

/**
 * Recorded QNX VM replay. Reads only the recorded CSV columns, plays both runs
 * side by side on their own normalised time axis, and never sends commands.
 */
export function ReplayDashboard({ load, files, scenarios, scenarioId, onScenarioChange }: ReplayDashboardProps) {
  const [state, setState] = useState<LoadState>({ kind: 'loading' });

  useEffect(() => {
    let alive = true;
    load()
      .then((src) => {
        const n = parseRecordedRun(src.naive, 'Naive');
        const s = parseRecordedRun(src.safebeat, 'SafeBeat');
        if (!alive) return;
        if (!n.ok) setState({ kind: 'error', message: n.error });
        else if (!s.ok) setState({ kind: 'error', message: s.error });
        else setState({ kind: 'ready', naive: n.run, safebeat: s.run });
      })
      .catch((e: unknown) => {
        if (alive) setState({ kind: 'error', message: `Could not load recorded runs: ${e instanceof Error ? e.message : String(e)}` });
      });
    return () => {
      alive = false;
    };
  }, [load]);

  return (
    <div className="min-h-screen bg-surface text-ink">
      <div
        role="note"
        data-testid="replay-banner"
        className="sticky top-0 z-20 border-b border-info/50 bg-[#0c1a2b] px-3 py-1.5 text-center text-xs font-semibold tracking-wide text-info"
      >
        <span className="inline-flex items-center gap-2">
          <Film size={14} aria-hidden="true" />
          RECORDED QNX VM REPLAY — NOT LIVE DATA
        </span>
        <span className="block font-normal text-ink-muted">One recorded run per controller on VMware. Results are indicative.</span>
      </div>
      <header className="border-b border-line px-4 py-3 lg:px-6">
        <h1 className="text-lg font-bold text-ink">
          SafeBeat <span className="font-normal text-ink-muted">Recorded run replay</span>
        </h1>
        <p className="text-[11px] text-ink-faint">
          Sources: <code>{files.naive}</code> and <code>{files.safebeat}</code>. Playback only; no commands are sent to the simulator or supervisor.
        </p>
        {scenarios && scenarios.length > 1 && (
          <div className="mt-2">
            <nav aria-label="Recorded scenario" className="flex flex-wrap gap-1" data-testid="scenario-switch">
              {scenarios.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  aria-pressed={scenarioId === s.id}
                  onClick={() => onScenarioChange?.(s.id)}
                  className={`min-h-9 rounded-sm border px-3 text-xs font-medium ${scenarioId === s.id ? 'border-brand/60 bg-brand/10 text-brand' : 'border-line text-ink-muted hover:text-ink'}`}
                >
                  {s.label}
                </button>
              ))}
            </nav>
            <p className="mt-1 text-[11px] text-ink-muted" data-testid="scenario-summary">
              {scenarios.find((s) => s.id === scenarioId)?.summary}
            </p>
          </div>
        )}
      </header>
      {state.kind === 'loading' && <p className="p-4 text-sm text-ink-muted">Loading recorded runs…</p>}
      {state.kind === 'error' && (
        <div role="alert" data-testid="replay-error" className="m-4 flex items-start gap-2 rounded-md border-2 border-danger/70 bg-danger/10 p-4 text-sm text-ink">
          <CircleAlert size={18} aria-hidden="true" className="text-danger" />
          <span>{state.message}</span>
        </div>
      )}
      {state.kind === 'ready' && <ReplayView naive={state.naive} safebeat={state.safebeat} />}
    </div>
  );
}

function ReplayView({ naive, safebeat }: { naive: RecordedRun; safebeat: RecordedRun }) {
  const duration = Math.max(naive.durationMs, safebeat.durationMs);
  const extraColumns = [...new Set([...naive.extraColumns, ...safebeat.extraColumns])];
  const clock = useReplayClock(duration);
  const bounds = useMemo(() => workspaceBounds([naive, safebeat]), [naive, safebeat]);
  const runs = [
    { run: naive, color: SERIES.naive, key: 'naive', title: 'Naive', subtitle: 'Design A · AI and loop in one process' },
    { run: safebeat, color: SERIES.safebeat, key: 'safebeat', title: 'SafeBeat', subtitle: 'Design B · supervisor separated' },
  ];

  return (
    <main className="grid gap-3 p-3 lg:gap-4 lg:p-4">
      <Card title="Playback" icon={<Film size={14} />} testId="replay-controls">
        <div className="flex flex-wrap items-center gap-2">
          {clock.playing ? (
            <Button variant="primary" icon={<Pause size={16} />} onClick={clock.pause}>
              Pause
            </Button>
          ) : (
            <Button variant="primary" icon={<Play size={16} />} onClick={clock.play}>
              Play
            </Button>
          )}
          <Button icon={<RotateCcw size={16} />} onClick={clock.restart}>
            Restart
          </Button>
          <label className="flex items-center gap-2 text-xs text-ink-muted">
            Speed
            <select
              className="min-h-11 rounded-md border border-line bg-raised px-2 text-ink"
              value={clock.speed}
              onChange={(e) => clock.setSpeed(Number(e.target.value))}
              aria-label="Playback speed"
            >
              {[0.25, 0.5, 1, 2, 4].map((s) => (
                <option key={s} value={s}>
                  {s}×
                </option>
              ))}
            </select>
          </label>
          <span className="ml-auto font-mono text-sm tabular-nums text-ink" data-testid="replay-time">
            {formatClock(clock.elapsedMs)} / {formatClock(duration)}
            {clock.ended ? ' · end of recorded runs' : ''}
          </span>
        </div>
        <input
          type="range"
          className="mt-3 w-full accent-brand"
          min={0}
          max={duration}
          step={10}
          value={clock.elapsedMs}
          onChange={(e) => clock.seek(Number(e.target.value))}
          aria-label="Replay timeline (recorded elapsed time)"
          data-testid="replay-scrubber"
        />
        <p className="mt-1 text-[11px] text-ink-faint">
          Each run plays on its own time axis starting at 0 (the runs were recorded separately). Playback follows the recorded timestamps, including irregular intervals; the nominal cycle is 10 ms.
        </p>
      </Card>

      <div className="grid gap-3 lg:grid-cols-2 lg:gap-4">
        {runs.map(({ run, color, key, title, subtitle }) => {
          const index = rowIndexAt(run, clock.elapsedMs);
          const row = index >= 0 ? run.rows[index] : undefined;
          return (
            <Card key={key} title={title} subtitle={subtitle} testId={`replay-${key}`}>
              <RecordedWorkspace run={run} index={index} bounds={bounds} color={color} testId={`workspace-${key}`} />
              <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-2 text-xs sm:grid-cols-3">
                <Stat label="Cycle" value={row ? `${row.cycle} (${index + 1} of ${run.totals.cycles})` : '—'} testId={`${key}-cycle`} />
                <Stat label="Recorded verdict" value={row ? `${row.verdict} · ${VERDICT_LABEL[row.verdict]}` : '—'} testId={`${key}-verdict`} />
                <Stat label="Arm x, y" value={row ? `${row.armX.toFixed(3)}, ${row.armY.toFixed(3)}` : '—'} testId={`${key}-pos`} />
                <Stat label="In keep-out now" value={row ? (row.inKeepOut ? 'Yes' : 'No') : '—'} tone={row?.inKeepOut ? 'text-danger font-semibold' : undefined} testId={`${key}-inside`} />
                <Stat label="In keep-out so far" value={String(keepOutSoFar(run, index))} testId={`${key}-so-far`} />
                <Stat label="Recorded t_ms (original)" value={row ? String(row.tMs) : '—'} testId={`${key}-tms`} />
              </dl>
              <div className="mt-3 rounded-md border border-line bg-raised px-3 py-2 text-xs" data-testid={`${key}-final`}>
                <p className="text-[10px] uppercase tracking-wider text-ink-faint">Final run totals (whole recording)</p>
                <p className="mt-1 font-mono text-ink">
                  {totalsLine(run)}
                </p>
              </div>
            </Card>
          );
        })}
      </div>

      <Card title="Not recorded in these runs" testId="replay-not-recorded">
        {extraColumns.length === 0 ? (
          <p className="text-xs text-ink-muted">The CSV files contain only cycle, timestamp, arm position, keep-out flag, verdict and the velocity sent. These are not shown in replay mode:</p>
        ) : (
          <>
            <p className="text-xs text-ink-muted">Replay reads only cycle, timestamp, arm position, keep-out flag, verdict and the velocity sent. These recordings also contain the columns {extraColumns.join(', ')}, which replay does not read or display.</p>
            <p className="mt-1 text-xs text-ink-muted">These are not shown in replay mode:</p>
          </>
        )}
        <ul className="mt-2 list-disc pl-5 text-xs text-ink-faint">
          {NOT_RECORDED.map((n) => (
            <li key={n}>{n}: {extraColumns.length > 0 && MAY_HAVE_EXTRA_COLUMNS.has(n) ? 'not shown (related CSV columns are not read by replay)' : 'not recorded'}</li>
          ))}
        </ul>
        <p className="mt-2 text-xs text-ink-muted" data-testid="verdict-legend">
          Verdict codes: {RECORDED_VERDICTS.map((v) => `${v} = ${VERDICT_LABEL[v]}`).join(', ')}.
        </p>
      </Card>
    </main>
  );
}

function Stat({ label, value, tone = 'text-ink', testId }: { label: string; value: string; tone?: string | undefined; testId: string }) {
  return (
    <div>
      <dt className="text-ink-faint">{label}</dt>
      <dd className={`font-mono tabular-nums ${tone}`} data-testid={testId}>
        {value}
      </dd>
    </div>
  );
}
