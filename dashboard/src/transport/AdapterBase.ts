import { parseEvent, parseFrame } from '@/domain/guards';
import type {
  CommandResult,
  ConnectionStatus,
  DashboardCommand,
  SafetyEvent,
  TelemetryFrame,
  TelemetrySource,
} from '@/domain/telemetry';
import type { TelemetryAdapter, Unsubscribe } from './TelemetryAdapter';

function subscribe<T>(set: Set<T>, cb: T): Unsubscribe {
  set.add(cb);
  return () => {
    set.delete(cb);
  };
}

/** Shared listener handling and validation. Every inbound frame goes through `ingestFrame`. */
export abstract class AdapterBase implements TelemetryAdapter {
  abstract readonly source: TelemetrySource;
  private currentStatus: ConnectionStatus = 'idle';
  private droppedTotal = 0;
  private readonly frameListeners = new Set<(f: TelemetryFrame) => void>();
  private readonly eventListeners = new Set<(e: SafetyEvent) => void>();
  private readonly statusListeners = new Set<(s: ConnectionStatus) => void>();
  private readonly dropListeners = new Set<(reason: string, total: number) => void>();

  get status(): ConnectionStatus {
    return this.currentStatus;
  }

  get droppedFrames(): number {
    return this.droppedTotal;
  }

  abstract connect(): void;
  abstract disconnect(): void;
  abstract sendCommand(cmd: DashboardCommand): Promise<CommandResult>;

  onFrame(cb: (f: TelemetryFrame) => void): Unsubscribe {
    return subscribe(this.frameListeners, cb);
  }
  onEvent(cb: (e: SafetyEvent) => void): Unsubscribe {
    return subscribe(this.eventListeners, cb);
  }
  onStatus(cb: (s: ConnectionStatus) => void): Unsubscribe {
    return subscribe(this.statusListeners, cb);
  }
  onDroppedFrame(cb: (reason: string, total: number) => void): Unsubscribe {
    return subscribe(this.dropListeners, cb);
  }

  protected setStatus(next: ConnectionStatus): void {
    if (next === this.currentStatus) return;
    this.currentStatus = next;
    for (const cb of this.statusListeners) cb(next);
  }

  /** Validate untrusted input; emit valid frames, count and report invalid ones. */
  protected ingestFrame(raw: unknown): boolean {
    const parsed = parseFrame(raw);
    if (!parsed.ok) {
      this.droppedTotal += 1;
      for (const cb of this.dropListeners) cb(parsed.error, this.droppedTotal);
      return false;
    }
    for (const cb of this.frameListeners) cb(parsed.value);
    return true;
  }

  protected ingestEvent(raw: unknown): boolean {
    const parsed = parseEvent(raw);
    if (!parsed.ok) return false;
    for (const cb of this.eventListeners) cb(parsed.value);
    return true;
  }
}
