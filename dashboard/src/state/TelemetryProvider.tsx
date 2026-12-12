import { useCallback, useEffect, useMemo, useReducer, useRef, type ReactNode } from 'react';
import {
  COMMAND_ACK_TIMEOUT_MS,
  DEFAULT_STALE_AFTER_MS,
  FAULT_LABEL,
  FRAME_QUEUE_CAPACITY,
  HEALTH_CHECK_INTERVAL_MS,
  UI_FLUSH_INTERVAL_MS,
} from '@/domain/constants';
import { applyLifecycle, isOpen, type LifecycleEvent } from '@/domain/ordering';
import type { DashboardCommand, TelemetryFrame } from '@/domain/telemetry';
import type { TelemetryAdapter } from '@/transport/TelemetryAdapter';
import { commandAvailability } from './commandPolicy';
import {
  commandKey,
  dashboardReducer,
  deriveHealth,
  initDashboardState,
  isCurrent,
  type CommandOutcomeKind,
  type DashboardAction,
  type DashboardState,
  type QueueItem,
} from './dashboardReducer';
import { CommandsContext, DashboardStateContext, type CommandOutcome, type CommandsApi } from './contexts';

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
  /** Routine telemetry flush interval (UI budget). Default UI_FLUSH_INTERVAL_MS. */
  flushIntervalMs?: number;
  /** Freshness limit for accepted frames. Default DEFAULT_STALE_AFTER_MS. */
  staleAfterMs?: number;
  /** Command acknowledgement timeout. Default COMMAND_ACK_TIMEOUT_MS. */
  commandTimeoutMs?: number;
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

interface PendingCommand {
  requestId: string;
  key: string;
  type: DashboardCommand['type'];
  label: string;
  connectionId: number;
  sessionId: string | null;
  timer: ReturnType<typeof setTimeout>;
  settle: (o: CommandOutcome) => void;
}

/** One adapter subscription. Everything from an earlier binding is ignored (I7). */
interface Binding {
  id: number;
  adapter: TelemetryAdapter;
  dead: boolean;
  queue: QueueItem[];
  /** At most one entry per command key (bounded, I8). */
  pending: Map<string, PendingCommand>;
  /** Outcomes of recently finished requests, for late acknowledgements. Bounded. */
  recorded: Map<string, CommandOutcomeKind>;
  lastFrame: TelemetryFrame | null;
}

const RECORDED_CAPACITY = 16;
let bindingCounter = 0;

/**
 * Subscribes to an adapter and publishes its data into React state.
 *
 * Telemetry path (never blocked by commands, I4): frames, events, drop
 * notices and lifecycle events enter one ordered, bounded queue tagged with
 * their connection id and a monotonic receipt time. Lifecycle events, events
 * and safety-relevant frames flush immediately; routine frames flush on the
 * UI_FLUSH_INTERVAL_MS tick. A health timer re-evaluates freshness.
 *
 * Command path: `send` checks the availability policy synchronously against
 * an up-to-date mirror of the reducer state, registers the command with a
 * request id and a timeout, and settles it with the first of: acknowledgement,
 * timeout, its connection closing, or its session being replaced.
 */
