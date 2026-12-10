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
  schemaVersion: 0; source: 'mock' | 'qnx';
  sessionId: string;   // D01: ordering scope; new id on producer restart or reset
  seq: number;         // strictly increasing within a session
  tMs: number;         // non-decreasing within a session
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

## 10. D01 corrections (Codex A01 acceptance)

### 10.1 Frame ordering (SB-001)
`src/domain/ordering.ts` is a pure policy applied by the reducer, so it covers every adapter.
- Scope: per session (`sessionId`). Within a session a frame is accepted only if `seq` is strictly greater than the last accepted one and `tMs` is not lower.
- Rejections: `duplicate`, `out-of-order`, `time-regression` and `retired-session`. They are counted in `rejectedFrames`, separately from malformed frames (`droppedFrames`), and logged once per reason per session.
- New session: an unseen `sessionId` starts a new ordering window and timing history, and retires the previous session. The retired list is bounded at 32.
- Reset: `RESET` retires the current session, so late pre-reset frames are rejected. The mock starts a new session (`mock-<seed>-<epoch>`) on every reset.
- Reconnect: ordering is not reset. A producer that restarted must send a new session id; this is part of the provisional contract.

### 10.2 Telemetry health (SB-002)
State keeps `status` (link), `health` and `latest` (the last accepted frame) separately. `deriveHealth` is pure:
- `error` gives unavailable.
- Any other non-connected status gives disconnected.
- With no accepted frame: invalid if malformed frames arrived, otherwise no-data.
- Last accepted frame older than `staleAfterMs`: invalid if malformed frames arrived since then, otherwise stale.
- Otherwise: live.

Receipt times come from the provider's monotonic clock. A 100 ms health timer re-evaluates freshness and commits only when health changes.

When health is not live, the UI shows:
- the health banner;
- a "Last reported" supervisor card without live styling, and no `aria-current` step;
- LAST KNOWN tags on the data panels;
- a polite "current supervisor state unknown" announcement.

No state is ever synthesised.

### 10.3 Gap-preserving decimation (SB-003)
`decimateSeries` works on one series at a time. Each bucket emits:
- the lead-run max;
- a null at the first gap;
- the max after the first gap;
- a trailing null if the bucket ends in a gap.

At most 4 points come from each bucket. Each chart line has its own `data` (Recharts `Line data`). Verified in a production browser with `scripts/chart-harness` and `scripts/chart-gap-check.mjs`.

### 10.4 Timing thresholds (SB-004)
"Over N ms" means strictly above the reported target. `MARKER_TOLERANCE_MS` (1 ms) applies only to loop-period diamonds and is stated in the caption. The mock's own deadline-miss rule (`MOCK_DEADLINE_TOLERANCE_MS`) lives in the simulation layer, and the UI shows deadline misses only as reported.

### 10.5 UI refresh budget (SB-005)
Measured in production with the React DevTools commit hook:

| Build | Commits/s |
|---|---|
| Original | 36.7 (`useDeferredValue` plus Recharts) |
| Charts frozen | 10.0 |
| Each chart refresh | about 1.9 extra (Recharts store sync) |

Design:
- Routine flush at 10 Hz.
- Charts refresh at most 4 Hz from `chartHistory`.
- Safety-relevant frame changes and all events flush immediately (`isSafetyRelevantChange`).
- No `useDeferredValue`.

Result: at most 20 commits/s in steady telemetry. Fault states are not delayed.

### 10.6 Command handling (SB-006)
The provider keeps a synchronous in-flight set per command key. A repeat while in flight is neither sent nor logged. Identical consecutive failures are coalesced in the log (`×N`).

### 10.7 Mock adjustments
- The naive controller is not restarted by SafeBeat's Recover; Clear faults or Reset restarts it.
- The mock clock uses `performance.now`. A stall beyond 10 catch-up ticks emits a warning event that states how much scenario time was skipped.

## 11. D02 telemetry and command lifecycle (Codex A02)

D01 let any unseen session id take over (SB-007), tied freshness only to receipt age (SB-008), and paused urgent publication while a reset was pending (SB-009). D02 separates three concerns that were mixed together.

### 11.1 Lifecycle stream
`TelemetryAdapter.onLifecycle` emits `connecting`, `connected`, `session` and `disconnected` events, each with a `connectionId` that strictly increases per adapter. Frames, safety events and drop notices carry `{ connectionId }` metadata. `AdapterBase` provides `beginConnection`, `markConnected`, `authorizeSession` and `endConnection`, and tags every emission with the current connection id.

The provider puts lifecycle events into the same ordered queue as frames and flushes them immediately, so the reducer sees one ordered stream. A frame queued before a disconnect is therefore processed before it and rejected after it.

