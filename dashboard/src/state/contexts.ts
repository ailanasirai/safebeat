import { createContext } from 'react';
import type { DashboardCommand } from '@/domain/telemetry';
import type { CommandOutcomeKind, DashboardState } from './dashboardReducer';

/**
 * Result of `send`. `blocked` means the availability policy refused it and
 * nothing was sent. The promise always settles, at the latest when the
 * acknowledgement timeout expires.
 */
export type CommandOutcome = { outcome: 'accepted'; requestId: string } | { outcome: Exclude<CommandOutcomeKind, 'accepted'> | 'blocked'; reason: string; requestId: string | null };

export interface CommandsApi {
  send(cmd: DashboardCommand): Promise<CommandOutcome>;
  /** The provider's monotonic clock (same base as DashboardState.lastValidAtMs). */
  now(): number;
  /** Freshness limit in use. */
  staleAfterMs: number;
}

export const DashboardStateContext = createContext<DashboardState | null>(null);
export const CommandsContext = createContext<CommandsApi | null>(null);
