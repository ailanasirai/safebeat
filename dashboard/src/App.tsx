import { useState } from 'react';
import { TelemetryProvider } from '@/state/TelemetryProvider';
import { readConfig, readUiConfig } from '@/transport/config';
import { createAdapter } from '@/transport/createAdapter';
import type { TelemetryAdapter } from '@/transport/TelemetryAdapter';
import { Dashboard } from '@/ui/Dashboard';

export interface AppProps {
  /** Inject an adapter (tests, integration). Defaults to the configured adapter. */
  adapter?: TelemetryAdapter;
}

export function App({ adapter }: AppProps) {
  const [instance] = useState<TelemetryAdapter>(() => adapter ?? createAdapter(readConfig(import.meta.env)));
  const [uiConfig] = useState(() => readUiConfig(import.meta.env));
  return (
    <TelemetryProvider adapter={instance} staleAfterMs={uiConfig.staleAfterMs}>
      <Dashboard />
    </TelemetryProvider>
  );
}
