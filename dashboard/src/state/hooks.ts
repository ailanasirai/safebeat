import { useContext } from 'react';
import { CommandsContext, DashboardStateContext, type CommandsApi } from './contexts';
import type { DashboardState } from './dashboardReducer';

export function useDashboardState(): DashboardState {
  const v = useContext(DashboardStateContext);
  if (!v) throw new Error('useDashboardState must be used inside TelemetryProvider');
  return v;
}

export function useCommands(): CommandsApi {
  const v = useContext(CommandsContext);
  if (!v) throw new Error('useCommands must be used inside TelemetryProvider');
  return v;
}
