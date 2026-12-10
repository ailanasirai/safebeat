import type { CommandResult, DashboardCommand } from '@/domain/telemetry';
import { ScenarioPlayer } from '@/simulation/scenarioPlayer';
import { AdapterBase } from './AdapterBase';

export interface MockAdapterOptions {
  seed: number;
  tickMs: number;
  /**
   * Monotonic clock in ms. Defaults to performance.now, which is not affected
   * by wall-clock changes. Tests fake it through Vitest fake timers.
   */
  now?: () => number;
}

/** Upper bound on catch-up steps per timer callback (bounded work after a stall). */
export const MAX_CATCH_UP_STEPS = 10;

/**
 * Drives the deterministic scenario player on a single interval timer.
 * Output is passed through the same validation as real input.
 *
 * Timing rules:
 * - The player steps only when a tick is due by the monotonic clock, so an
 *   early timer never runs ahead.
 * - After a short delay (busy main thread), the missed ticks are replayed on
 *   the next callback, at most MAX_CATCH_UP_STEPS (10 ticks, 0.5 s at 20 Hz).
 *   Scenario time then follows elapsed time again.
 * - After a longer stall (hidden tab, suspended machine), only
 *   MAX_CATCH_UP_STEPS are replayed and the rest of the backlog is dropped.
 *   Scenario time then stays behind elapsed time by the dropped amount. A
 *   warning event reports this discontinuity.
 * The frame sequence is identical in every case; only delivery batching and
 * the scenario-time offset change.
 */
export class MockTelemetryAdapter extends AdapterBase {
  readonly source = 'mock' as const;
  private readonly player: ScenarioPlayer;
  private readonly tickMs: number;
  private readonly now: () => number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private startedAt = 0;
  private stepsDone = 0;
  private stallEvents = 0;

  constructor(opts: MockAdapterOptions) {
    super();
    this.tickMs = opts.tickMs;
    this.now = opts.now ?? (() => performance.now());
    this.player = new ScenarioPlayer({ seed: opts.seed, tickMs: opts.tickMs });
  }

  get running(): boolean {
    return this.timer !== null;
  }

  connect(): void {
    if (this.timer !== null) return;
    this.beginConnection();
    this.startedAt = this.now();
    this.stepsDone = 0;
    this.timer = setInterval(() => this.onTimer(), this.tickMs);
    this.markConnected();
    // The mock is its own producer, so it can vouch for its session directly.
    this.authorizeSession(this.player.sessionId, 'initial');
  }

  disconnect(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.endConnection('idle');
  }

  /** Advance exactly one tick. Public for deterministic tests. */
  tick(): void {
    const { frame, events } = this.player.step();
    this.ingestFrame(frame);
    for (const e of events) this.ingestEvent(e);
  }

  private onTimer(): void {
    const due = Math.floor((this.now() - this.startedAt) / this.tickMs) - this.stepsDone;
    if (due < 0) {
      // Clock moved backwards (only possible with an injected non-monotonic clock): resynchronise.
      this.stepsDone += due;
      return;
    }
    const steps = Math.min(MAX_CATCH_UP_STEPS, due);
    for (let i = 0; i < steps; i++) this.tick();
    this.stepsDone += steps;
    if (due > MAX_CATCH_UP_STEPS) {
      const droppedMs = (due - steps) * this.tickMs;
      this.stepsDone += due - steps;
      this.stallEvents += 1;
      this.ingestEvent({
        id: `mock-stall-${this.stallEvents}`,
        tMs: this.player.timeMs,
        severity: 'warning',
        source: 'adapter',
        message: `Mock timer stalled for ${((due * this.tickMs) / 1000).toFixed(1)} s; ${(droppedMs / 1000).toFixed(1)} s of scenario time skipped (scenario time is now behind elapsed time)`,
      });
    }
  }

  sendCommand(cmd: DashboardCommand): Promise<CommandResult> {
    if (this.status !== 'connected') {
      return Promise.resolve({ ok: false, reason: 'Not connected' });
    }
    const { result, events } = this.player.apply(cmd);
    // A reset is a lifecycle transition: authorize the new session before its events and frames.
    if (result.ok && cmd.type === 'RESET_SCENARIO') this.authorizeSession(this.player.sessionId, 'reset');
    for (const e of events) this.ingestEvent(e);
    return Promise.resolve(result);
  }
}
