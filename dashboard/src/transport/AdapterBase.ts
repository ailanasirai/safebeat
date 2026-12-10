import { parseEvent, parseFrame } from '@/domain/guards';
import type { LifecycleEvent, SessionReason } from '@/domain/ordering';
import type {
  CommandResult,
  ConnectionStatus,
  DashboardCommand,
  SafetyEvent,
  TelemetryFrame,
  TelemetrySource,
} from '@/domain/telemetry';
import type { DeliveryMeta, TelemetryAdapter, Unsubscribe } from './TelemetryAdapter';

/** Lifecycle and delivery bound to one connection id (DR14.17). */
export interface ConnectionScope {
  readonly connectionId: number;
  markConnected(): void;
  authorize(sessionId: string, reason: SessionReason): void;
  ingestFrame(raw: unknown): boolean;
  ingestEvent(raw: unknown): boolean;
  end(status: 'idle' | 'lost' | 'error'): void;
}

function subscribe<T>(set: Set<T>, cb: T): Unsubscribe {
  set.add(cb);
  return () => {
    set.delete(cb);
  };
}

/**
 * Shared listener handling, lifecycle bookkeeping and validation.
 * Every inbound frame goes through `ingestFrame` and is tagged with the
 * current connection id. Subclasses drive the lifecycle with
 * beginConnection / markConnected / authorizeSession / endConnection.
 */
export abstract class AdapterBase implements TelemetryAdapter {
  abstract readonly source: TelemetrySource;
  private currentStatus: ConnectionStatus = 'idle';
  private droppedTotal = 0;
  private connId = 0;
  private scope: ConnectionScope | null = null;
  private readonly frameListeners = new Set<(f: TelemetryFrame, m: DeliveryMeta) => void>();
  private readonly eventListeners = new Set<(e: SafetyEvent, m: DeliveryMeta) => void>();
  private readonly statusListeners = new Set<(s: ConnectionStatus) => void>();
  private readonly lifecycleListeners = new Set<(e: LifecycleEvent) => void>();
  private readonly dropListeners = new Set<(reason: string, total: number, m: DeliveryMeta) => void>();

  get status(): ConnectionStatus {
    return this.currentStatus;
  }

  get droppedFrames(): number {
    return this.droppedTotal;
  }

  /** Id of the current (or most recent) connection; 0 before the first one. */
  get connectionId(): number {
    return this.connId;
  }

  abstract connect(): void;
  abstract disconnect(): void;
  abstract sendCommand(cmd: DashboardCommand): Promise<CommandResult>;

  onFrame(cb: (f: TelemetryFrame, m: DeliveryMeta) => void): Unsubscribe {
    return subscribe(this.frameListeners, cb);
  }
  onEvent(cb: (e: SafetyEvent, m: DeliveryMeta) => void): Unsubscribe {
    return subscribe(this.eventListeners, cb);
  }
  onStatus(cb: (s: ConnectionStatus) => void): Unsubscribe {
    return subscribe(this.statusListeners, cb);
  }
  onLifecycle(cb: (e: LifecycleEvent) => void): Unsubscribe {
    return subscribe(this.lifecycleListeners, cb);
  }
  onDroppedFrame(cb: (reason: string, total: number, m: DeliveryMeta) => void): Unsubscribe {
    return subscribe(this.dropListeners, cb);
  }

  protected setStatus(next: ConnectionStatus): void {
    if (next === this.currentStatus) return;
    this.currentStatus = next;
    for (const cb of this.statusListeners) cb(next);
  }

  protected emitLifecycle(e: LifecycleEvent): void {
    for (const cb of this.lifecycleListeners) cb(e);
  }

  /**
   * Starts a new connection attempt with a new, higher connection id and
   * returns a scope bound to that id (DR14.17). Asynchronous adapters must
   * keep the scope and use it for every later callback of that connection,
   * so a late callback is attributed to its own (possibly closed) connection
   * and the dashboard can reject it.
   */
  protected beginConnection(): ConnectionScope {
    this.connId += 1;
    const id = this.connId;
    this.setStatus('connecting');
    this.emitLifecycle({ type: 'connecting', connectionId: id });
    const current = () => id === this.connId;
    const scope: ConnectionScope = {
      connectionId: id,
      markConnected: () => {
        if (current()) this.setStatus('connected');
        this.emitLifecycle({ type: 'connected', connectionId: id });
      },
      authorize: (sessionId, reason) => this.emitLifecycle({ type: 'session', connectionId: id, sessionId, reason }),
      ingestFrame: (raw) => this.ingestFrameOn(id, raw),
      ingestEvent: (raw) => this.ingestEventOn(id, raw),
      end: (status) => {
        if (current()) this.setStatus(status);
        this.emitLifecycle({ type: 'disconnected', connectionId: id, status });
      },
    };
    this.scope = scope;
    return scope;
  }

  /** Convenience for synchronous adapters: acts on the current connection. */
  protected markConnected(): void {
    this.scope?.markConnected();
  }

  /**
   * Authorizes a producer session on the current connection. Call only after
   * the adapter has verified the session (handshake to be agreed for QNX).
   */
  protected authorizeSession(sessionId: string, reason: SessionReason): void {
    this.scope?.authorize(sessionId, reason);
  }

  protected endConnection(status: 'idle' | 'lost' | 'error'): void {
    if (this.scope) this.scope.end(status);
    else this.setStatus(status);
  }

  /** Validate untrusted input; emit valid frames, count and report invalid ones. */
  protected ingestFrame(raw: unknown): boolean {
    return this.ingestFrameOn(this.connId, raw);
  }

  protected ingestEvent(raw: unknown): boolean {
    return this.ingestEventOn(this.connId, raw);
  }

  /** Validates and delivers a frame attributed to connectionId. */
  private ingestFrameOn(connectionId: number, raw: unknown): boolean {
    const parsed = parseFrame(raw);
    const meta: DeliveryMeta = { connectionId };
    if (!parsed.ok) {
      this.droppedTotal += 1;
      for (const cb of this.dropListeners) cb(parsed.error, this.droppedTotal, meta);
      return false;
    }
    for (const cb of this.frameListeners) cb(parsed.value, meta);
    return true;
  }

  private ingestEventOn(connectionId: number, raw: unknown): boolean {
    const parsed = parseEvent(raw);
    if (!parsed.ok) return false;
    const meta: DeliveryMeta = { connectionId };
    for (const cb of this.eventListeners) cb(parsed.value, meta);
    return true;
  }
}
