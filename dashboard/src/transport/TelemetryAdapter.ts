/**
 * Transport boundary. PROVISIONAL: the real dashboard transport (a bridge
 * such as WebSocket in front of the QNX metrics logger) is not agreed yet.
 * Browsers cannot open raw TCP sockets, so the simulator's NDJSON-over-TCP
 * protocol cannot be consumed directly.
 */
import type {
  CommandResult,
  ConnectionStatus,
  DashboardCommand,
  SafetyEvent,
  TelemetryFrame,
  TelemetrySource,
} from '@/domain/telemetry';

export type Unsubscribe = () => void;

export interface TelemetryAdapter {
  readonly source: TelemetrySource;
  readonly status: ConnectionStatus;
  connect(): void;
  disconnect(): void;
  onFrame(cb: (frame: TelemetryFrame) => void): Unsubscribe;
  onEvent(cb: (event: SafetyEvent) => void): Unsubscribe;
  onStatus(cb: (status: ConnectionStatus) => void): Unsubscribe;
  /** Called when an inbound frame fails validation. `total` is the running count. */
  onDroppedFrame(cb: (reason: string, total: number) => void): Unsubscribe;
  sendCommand(cmd: DashboardCommand): Promise<CommandResult>;
}
