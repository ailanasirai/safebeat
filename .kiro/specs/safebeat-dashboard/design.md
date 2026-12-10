# SafeBeat Dashboard: Technical Design

Status: RECONCILED with the project documentation. The telemetry contract is PROVISIONAL until the team agrees it.

## 1. Architecture

```
 ui (panels) -> state (reducer, provider, hooks) -> transport (TelemetryAdapter) -> simulation (mock only)
        \_______________________ domain (types, guards, geometry, constants) _______________________/
```

- Only `transport/createAdapter.ts` selects a concrete adapter. `simulation` is imported only by `MockTelemetryAdapter`.
- The scenario player replays a scripted timeline. It is not a supervisor. It encodes the documented state diagram as a script for demonstration, and the UI treats its output as reported data.
- Real integration needs a bridge (for example WebSocket) because the browser cannot use raw TCP. The team simulator's protocol (`t_ms`, `arm_x`, `arm_y`, `hr`, `spo2` in, `vx`, `vy` out) is a different protocol from the dashboard telemetry.

## 2. Domain contract (PROVISIONAL, `schemaVersion: 0`)

```ts
type SupervisorState = 'NORMAL' | 'DEGRADED' | 'SAFE_STOP' | 'RECOVER';
type FaultKind = 'CPU_OVERLOAD' | 'AI_DELAY' | 'AI_TERMINATION';
type SafetyRuleId = 'R1' | 'R2' | 'R3' | 'R4' | 'R5';        // documentation section 3.1
type AiLinkStatus = 'RESPONDING' | 'LATE' | 'LOST';
type PathStatus = 'FOLLOWING_AI' | 'ACTING_ON_STALE_COMMAND' | 'HOLDING_LAST_SAFE' | 'STOPPED' | 'RECOVERING';

interface TimingTargets { controlLoopPeriodMs: 10; aiCommandValidityMs: 50; aiHeartbeatTimeoutMs: 100 } // initial targets (typed number)
interface LoopMetrics {
  controlLoopPeriodMs: number | null;   // null = no cycle running
  executionDurationMs: number | null;
  jitterMs: number | null;              // |period - target|
  deadlineMissCount: number;            // cumulative, as reported
}
interface AiMetrics {
  link: AiLinkStatus;
  responseLatencyMs: number | null;     // null = no response
  commandAgeMs: number | null;
  heartbeatAgeMs: number | null;
}
interface PathSnapshot { status: PathStatus; loop: LoopMetrics; arm: Vec2; insideKeepOut: boolean }
interface TelemetryFrame {
  schemaVersion: 0; source: 'mock' | 'qnx'; seq: number; tMs: number;
  timing: TimingTargets;
  supervisor: { state: SupervisorState; sinceMs: number; reason: string | null; activeRule: SafetyRuleId | null };
  activeFaults: FaultKind[];
  ai: AiMetrics;
  target: Vec2; keepOut: Circle;                 // metres (assumed), base frame
  naive: PathSnapshot;                           // Design A
  safebeat: PathSnapshot;                        // Design B
  vitals: { heartRateBpm: number; spo2Pct: number };
}
interface SafetyEvent { id: string; tMs: number; severity: 'info'|'warning'|'critical';
  source: 'supervisor'|'fault'|'operator'|'naive'|'adapter'; message: string }
type DashboardCommand =
  | { type: 'INJECT_FAULT'; fault: FaultKind } | { type: 'CLEAR_FAULTS' }
  | { type: 'REQUEST_RECOVERY' } | { type: 'RESET_SCENARIO' };
```

`parseFrame(unknown)` checks every field, finite numbers, known literals, and non-negative counters.

## 3. Adapter

```ts
interface TelemetryAdapter {
  readonly source: 'mock' | 'qnx';
  connect(): void; disconnect(): void;
  onFrame(cb): Unsubscribe; onEvent(cb): Unsubscribe; onStatus(cb): Unsubscribe;
  onDroppedFrame(cb: (reason: string, total: number) => void): Unsubscribe;
  sendCommand(cmd): Promise<{ ok: true } | { ok: false; reason: string }>;
}
```
`AdapterBase` owns listener sets and `ingest(raw: unknown)`, which validates then emits or counts a drop. `MockTelemetryAdapter` uses one `setInterval` (default 50 ms, cleared on disconnect) and passes its own output through `ingest`. `QnxTelemetryAdapter` is a stub reporting status `error` and failing commands with "not implemented".

## 4. Mock scenario script (illustrative numbers, not measurements)

Player inputs: seed, tick (50 ms), commands. All randomness from a seeded PRNG.

Baseline (S1): AI response 18 to 30 ms, SafeBeat and naive loop period 10 ms with small noise, execution 1 to 2 ms, vitals about 72 bpm / 98 %.

