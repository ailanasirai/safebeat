import type { TelemetrySource } from '@/domain/telemetry';

export interface AdapterConfig {
  source: TelemetrySource;
  seed: number;
  tickMs: number;
  bridgeUrl: string;
}

export const DEFAULT_CONFIG: AdapterConfig = { source: 'mock', seed: 1, tickMs: 50, bridgeUrl: '' };

function int(v: unknown, fallback: number, min: number, max: number): number {
  if (typeof v !== 'string' || v.trim() === '') return fallback;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) return fallback;
  return n;
}

/** Parse Vite env values. Invalid values fall back to safe defaults (mock). */
export function readConfig(env: Record<string, unknown>): AdapterConfig {
  const source: TelemetrySource = env.VITE_TELEMETRY_SOURCE === 'qnx' ? 'qnx' : 'mock';
  return {
    source,
    seed: int(env.VITE_MOCK_SEED, DEFAULT_CONFIG.seed, 0, 2 ** 32 - 1),
    tickMs: int(env.VITE_MOCK_TICK_MS, DEFAULT_CONFIG.tickMs, 20, 1000),
    bridgeUrl: typeof env.VITE_QNX_BRIDGE_URL === 'string' ? env.VITE_QNX_BRIDGE_URL : '',
  };
}
