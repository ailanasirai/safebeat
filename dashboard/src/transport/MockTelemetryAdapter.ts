import type { CommandResult, DashboardCommand } from '@/domain/telemetry';
import { ScenarioPlayer } from '@/simulation/scenarioPlayer';
import { AdapterBase } from './AdapterBase';

export interface MockAdapterOptions {
  seed: number;
  tickMs: number;
  /** Clock in ms. Defaults to Date.now (controlled by fake timers in tests). */
  now?: () => number;
}

/** Upper bound on catch-up steps per timer callback (bounded work after a stall). */
export const MAX_CATCH_UP_STEPS = 10;

/**
 * Drives the deterministic scenario player on a single interval timer.
 * Output is passed through the same validation as real input.
 *
 * If the browser delays the timer (busy main thread, background tab), the
 * adapter runs the missed steps on the next callback (at most
 * MAX_CATCH_UP_STEPS) so scenario time follows wall-clock time. The frame
 * sequence is the same either way; only the delivery batching changes.
 */
export class MockTelemetryAdapter extends AdapterBase {
  readonly source = 'mock' as const;
  private readonly player: ScenarioPlayer;
  private readonly tickMs: number;
  private readonly now: () => number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private startedAt = 0;
  private stepsDone = 0;

  constructor(opts: MockAdapterOptions) {
    super();
    this.tickMs = opts.tickMs;
    this.now = opts.now ?? (() => Date.now());
    this.player = new ScenarioPlayer({ seed: opts.seed, tickMs: opts.tickMs });
  }

  get running(): boolean {
    return this.timer !== null;
  }

  connect(): void {
    if (this.timer !== null) return;
    this.setStatus('connecting');
    this.startedAt = this.now();
    this.stepsDone = 0;
    this.timer = setInterval(() => this.onTimer(), this.tickMs);
    this.setStatus('connected');
  }

  disconnect(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.setStatus('idle');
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
      // Wall clock moved backwards: resynchronise instead of pausing.
      this.stepsDone += due;
      return;
    }
    // Step only when a tick is due, so an early timer never runs ahead of the clock.
    const steps = Math.min(MAX_CATCH_UP_STEPS, Math.max(0, due));
    for (let i = 0; i < steps; i++) this.tick();
    this.stepsDone += steps;
    // After a long stall, drop the backlog instead of fast-forwarding forever.
    if (due > MAX_CATCH_UP_STEPS) this.stepsDone += due - steps;
  }

  sendCommand(cmd: DashboardCommand): Promise<CommandResult> {
    if (this.status !== 'connected') {
      return Promise.resolve({ ok: false, reason: 'Not connected' });
    }
    const { result, events } = this.player.apply(cmd);
    for (const e of events) this.ingestEvent(e);
    return Promise.resolve(result);
  }
}
