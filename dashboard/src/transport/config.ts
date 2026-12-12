import { DEFAULT_STALE_AFTER_MS } from '@/domain/constants';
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

export interface UiConfig {
  /** No accepted frame for longer than this marks telemetry STALE. */
  staleAfterMs: number;
}

export const DEFAULT_UI_CONFIG: UiConfig = { staleAfterMs: DEFAULT_STALE_AFTER_MS };

/** Parse dashboard (not adapter) settings. Invalid values fall back to defaults. */
export function readUiConfig(env: Record<string, unknown>): UiConfig {
  return { staleAfterMs: int(env.VITE_TELEMETRY_STALE_MS, DEFAULT_UI_CONFIG.staleAfterMs, 100, 60_000) };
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