### 11.2 Authorization (`domain/ordering.ts`)
`LifecycleState = { connectionId, open, sessionId, lastSeq, lastTMs }`.
- `applyLifecycle` ignores events for an older or closed connection and duplicate notifications. `connected` opens a new connection with no session.
- `session` on the current open connection authorizes a session. The same id continues ordering; a new id starts a new window.
- `checkFrame` returns accept or a reject reason. There is no retired-session cache: nothing is accepted unless authorized, so memory is constant.

### 11.3 Freshness
The reducer stores `acceptedConnectionId` with `lastValidAtMs`. `deriveHealth` returns LIVE only if the link is open, the latest frame belongs to the authorized session, it was accepted on the current connection, and its age is within the limit. `disconnected` resets health at once. A new connection starts as NO DATA or STALE until a frame is accepted.

### 11.4 Provider binding and clock
Each effect run creates a binding token. Every adapter callback checks the token and the queue is per binding, so late callbacks after unmount or adapter replacement are dropped. The provider dispatches `BIND` to reset the lifecycle for the new binding, keeping earlier values as historical. Receipt times use `max(previous, now())`.

### 11.5 Command registry
`send` runs synchronously up to the adapter call:
1. Check availability with `commandAvailability`, using the latest reducer state plus a synchronous lifecycle mirror and fresh-age check.
2. Check for conflicts against the pending set.
3. Register `{ requestId, key, connectionId, sessionId, deadline }` and start a timeout (COMMAND_ACK_TIMEOUT_MS).

The first of the following finalizes the command: the acknowledgement (`accepted` or `rejected`), the timeout (`timed-out`), a close of its connection (`unknown`), or a replacement of its session (`unknown`, except for the reset that requested it). Finalizing is idempotent. A later acknowledgement only logs "late acknowledgement ignored". At most one entry per command key exists (6 keys), so tracking is bounded. Nothing is retried.

The telemetry hold from D01 is removed. A reset acknowledgement no longer clears state; the `session` event with `reason: 'reset'` restarts history and the event log.

### 11.6 Command availability
`state/commandPolicy.ts` is a pure function used by both the UI (disabled buttons, explanation text) and the provider guard. See DR14.12. Recover requires a LIVE, current SAFE STOP. Reset is a mock control allowed whenever the link is open, so an operator can recover a silent or confused mock.

### 11.7 Model-based tests
- `tests/regression/d02-model.test.ts` drives the reducer with seeded random lifecycle events, valid, duplicate, unauthorized and obsolete frames, malformed frames and clock steps. It checks I1 to I3, I8 and I9 after every step against an independent reference model.
- `tests/regression/d02-commands-model.test.tsx` drives the provider with deferred adapter acknowledgements, timeouts, disconnects, session changes and frames. It checks I4 to I7.
- Each failure reports its seed and the step sequence.

### 11.8 Other A02 items
- `decimateSeries` emits the max of every valid run and a null for every gap inside a bucket. It is correct for any bucket size, and output never exceeds the input length (A02-05).
- The health harness uses source `mock` and shows a "TEST FIXTURE" overlay (A02-06).

## 12. D03 connection phases (Codex A03)

A03 showed two holes in D02. First, the `open` boolean could not tell CONNECTING apart from a terminal CLOSED, so a delayed `connected(1)` reopened a closed connection 1 (SB-010). Second, the provider settled pending commands before the lifecycle policy had decided whether an event was valid, so an obsolete `session(1)` callback settled a command issued on connection 2 (SB-011).

- **Phases:** `LifecycleState.phase` is one of `idle`, `connecting`, `open` or `closed` (replacing `open`). `applyLifecycle` returns either `{ accepted: true, kind, next }` or `{ accepted: false, reason }`. It accepts only the transitions in DR14.13; CLOSED is terminal and new connections need a higher id.
- **One decision:** before handling a lifecycle event, the provider flushes its queue so the synchronous mirror is current. It then computes `applyLifecycle(mirror.lifecycle, event)`, the same pure function and the same input the reducer will see, and applies the event. Commands are settled only from an accepted decision: `closed` ends commands on that id, `connecting` with a higher id ends commands on older ids, and an authorized new session ends non-reset commands of other sessions. A rejected decision only increments `ignoredLifecycleEvents` in the reducer; it does not touch commands or frame tracking.
- **Command context:** the policy blocks every command unless the connection is OPEN and a session is authorized, so every registered command has a binding, connection id and session id (I13).
- **Adapter attribution:** `AdapterBase.beginConnection()` returns a `ConnectionScope` that captures the id. Its `markConnected`, `authorize`, `ingestFrame`, `ingestEvent` and `end` always attribute to that id. The convenience methods that use the current connection remain for synchronous adapters such as the mock.
- **Models:** both seeded models now generate delayed, duplicate, illegal and establishment-time lifecycle events. They check I11 to I13 against a reference written from DR14.13, not from `applyLifecycle`.
- **Chart cadence (non-blocking):** the chart refresh gap is 90% of 250 ms (225 ms) to absorb timer jitter, which allows up to 4.44 refreshes per second. A03 measured 4.21 Hz during fault cycles. This is documented, not changed in D03.
