import type { AdapterConfig } from './config';
import { MockTelemetryAdapter } from './MockTelemetryAdapter';
import { QnxTelemetryAdapter } from './QnxTelemetryAdapter';
import type { TelemetryAdapter } from './TelemetryAdapter';

/** The only place that knows about concrete adapters. */
export function createAdapter(config: AdapterConfig): TelemetryAdapter {
  if (config.source === 'qnx') return new QnxTelemetryAdapter({ bridgeUrl: config.bridgeUrl });
  return new MockTelemetryAdapter({ seed: config.seed, tickMs: config.tickMs });
}
