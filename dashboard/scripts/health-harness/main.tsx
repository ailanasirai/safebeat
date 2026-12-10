/**
 * Dev-only harness (not part of the app bundle). Renders the production
 * TelemetryProvider and Dashboard with an adapter the browser checks control,
 * so ordering, health, session authorization, reconnect freshness and command
 * concurrency can be verified in a real browser (scripts/health-check.mjs,
 * scripts/lifecycle-check.mjs). Frames come from the deterministic scenario
 * player and are simulated. A visible overlay marks every screenshot as a
 * TEST FIXTURE (A02-06).
 */
import { createRoot } from 'react-dom/client';
import type { CommandResult, DashboardCommand, TelemetryFrame } from '@/domain/telemetry';
import { ScenarioPlayer } from '@/simulation/scenarioPlayer';
import { TelemetryProvider } from '@/state/TelemetryProvider';
import { AdapterBase, type ConnectionScope } from '@/transport/AdapterBase';
import { Dashboard } from '@/ui/Dashboard';
import '../../src/index.css';

type Mode = 'stream' | 'silent' | 'invalid';

class HarnessAdapter extends AdapterBase {
  readonly source = 'mock' as const;
  private readonly player = new ScenarioPlayer({ seed: 1, tickMs: 50 });
  private timer: ReturnType<typeof setInterval> | null = null;
  mode: Mode = 'stream';
  readonly sent: TelemetryFrame[] = [];
  /** When true, command acknowledgements are held until release() / never. */
  holdAcks = false;
  readonly heldAcks: ((r: CommandResult) => void)[] = [];
  readonly commandLog: string[] = [];
  /** Every connection scope, index 0 = connection 1 (for delayed-callback probes). */
  readonly scopes: ConnectionScope[] = [];

  connect(): void {
    this.scopes.push(this.beginConnection());
    this.markConnected();
    this.authorizeSession(this.player.sessionId, 'initial');
    if (!this.timer) this.timer = setInterval(() => this.tick(), 50);
  }
  disconnect(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.endConnection('idle');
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
    this.commandLog.push(cmd.type);
    const run = (): CommandResult => {
      const { result, events } = this.player.apply(cmd);
      if (result.ok && cmd.type === 'RESET_SCENARIO') this.authorizeSession(this.player.sessionId, 'reset');
      for (const e of events) this.ingestEvent(e);
      return result;
    };
    if (!this.holdAcks) return Promise.resolve(run());
    return new Promise((resolve) => this.heldAcks.push((r) => resolve(r)));
  }
  /** Replay an earlier frame (stale delivery). */
  replay(index: number): boolean {
    const f = this.sent[index];
    return f ? this.ingestFrame(f) : false;
  }
  /** Inject a frame from an unauthorized session (copy of the latest frame). */
  unauthorized(sessionId: string, state: 'NORMAL' | 'SAFE_STOP' = 'NORMAL'): boolean {
    const last = this.sent[this.sent.length - 1];
    if (!last) return false;
    return this.ingestFrame({ ...last, sessionId, seq: 1, tMs: 1, supervisor: { ...last.supervisor, state } });
  }
  /** Inject one frame with the given supervisor state in the current session (next seq). */
  forceState(state: 'NORMAL' | 'SAFE_STOP' | 'RECOVER'): boolean {
    const last = this.sent[this.sent.length - 1];
    if (!last) return false;
    const f = { ...last, seq: last.seq + 1000 + this.sent.length, tMs: last.tMs + 1, supervisor: { ...last.supervisor, state } };
    this.sent.push(f);
    return this.ingestFrame(f);
  }
  linkLost(): void {
    this.endConnection('lost');
  }
  linkBack(): void {
    this.scopes.push(this.beginConnection());
    this.markConnected();
    this.authorizeSession(this.player.sessionId, 'initial');
  }
  /** Authorize `n` successive throwaway sessions, ending on the last one (eviction probe). */
  churnSessions(n: number): void {
    for (let i = 0; i < n; i++) this.authorizeSession(`churn-${i}`, 'restart');
  }
  /** Re-authorize the scenario player's session (explicit restart). */
  restoreSession(): void {
    this.authorizeSession(this.player.sessionId, 'restart');
  }
  /** Apply a fault inside the producer directly (as if raised on the QNX side), bypassing commands. */
  injectDirect(fault: 'AI_TERMINATION' | 'AI_DELAY' | 'CPU_OVERLOAD'): void {
    const { events } = this.player.apply({ type: 'INJECT_FAULT', fault });
    for (const e of events) this.ingestEvent(e);
  }
  /** D03: replay delayed callbacks of an earlier (closed) connection: connected, session and a frame. */
  replayClosedConnection(index: number): void {
    const scope = this.scopes[index];
    const last = this.sent[this.sent.length - 1];
    if (!scope || !last) return;
    scope.markConnected();
    scope.authorize(this.player.sessionId, 'initial');
    scope.ingestFrame({ ...last, seq: last.seq + 5000, tMs: last.tMs + 1, supervisor: { ...last.supervisor, state: 'NORMAL' } });
  }
  /** D03: an obsolete session callback attributed to an earlier connection. */
  obsoleteSession(index: number): void {
    this.scopes[index]?.authorize('obsolete-session', 'restart');
  }
  /** Release every held acknowledgement with the given result. */
  releaseAcks(ok: boolean): number {
    const n = this.heldAcks.length;
    for (const r of this.heldAcks.splice(0)) r(ok ? { ok: true } : { ok: false, reason: 'released by test' });
    return n;
  }
}

const adapter = new HarnessAdapter();
(window as unknown as { __harness: HarnessAdapter }).__harness = adapter;

const root = document.getElementById('root');
if (root) {
  createRoot(root).render(
    <>
      <div
        data-testid="fixture-overlay"
        style={{ position: 'fixed', right: 8, bottom: 8, zIndex: 50, padding: '6px 10px', border: '2px solid #f59e0b', background: '#1c1405', color: '#fbbf24', font: '600 12px/1.3 monospace', pointerEvents: 'none' }}
      >
        TEST FIXTURE · simulated frames from a scripted adapter · not QNX data
      </div>
      <TelemetryProvider adapter={adapter} staleAfterMs={500}>
        <Dashboard />
      </TelemetryProvider>
    </>,
  );
}