| Fault | AI | Supervisor (reported) | SafeBeat path | Naive path |
|---|---|---|---|---|
| CPU_OVERLOAD (S2) | latency ramps to about 60 to 140 ms over 1.5 s, link LATE | NORMAL, then DEGRADED via R1 after the 50 ms validity window passes, stays DEGRADED. Never SAFE STOP | loop about 10 ms, small extra jitter, 0 misses, holds last safe command and slows | loop and execution times grow to tens of ms, misses accumulate, acts on stale commands and drifts slowly toward the keep-out zone |
| AI_DELAY (S3) | latency about 200 ms, link LATE | DEGRADED (R1) at 50 ms, SAFE STOP after 2 s persistence | decelerates then stops | loop blocks about 200 ms, drifts into keep-out |
| AI_TERMINATION (S4) | no responses, heartbeat age grows, link LATE then LOST | DEGRADED at 50 ms (R1), SAFE STOP at 100 ms heartbeat timeout (R5) | stops | single process dies, no loop cycles (period null), last command continues, enters keep-out |

Recovery: `REQUEST_RECOVERY` (SAFE_STOP only) restarts the AI (clears AI_TERMINATION), goes RECOVER for 1.5 s, then NORMAL if no fault remains, otherwise re-validation fails (CPU only: DEGRADED, others: SAFE_STOP). `CLEAR_FAULTS` with DEGRADED returns to NORMAL after 0.5 s of healthy AI. `RESET_SCENARIO` restores the initial state with the same seed.

Arm: SafeBeat and naive arms follow the same looping path from home to target and back (target outside the keep-out zone). On a fault the naive arm heads straight for the keep-out centre at a scripted speed (staged worst case where the last command was an approach), stopping near the centre. SafeBeat speed scales with state (1, 0.3, 0, 0). The mock does not claim this is how the real system behaves.

## 5. State

Pure `appendBounded(arr, item, cap)`. Reducer state: `status`, `source`, `latest`, `history` (cap 600 samples of loop periods, AI latency, vitals), `events` (cap 200, newest first), `droppedFrames`, `pending` (command keys), `lastError`. Actions: `BATCH`, `STATUS`, `DROPPED`, `COMMAND_PENDING`, `COMMAND_DONE`, `RESET`.

The mock adapter steps the player only when a tick is due by its clock (`Date.now`). After a stall it catches up by at most 10 steps per timer callback, so scenario time follows wall time and work stays bounded. Charts render through `useDeferredValue` and draw at most 300 points per series, using a bucketed max so peaks and gaps survive. Diamonds are drawn only for over-reference samples.

`TelemetryProvider` takes an adapter by prop. Frames and events are queued (cap 600) and flushed at most every 50 ms with one interval, cleared on unmount. Hooks: `useDashboardState`, `useCommands`.

## 6. UI

Desktop grid (12 columns), DOM order equals mobile order:

```
[ MOCK TELEMETRY banner (sticky) ]
[ Header ]
[ Supervisor 4 ][ Fault controls 5 ][ Recovery 3 ]
[ Latency: loop period | AI response latency (12) ]
[ Comparison 7 ][ Robot workspace 5 ]
[ Vitals 4 ][ Event log 8 ]
[ Footer: limitations and timing targets ]
```

Visual language: near-black blue-grey surfaces, one restrained teal brand accent, status colours only for status (green normal, amber degraded, red safe stop, blue recover), monospace tabular numerals for values, small uppercase labels, 1 px borders, no gradients or blur, no external fonts. Only motion: a pulse on SAFE STOP, disabled under reduced motion.

Charts: Recharts `LineChart`, animation off, `ReferenceLine` at target from `timing`, custom diamond dot for over-target points. Robot view: SVG in metres scaled to 500 px/m, cosmetic two-link elbow from `twoLinkElbow`.

## 7. Configuration
`VITE_TELEMETRY_SOURCE` (default `mock`), `VITE_MOCK_SEED` (default `1`), `VITE_MOCK_TICK_MS` (default `50`), `VITE_QNX_BRIDGE_URL` (stub only).

## 8. Testing

| Level | Covers |
|---|---|
| Unit | prng, scenario player determinism and per-fault sequences, guards, appendBounded, reducer, geometry, config |
| Component | each panel: text, ARIA, states, mock label, commands issued |
| Scenario | mock adapter with fake timers and provider: each fault, recovery, reset, CPU overload never reaches SAFE STOP |
| Architecture | forbidden imports across layers; no `Date.now`/`Math.random` in simulation |
| Gates | typecheck, lint, test, build |

## 9. Decisions

| # | Decision | Reason |
|---|---|---|
| D1 | App in `dashboard/` | Drop-in move into the shared repo |
| D2 | Scripted mock, not supervisor logic | Out of scope and avoids implied results |
| D3 | UI displays reported state only | DR3.3 |
| D4 | Distinct metrics, two graphs | No ambiguous latency label |
| D5 | Timing targets in frame | Parameters are tunable, not guarantees |
| D6 | Reducer plus pure bounded append | No state library |
| D7 | Linear Y axis with dynamic max | Simple and readable. Peak shown numerically |
| D8 | Tailwind 3 with `tailwind.config.ts` | Matches steering |
| D9 | No zod | Hand-written guard keeps dependencies minimal |
