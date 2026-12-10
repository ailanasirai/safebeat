import { useCallback, useEffect, useMemo, useReducer, useRef, type ReactNode } from 'react';
import { FAULT_LABEL, FRAME_QUEUE_CAPACITY, UI_FLUSH_INTERVAL_MS } from '@/domain/constants';
import type { CommandResult, DashboardCommand } from '@/domain/telemetry';
import type { TelemetryAdapter } from '@/transport/TelemetryAdapter';
import { commandKey, dashboardReducer, initDashboardState, type QueueItem } from './dashboardReducer';
import { CommandsContext, DashboardStateContext, type CommandsApi } from './contexts';

function commandLabel(cmd: DashboardCommand): string {
  switch (cmd.type) {
    case 'INJECT_FAULT':
      return FAULT_LABEL[cmd.fault];
    case 'CLEAR_FAULTS':
      return 'Clear faults';
    case 'REQUEST_RECOVERY':
      return 'Recovery';
    case 'RESET_SCENARIO':
      return 'Reset';
  }
}

export interface TelemetryProviderProps {
  adapter: TelemetryAdapter;
  flushIntervalMs?: number;
  children: ReactNode;
}

/**
 * Subscribes to an adapter, queues inbound data (bounded) and flushes it to
 * React state at most once per `flushIntervalMs` (default 50 ms = 20 Hz).
 */
export function TelemetryProvider({ adapter, flushIntervalMs = UI_FLUSH_INTERVAL_MS, children }: TelemetryProviderProps) {
  const [state, dispatch] = useReducer(dashboardReducer, adapter.source, initDashboardState);
  const queueRef = useRef<QueueItem[]>([]);
  const flushGeneration = useRef(0);

  useEffect(() => {
    const queue = queueRef.current;
    const push = (item: QueueItem) => {
      queue.push(item);
      if (queue.length > FRAME_QUEUE_CAPACITY) queue.splice(0, queue.length - FRAME_QUEUE_CAPACITY);
    };
    const unsubs = [
      adapter.onFrame((frame) => push({ kind: 'frame', frame })),
      adapter.onEvent((event) => push({ kind: 'event', event })),
      adapter.onDroppedFrame((reason, total) => push({ kind: 'dropped', reason, total })),
      adapter.onStatus((status) => dispatch({ type: 'STATUS', status })),
    ];
    const timer = setInterval(() => {
      if (queue.length === 0) return;
      flushGeneration.current += 1;
      dispatch({ type: 'BATCH', items: queue.splice(0) });
    }, flushIntervalMs);
    adapter.connect();
    dispatch({ type: 'STATUS', status: adapter.status });
    return () => {
      clearInterval(timer);
      for (const u of unsubs) u();
      adapter.disconnect();
      queue.length = 0;
    };
  }, [adapter, flushIntervalMs]);

  const send = useCallback(
    async (cmd: DashboardCommand): Promise<CommandResult> => {
      const key = commandKey(cmd);
      const queue = queueRef.current;
      const mark = queue.length;
      const generation = flushGeneration.current;
      dispatch({ type: 'COMMAND_PENDING', key });
      let result: CommandResult;
      try {
        result = await adapter.sendCommand(cmd);
      } catch (e) {
        result = { ok: false, reason: e instanceof Error ? e.message : 'Unknown error' };
      }
      if (result.ok && cmd.type === 'RESET_SCENARIO') {
        // Discard data queued before the reset, keep what the reset produced.
        if (generation === flushGeneration.current) queue.splice(0, mark);
        dispatch({ type: 'RESET' });
      }
      dispatch({ type: 'COMMAND_DONE', key, label: commandLabel(cmd), result });
      return result;
    },
    [adapter],
  );

  const commands = useMemo<CommandsApi>(() => ({ send }), [send]);

  return (
    <DashboardStateContext.Provider value={state}>
      <CommandsContext.Provider value={commands}>{children}</CommandsContext.Provider>
    </DashboardStateContext.Provider>
  );
}