export function TelemetryProvider({
  adapter,
  flushIntervalMs = UI_FLUSH_INTERVAL_MS,
  staleAfterMs = DEFAULT_STALE_AFTER_MS,
  commandTimeoutMs = COMMAND_ACK_TIMEOUT_MS,
  now = defaultNow,
  children,
}: TelemetryProviderProps) {
  const [state, reactDispatch] = useReducer(dashboardReducer, adapter.source, initDashboardState);
  /** Synchronous mirror of the reducer state, used by the command guard. */
  const mirror = useRef<DashboardState>(state);
  const bindingRef = useRef<Binding | null>(null);
  const lastStamp = useRef(-Infinity);
  const requestSeq = useRef(0);

  const apply = useCallback((action: DashboardAction) => {
    mirror.current = dashboardReducer(mirror.current, action);
    reactDispatch(action);
  }, []);

  /** Monotonic receipt clock. */
  const stamp = useCallback(() => {
    lastStamp.current = Math.max(lastStamp.current, now());
    return lastStamp.current;
  }, [now]);

  const finalize = useCallback(
    (b: Binding, key: string, requestId: string, outcome: CommandOutcomeKind, reason?: string): boolean => {
      const entry = b.pending.get(key);
      if (!entry || entry.requestId !== requestId) return false;
      clearTimeout(entry.timer);
      b.pending.delete(key);
      b.recorded.set(requestId, outcome);
      if (b.recorded.size > RECORDED_CAPACITY) {
        const oldest = b.recorded.keys().next().value;
        if (oldest !== undefined) b.recorded.delete(oldest);
      }
      if (!b.dead) apply({ type: 'COMMAND_DONE', requestId, key, label: entry.label, outcome, reason, timeoutMs: commandTimeoutMs });
      entry.settle(outcome === 'accepted' ? { outcome, requestId } : { outcome, reason: reason ?? outcome, requestId });
      return true;
    },
    [apply, commandTimeoutMs],
  );

  useEffect(() => {
    bindingCounter += 1;
    const b: Binding = { id: bindingCounter, adapter, dead: false, queue: [], pending: new Map(), recorded: new Map(), lastFrame: null };
    bindingRef.current = b;
    apply({ type: 'BIND', source: adapter.source });

    const flush = () => {
      if (b.dead || b.queue.length === 0) return;
      apply({ type: 'BATCH', items: b.queue.splice(0) });
    };
    const push = (item: QueueItem, urgent: boolean) => {
      if (b.dead) return;
      b.queue.push(item);
      if (b.queue.length > FRAME_QUEUE_CAPACITY) b.queue.splice(0, b.queue.length - FRAME_QUEUE_CAPACITY);
      if (urgent) flush();
    };

    const onLifecycle = (e: LifecycleEvent) => {
      if (b.dead) return;
      // Deliver everything queued before this event so the mirror is exactly the
      // state the reducer will apply the event to (one shared decision, DR14.15).
      flush();
      const decision = applyLifecycle(mirror.current.lifecycle, e);
      push({ kind: 'lifecycle', event: e }, true);
      // Ignored events are inert: no command settlement, no frame-tracking reset (I12).
      if (!decision.accepted) return;
      b.lastFrame = null;
      for (const entry of [...b.pending.values()]) {
        const ended =
          decision.kind === 'closed'
            ? entry.connectionId === e.connectionId && 'connection closed before acknowledgement'
            : decision.kind === 'connecting'
              ? entry.connectionId < e.connectionId && 'connection replaced before acknowledgement'
              : decision.kind === 'authorized'
                ? !decision.continued && entry.sessionId !== decision.sessionId && entry.type !== 'RESET_SCENARIO' && 'telemetry session changed before acknowledgement'
                : false;
        if (ended) finalize(b, entry.key, entry.requestId, 'unknown', ended);
      }
    };
    const unsubs = [
      adapter.onLifecycle(onLifecycle),
      adapter.onFrame((frame, meta) => {
        if (b.dead) return;
        // Urgent when the frame differs from the last frame of the current connection or from the state on
        // screen. Frames from other connections never update the baseline, so a rejected obsolete frame
        // cannot make a real safety change look routine (I4).
        const current = meta.connectionId === mirror.current.lifecycle.connectionId;
        const urgent = isSafetyRelevantChange(b.lastFrame, frame) || isSafetyRelevantChange(mirror.current.latest, frame);
        if (current) b.lastFrame = frame;
        push({ kind: 'frame', frame, connectionId: meta.connectionId, receivedAtMs: stamp() }, urgent);
      }),
      adapter.onEvent((event, meta) => push({ kind: 'event', event, connectionId: meta.connectionId }, true)),
      adapter.onDroppedFrame((reason, total, meta) => push({ kind: 'dropped', reason, total, connectionId: meta.connectionId, receivedAtMs: stamp() }, false)),
    ];
    const flushTimer = setInterval(flush, flushIntervalMs);
    const healthTimer = setInterval(() => {
      if (!b.dead) apply({ type: 'HEALTH_CHECK', nowMs: stamp(), staleAfterMs });
    }, HEALTH_CHECK_INTERVAL_MS);
    adapter.connect();
    return () => {
      clearInterval(flushTimer);
      clearInterval(healthTimer);
      for (const u of unsubs) u();
      adapter.disconnect();
      // Abandon this binding: pending commands settle as unknown, late callbacks are ignored.
      b.dead = true;
      for (const entry of [...b.pending.values()]) finalize(b, entry.key, entry.requestId, 'unknown', 'dashboard disconnected from the adapter');
      b.queue.length = 0;
      if (bindingRef.current === b) bindingRef.current = null;
    };
  }, [adapter, flushIntervalMs, staleAfterMs, apply, finalize, stamp]);

  const send = useCallback(
    (cmd: DashboardCommand): Promise<CommandOutcome> => {
      const b = bindingRef.current;
      if (!b || b.dead || b.adapter !== adapter) return Promise.resolve({ outcome: 'blocked', reason: 'no active adapter', requestId: null });
      const key = commandKey(cmd);
      // Synchronous guard against the latest state (not the last render), so rapid
      // clicks before React re-renders cannot bypass it.
      const s = mirror.current;
      const health = deriveHealth(s, stamp(), staleAfterMs);
      const verdict = commandAvailability(cmd, {
        health,
        status: s.status,
        open: isOpen(s.lifecycle),
        sessionAuthorized: s.lifecycle.sessionId !== null,
        currentState: health === 'live' && isCurrent(s) && s.latest ? s.latest.supervisor.state : null,
        pendingKeys: [...b.pending.keys()],
      });
      if (!verdict.allowed) return Promise.resolve({ outcome: 'blocked', reason: verdict.reason, requestId: null });

      requestSeq.current += 1;
      const requestId = `cmd-${b.id}-${requestSeq.current}`;
      const label = commandLabel(cmd);
      let settle: (o: CommandOutcome) => void = () => undefined;
      const result = new Promise<CommandOutcome>((resolve) => {
        settle = resolve;
      });
      const entry: PendingCommand = {
        requestId,
        key,
        type: cmd.type,
        label,
        connectionId: s.lifecycle.connectionId,
        sessionId: s.lifecycle.sessionId,
        timer: setTimeout(() => finalize(b, key, requestId, 'timed-out'), commandTimeoutMs),
        settle,
      };
      b.pending.set(key, entry);
      apply({ type: 'COMMAND_PENDING', requestId, key });

      let ack: Promise<{ ok: boolean; reason?: string }>;
      try {
        ack = adapter.sendCommand(cmd);
      } catch (e) {
        ack = Promise.resolve({ ok: false, reason: e instanceof Error ? e.message : 'Unknown error' });
      }
      ack.then(
        (r) => r,
        (e: unknown) => ({ ok: false, reason: e instanceof Error ? e.message : 'Unknown error' }),
      ).then((r) => {
        const outcome: CommandOutcomeKind = r.ok ? 'accepted' : 'rejected';
        if (finalize(b, key, requestId, outcome, r.ok ? undefined : r.reason)) return;
        // Late or obsolete acknowledgement: never changes the recorded outcome (I7).
        const recorded = b.recorded.get(requestId);
        if (!b.dead && recorded) apply({ type: 'COMMAND_LATE', requestId, key, label, recorded });
      });
      return result;
    },
    [adapter, apply, finalize, stamp, staleAfterMs, commandTimeoutMs],
  );

  const commands = useMemo<CommandsApi>(() => ({ send, now, staleAfterMs }), [send, now, staleAfterMs]);

  return (
    <DashboardStateContext.Provider value={state}>
      <CommandsContext.Provider value={commands}>{children}</CommandsContext.Provider>
    </DashboardStateContext.Provider>
  );
}
