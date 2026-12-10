/**
 * Dev-only harness (not part of the app bundle). Renders the production
 * TelemetryProvider and Dashboard with an adapter the browser check controls,
 * so SB-001 (ordering) and SB-002 (health) can be verified in a real browser:
 * scripts/health-check.mjs. Frames come from the deterministic scenario player.
 */
import { createRoot } from 'react-dom/client';
import type { CommandResult, DashboardCommand, TelemetryFrame } from '@/domain/telemetry';
import { ScenarioPlayer } from '@/simulation/scenarioPlayer';
import { TelemetryProvider } from '@/state/TelemetryProvider';
import { AdapterBase } from '@/transport/AdapterBase';
import { Dashboard } from '@/ui/Dashboard';
import '../../src/index.css';

type Mode = 'stream' | 'silent' | 'invalid';

class HarnessAdapter extends AdapterBase {
  readonly source = 'qnx' as const;
  private readonly player = new ScenarioPlayer({ seed: 1, tickMs: 50 });
  private timer: ReturnType<typeof setInterval> | null = null;
  mode: Mode = 'stream';
  readonly sent: TelemetryFrame[] = [];

  connect(): void {
    this.setStatus('connected');
    if (!this.timer) this.timer = setInterval(() => this.tick(), 50);
  }
  disconnect(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.setStatus('idle');
  }
  private tick(): void {
    if (this.mode === 'silent') return;
    if (this.mode === 'invalid') {
      this.ingestFrame({ schemaVersion: 0, malformed: true });
      return;
    }
    const { frame, events } = this.player.step();
    this.sent.push(frame);
    if (this.sent.length > 2000) this.sent.shift();
    this.ingestFrame(frame);
    for (const e of events) this.ingestEvent(e);
  }
  sendCommand(cmd: DashboardCommand): Promise<CommandResult> {
    const { result, events } = this.player.apply(cmd);
    for (const e of events) this.ingestEvent(e);
    return Promise.resolve(result);
  }
  /** Replay an earlier frame (stale delivery). */
  replay(index: number): boolean {
    const f = this.sent[index];
    return f ? this.ingestFrame(f) : false;
  }
  linkLost(): void {
    this.setStatus('lost');
  }
  linkBack(): void {
    this.setStatus('connected');
  }
}

const adapter = new HarnessAdapter();
(window as unknown as { __harness: HarnessAdapter }).__harness = adapter;

const root = document.getElementById('root');
if (root) {
  createRoot(root).render(
    <TelemetryProvider adapter={adapter} staleAfterMs={500}>
      <Dashboard />
    </TelemetryProvider>,
  );
}
