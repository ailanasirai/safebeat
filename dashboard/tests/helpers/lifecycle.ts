/**
 * Test helpers for the D02 telemetry lifecycle: reducer builders and a
 * scripted adapter whose connections, session authorizations, frames and
 * command acknowledgements the test controls (deferred promises).
 */
import type { LifecycleEvent, SessionReason } from '@/domain/ordering';
import type { CommandResult, DashboardCommand, SafetyEvent, TelemetryFrame, TelemetrySource } from '@/domain/telemetry';
import { dashboardReducer, initDashboardState, type DashboardState, type QueueItem } from '@/state/dashboardReducer';
import { AdapterBase, type ConnectionScope } from '@/transport/AdapterBase';

export const DEFAULT_SESSION = 'test-session-1';

export const lc = (event: LifecycleEvent): QueueItem => ({ kind: 'lifecycle', event });
export const fItem = (frame: TelemetryFrame, connectionId = 1, receivedAtMs = 0): QueueItem => ({ kind: 'frame', frame, connectionId, receivedAtMs });
export const eItem = (event: SafetyEvent, connectionId = 1): QueueItem => ({ kind: 'event', event, connectionId });
export const dItem = (reason: string, total: number, connectionId = 1, receivedAtMs = 0): QueueItem => ({ kind: 'dropped', reason, total, connectionId, receivedAtMs });

export const batch = (s: DashboardState, ...items: QueueItem[]): DashboardState => dashboardReducer(s, { type: 'BATCH', items });

/** Opens connection `connectionId`. */
export const open = (s: DashboardState, connectionId: number): DashboardState =>
  batch(s, lc({ type: 'connecting', connectionId }), lc({ type: 'connected', connectionId }));
export const authorize = (s: DashboardState, connectionId: number, sessionId: string, reason: SessionReason = 'initial'): DashboardState =>
  batch(s, lc({ type: 'session', connectionId, sessionId, reason }));
export const close = (s: DashboardState, connectionId: number, status: 'idle' | 'lost' | 'error' = 'lost'): DashboardState =>
  batch(s, lc({ type: 'disconnected', connectionId, status }));

/** Connected on connection 1 with `sessionId` authorized. */
export function liveState(sessionId = DEFAULT_SESSION, source: TelemetrySource = 'mock'): DashboardState {
  return authorize(open(initDashboardState(source), 1), 1, sessionId);
}

export interface Deferred<T> {
  promise: Promise<T>;
  resolve(v: T): void;
  reject(e: unknown): void;
}
export function deferred<T>(): Deferred<T> {
  let resolve: (v: T) => void = () => undefined;
  let reject: (e: unknown) => void = () => undefined;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/**
 * Adapter driven by the test. `connect()` opens a connection and authorizes
 * `sessionId`. Commands return deferred acknowledgements unless `autoAck` is set.
 */
export class ScriptedAdapter extends AdapterBase {
  readonly source: TelemetrySource;
  readonly commands: DashboardCommand[] = [];
  readonly acks: Deferred<CommandResult>[] = [];
  /** When set, commands are acknowledged immediately with this result. */
  autoAck: CommandResult | null = { ok: true };
  /** Back-compat alias used by D01 tests. */
  set resolveWith(r: CommandResult) {
    this.autoAck = r;
  }
  sessionId: string;
  /** Every connection scope this adapter started, in order (index 0 = connection 1). */
  readonly scopes: ConnectionScope[] = [];

  constructor(opts: { sessionId?: string; source?: TelemetrySource } = {}) {
    super();
    this.sessionId = opts.sessionId ?? DEFAULT_SESSION;
    this.source = opts.source ?? 'mock';
  }
  connect(): void {
    this.scopes.push(this.beginConnection());
    this.markConnected();
    this.authorizeSession(this.sessionId, 'initial');
  }
  disconnect(): void {
    this.endConnection('idle');
  }
  sendCommand(cmd: DashboardCommand): Promise<CommandResult> {
    this.commands.push(cmd);
    if (this.autoAck) return Promise.resolve(this.autoAck);
    const d = deferred<CommandResult>();
    this.acks.push(d);
    return d.promise;
  }
  push(raw: unknown): boolean {
    return this.ingestFrame(raw);
  }
  event(raw: unknown): boolean {
    return this.ingestEvent(raw);
  }
  lost(): void {
    this.endConnection('lost');
  }
  error(): void {
    this.endConnection('error');
  }
  /** New connection; re-authorizes `sessionId` (same producer session by default). */
  reconnect(sessionId = this.sessionId, reason: SessionReason = 'initial'): void {
    this.sessionId = sessionId;
    this.scopes.push(this.beginConnection());
    this.markConnected();
    this.authorizeSession(sessionId, reason);
  }
  /** New connection without any session authorization. */
  reconnectUnauthorized(): void {
    this.scopes.push(this.beginConnection());
    this.markConnected();
  }
  authorize(sessionId: string, reason: SessionReason = 'restart'): void {
    this.sessionId = sessionId;
    this.authorizeSession(sessionId, reason);
  }
  /** Starts a connection attempt that is not yet established (phase CONNECTING). */
  startConnecting(): ConnectionScope {
    const scope = this.beginConnection();
    this.scopes.push(scope);
    return scope;
  }
  /** Scope of connection id (1-based), for delayed callbacks attributed to that connection. */
  scopeOf(id: number): ConnectionScope {
    const s = this.scopes[id - 1];
    if (!s) throw new Error(`no scope for connection ${id}`);
    return s;
  }
  /** Emits an arbitrary (possibly stale or duplicate) lifecycle event. */
  rawLifecycle(e: LifecycleEvent): void {
    this.emitLifecycle(e);
  }
  /** Back-compat for D01 tests. */
  status_(s: 'lost' | 'connected' | 'error'): void {
    if (s === 'lost') this.lost();
    else if (s === 'error') this.error();
    else this.reconnect();
  }
}

export { initDashboardState };
