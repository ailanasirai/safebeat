import { createContext } from 'react';
import type { CommandResult, DashboardCommand } from '@/domain/telemetry';
import type { DashboardState } from './dashboardReducer';

export interface CommandsApi {
  send(cmd: DashboardCommand): Promise<CommandResult>;
  /** The provider's monotonic clock (same base as DashboardState.lastValidAtMs). */
  now(): number;
  /** Freshness limit in use. */
  staleAfterMs: number;
}

export const DashboardStateContext = createContext<DashboardState | null>(null);
export const CommandsContext = createContext<CommandsApi | null>(null);
