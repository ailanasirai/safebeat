import { useEffect, useState } from 'react';
import { loadRecordedSources, RECORDED_FILES } from '@/replay/recordedSources';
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
  /** Initial mode. Default: `replay` when the URL hash is `#replay`, otherwise `mock`. */
  initialMode?: AppMode;
  /** Recorded-run loader (tests). Default: the repository results/ CSV files. */
  loadRecorded?: () => Promise<ReplaySources>;
}

const modeFromHash = (): AppMode => (typeof window !== 'undefined' && window.location.hash === '#replay' ? 'replay' : 'mock');

export function App({ adapter, initialMode, loadRecorded = loadRecordedSources }: AppProps) {
  const [instance] = useState<TelemetryAdapter>(() => adapter ?? createAdapter(readConfig(import.meta.env)));
  const [uiConfig] = useState(() => readUiConfig(import.meta.env));
  const [mode, setMode] = useState<AppMode>(() => initialMode ?? modeFromHash());

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const target = mode === 'replay' ? '#replay' : '';
    if (window.location.hash !== target) window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}${target}`);
  }, [mode]);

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
        <ReplayDashboard load={loadRecorded} files={RECORDED_FILES} />
      )}
    </>
  );
}
