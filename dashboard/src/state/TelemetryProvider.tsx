import { useCallback, useEffect, useMemo, useReducer, useRef, type ReactNode } from 'react';
import { DEFAULT_STALE_AFTER_MS, FAULT_LABEL, FRAME_QUEUE_CAPACITY, HEALTH_CHECK_INTERVAL_MS, UI_FLUSH_INTERVAL_MS } from '@/domain/constants';
import type { CommandResult, DashboardCommand, TelemetryFrame } from '@/domain/telemetry';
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

/** Result for a repeat of a command that is still in flight. It is not sent and not logged. */
export const DUPLICATE_IN_FLIGHT: CommandResult = { ok: false, reason: 'Duplicate request ignored: the same command is still in progress' };

export interface TelemetryProviderProps {
  adapter: TelemetryAdapter;
  /** Telemetry flush interval (UI budget). Default 50 ms = 20 Hz. */
  flushIntervalMs?: number;
  /** Freshness limit for accepted frames. Default DEFAULT_STALE_AFTER_MS. */
  staleAfterMs?: number;
  /** Monotonic clock for receipt times and freshness. Default performance.now. */
  now?: () => number;
  children: ReactNode;
}

const defaultNow = () => performance.now();

function sameFaults(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((f, i) => f === b[i]);
}

/**
 * True when a frame differs from the previous one in a way the operator must
 * see without delay. Pure, exported for tests.
 */
export function isSafetyRelevantChange(prev: TelemetryFrame | null, next: TelemetryFrame): boolean {
  if (!prev) return true;
  return (
    prev.sessionId !== next.sessionId ||
    prev.supervisor.state !== next.supervisor.state ||
    prev.supervisor.activeRule !== next.supervisor.activeRule ||
    !sameFaults(prev.activeFaults, next.activeFaults) ||
    prev.ai.link !== next.ai.link ||
    prev.naive.status !== next.naive.status ||
    prev.safebeat.status !== next.safebeat.status ||
    prev.naive.insideKeepOut !== next.naive.insideKeepOut ||
    prev.safebeat.insideKeepOut !== next.safebeat.insideKeepOut
  );
}

/**
 * Subscribes to an adapter, queues inbound data (bounded) and flushes it to
 * React state at most once per `flushIntervalMs`. Each item gets a receipt
 * time from the monotonic clock. A separate health timer re-evaluates
 * freshness; it commits only when health changes.
 */
export function TelemetryProvider({
  adapter,
  flushIntervalMs = UI_FLUSH_INTERVAL_MS,
  staleAfterMs = DEFAULT_STALE_AFTER_MS,
  now = defaultNow,
  children,
}: TelemetryProviderProps) {
  const [state, dispatch] = useReducer(dashboardReducer, adapter.source, initDashboardState);
  const queueRef = useRef<QueueItem[]>([]);
  const inFlight = useRef(new Set<string>());
  /** While a reset is in flight, urgent items wait so the reset's own events are not cleared with old data. */
  const holdUrgent = useRef(false);
  const flushRef = useRef<() => void>(() => undefined);

  useEffect(() => {
    const queue = queueRef.current;
    let lastFrame: TelemetryFrame | null = null;
    const flush = () => {
      if (queue.length === 0) return;
      dispatch({ type: 'BATCH', items: queue.splice(0) });
    };
    const push = (item: QueueItem, urgent: boolean) => {
      queue.push(item);
      if (queue.length > FRAME_QUEUE_CAPACITY) queue.splice(0, queue.length - FRAME_QUEUE_CAPACITY);
      // Safety-relevant changes bypass the routine flush tick (see UI_FLUSH_INTERVAL_MS).
      if (urgent && !holdUrgent.current) flush();
    };
    const unsubs = [
      adapter.onFrame((frame) => {
        const urgent = isSafetyRelevantChange(lastFrame, frame);
        lastFrame = frame;
        push({ kind: 'frame', frame, receivedAtMs: now() }, urgent);
      }),
      adapter.onEvent((event) => push({ kind: 'event', event }, true)),
      adapter.onDroppedFrame((reason, total) => push({ kind: 'dropped', reason, total, receivedAtMs: now() }, false)),
      adapter.onStatus((status) => {
        flush();
        dispatch({ type: 'STATUS', status });
      }),
    ];
    flushRef.current = flush;
    const flushTimer = setInterval(() => {
      if (!holdUrgent.current) flush();
    }, flushIntervalMs);
    const healthTimer = setInterval(() => dispatch({ type: 'HEALTH_CHECK', nowMs: now(), staleAfterMs }), HEALTH_CHECK_INTERVAL_MS);
    adapter.connect();
    dispatch({ type: 'STATUS', status: adapter.status });
    return () => {
      clearInterval(flushTimer);
      clearInterval(healthTimer);
      for (const u of unsubs) u();
      adapter.disconnect();
      queue.length = 0;
    };
  }, [adapter, flushIntervalMs, staleAfterMs, now]);

  const send = useCallback(
    async (cmd: DashboardCommand): Promise<CommandResult> => {
      const key = commandKey(cmd);
      // Synchronous guard: repeats of an in-flight command (for example a burst of
      // clicks before React disables the button) are neither executed nor logged.
      if (inFlight.current.has(key)) return DUPLICATE_IN_FLIGHT;
      inFlight.current.add(key);
      const isReset = cmd.type === 'RESET_SCENARIO';
      if (isReset) {
        // Deliver everything from before the reset, then hold urgent flushes so the
        // reset's own events are not wiped by the RESET dispatch below.
        flushRef.current();
        holdUrgent.current = true;
      }
      dispatch({ type: 'COMMAND_PENDING', key });
      let result: CommandResult;
      try {
        result = await adapter.sendCommand(cmd);
      } catch (e) {
        result = { ok: false, reason: e instanceof Error ? e.message : 'Unknown error' };
      } finally {
        inFlight.current.delete(key);
      }
      if (isReset) {
        if (result.ok) dispatch({ type: 'RESET' });
        holdUrgent.current = false;
        flushRef.current();
      }
      dispatch({ type: 'COMMAND_DONE', key, label: commandLabel(cmd), result });
      return result;
    },
    [adapter],
  );

  const commands = useMemo<CommandsApi>(() => ({ send, now, staleAfterMs }), [send, now, staleAfterMs]);

  return (
    <DashboardStateContext.Provider value={state}>
      <CommandsContext.Provider value={commands}>{children}</CommandsContext.Provider>
    </DashboardStateContext.Provider>
  );
}
