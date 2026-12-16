import { useEffect, useMemo, useState } from 'react';
import { DEFAULT_SCENARIO_ID, findScenario, loadRecordedSources, REPLAY_SCENARIOS, type ReplayScenarioId } from '@/replay/recordedSources';
import { TelemetryProvider } from '@/state/TelemetryProvider';
import { readConfig, readUiConfig } from '@/transport/config';
import { createAdapter } from '@/transport/createAdapter';
import type { TelemetryAdapter } from '@/transport/TelemetryAdapter';
import { Dashboard } from '@/ui/Dashboard';
import { ReplayDashboard, type ReplaySources } from '@/ui/replay/ReplayDashboard';

export type AppMode = 'mock' | 'replay';

export interface AppProps {
  /** Inject an adapter (tests, integration). Defaults to the configured adapter. */
  adapter?: TelemetryAdapter;
  /** Initial mode. Default: `replay` when the URL hash is `#replay` or `#replay/<scenario>`, otherwise `mock`. */
  initialMode?: AppMode;
  /** Initial replay scenario. Default: the one named in the URL hash (`#replay/s3`), otherwise the baseline pair. */
  initialScenario?: ReplayScenarioId;
  /** Loader for the baseline recorded pair (tests). Default: the repository results/ CSV files. */
  loadRecorded?: () => Promise<ReplaySources>;
}

const hash = (): string => (typeof window !== 'undefined' ? window.location.hash : '');
const modeFromHash = (): AppMode => (hash() === '#replay' || hash().startsWith('#replay/') ? 'replay' : 'mock');
/** `#replay/s3` selects S3. A missing or unknown scenario falls back to the baseline pair. */
const scenarioFromHash = (): ReplayScenarioId => findScenario(/^#replay\/([a-z0-9]+)$/.exec(hash())?.[1])?.id ?? DEFAULT_SCENARIO_ID;
const hashFor = (mode: AppMode, scenario: ReplayScenarioId): string => (mode !== 'replay' ? '' : scenario === DEFAULT_SCENARIO_ID ? '#replay' : `#replay/${scenario}`);

export function App({ adapter, initialMode, initialScenario, loadRecorded = loadRecordedSources }: AppProps) {
  const [instance] = useState<TelemetryAdapter>(() => adapter ?? createAdapter(readConfig(import.meta.env)));
  const [uiConfig] = useState(() => readUiConfig(import.meta.env));
  const [mode, setMode] = useState<AppMode>(() => initialMode ?? modeFromHash());
  const [scenarioId, setScenarioId] = useState<ReplayScenarioId>(() => initialScenario ?? scenarioFromHash());
  // The baseline loader can be injected (tests); S3 and S4 always load their repository CSV files.
  const scenarios = useMemo(() => REPLAY_SCENARIOS.map((s) => (s.id === DEFAULT_SCENARIO_ID ? { ...s, load: loadRecorded } : s)), [loadRecorded]);
  const scenario = scenarios.find((s) => s.id === scenarioId) ?? scenarios[0];

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const target = hashFor(mode, scenarioId);
    if (window.location.hash !== target) window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}${target}`);
  }, [mode, scenarioId]);

  return (
    <>
      <nav aria-label="Dashboard mode" className="flex gap-1 border-b border-line bg-panel px-3 py-1.5" data-testid="mode-switch">
        {(
          [
            ['mock', 'Mock demo (simulated)'],
            ['replay', 'Recorded QNX replay'],
          ] as const
        ).map(([m, label]) => (
          <button
            key={m}
            type="button"
            aria-pressed={mode === m}
            onClick={() => setMode(m)}
            className={`min-h-9 rounded-sm border px-3 text-xs font-medium ${mode === m ? 'border-brand/60 bg-brand/10 text-brand' : 'border-line text-ink-muted hover:text-ink'}`}
          >
            {label}
          </button>
        ))}
      </nav>
      {mode === 'mock' ? (
        // The mock adapter runs only in mock mode; leaving it disconnects the adapter.
        <TelemetryProvider adapter={instance} staleAfterMs={uiConfig.staleAfterMs}>
          <Dashboard />
        </TelemetryProvider>
      ) : (
        // key: switching scenario remounts the view, so loading state and the playback clock start fresh.
        scenario && (
          <ReplayDashboard
            key={scenario.id}
            load={scenario.load}
            files={scenario.files}
            scenarios={scenarios}
            scenarioId={scenario.id}
            onScenarioChange={(id) => setScenarioId(findScenario(id)?.id ?? DEFAULT_SCENARIO_ID)}
          />
        )
      )}
    </>
  );
}
