import type { CommandResult, DashboardCommand } from '@/domain/telemetry';
import { AdapterBase } from './AdapterBase';

/**
 * Placeholder for the real QNX integration. NOT IMPLEMENTED.
 *
 * Expected shape once the team agrees on a transport: connect to a bridge
 * (for example a WebSocket at `bridgeUrl`) that relays metrics from the QNX
 * metrics logger, map each message to `TelemetryFrame`, and pass it to
 * `ingestFrame` so it is validated. Commands are forwarded to the bridge.
 */
export class QnxTelemetryAdapter extends AdapterBase {
  readonly source = 'qnx' as const;
  readonly bridgeUrl: string;

  constructor(opts: { bridgeUrl: string }) {
    super();
    this.bridgeUrl = opts.bridgeUrl;
  }

  connect(): void {
    this.setStatus('error');
  }

  disconnect(): void {
    this.setStatus('idle');
  }

  sendCommand(cmd: DashboardCommand): Promise<CommandResult> {
    return Promise.resolve({ ok: false, reason: `QNX adapter not implemented (${cmd.type})` });
  }
}
