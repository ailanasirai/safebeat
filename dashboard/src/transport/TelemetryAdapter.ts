/**
 * Transport boundary. PROVISIONAL: the real dashboard transport (a bridge
 * such as WebSocket in front of the QNX metrics logger) and its handshake are
 * not agreed yet. Browsers cannot open raw TCP sockets, so the simulator's
 * NDJSON-over-TCP protocol cannot be consumed directly.
 *
 * Lifecycle contract (D02, DR14):
 * - Each connection attempt gets a `connectionId` that strictly increases.
 * - Lifecycle events are emitted in order: `connecting`, `connected`, one or
 *   more `session` events, then `disconnected`.
 * - Only a `session` event authorizes a producer session. Frames never do.
 *   A real adapter must emit `session` only after its handshake with the
 *   producer has verified the session (handshake semantics to be agreed).
 * - Every frame, safety event and drop notice carries the `connectionId` it
 *   arrived on, so the dashboard can reject anything from an older connection.
 */
import type {
  CommandResult,
  ConnectionStatus,
  DashboardCommand,
  SafetyEvent,
  TelemetryFrame,
  TelemetrySource,
} from '@/domain/telemetry';
import type { LifecycleEvent } from '@/domain/ordering';

export type Unsubscribe = () => void;

export interface DeliveryMeta {
  connectionId: number;
}

export interface TelemetryAdapter {
  readonly source: TelemetrySource;
  readonly status: ConnectionStatus;
  connect(): void;
  disconnect(): void;
  onFrame(cb: (frame: TelemetryFrame, meta: DeliveryMeta) => void): Unsubscribe;
  onEvent(cb: (event: SafetyEvent, meta: DeliveryMeta) => void): Unsubscribe;
  /** Convenience status stream. The provider uses `onLifecycle`. */
  onStatus(cb: (status: ConnectionStatus) => void): Unsubscribe;
  onLifecycle(cb: (event: LifecycleEvent) => void): Unsubscribe;
  /** Called when an inbound frame fails validation. `total` is the running count. */
  onDroppedFrame(cb: (reason: string, total: number, meta: DeliveryMeta) => void): Unsubscribe;
  /**
   * Sends a command. The promise is the acknowledgement. It may never settle;
   * the provider applies its own acknowledgement timeout.
   */
  sendCommand(cmd: DashboardCommand): Promise<CommandResult>;
}
