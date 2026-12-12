# SafeBeat Dashboard: Requirements

Status: RECONCILED against the team's project documentation (v1.0, internal, not published in this repository). Approved decisions from the P00 review are applied. See `reconciliation.md` for what changed.

Requirement IDs use the prefix `DR` (Dashboard Requirement) so they do not collide with the safety-contract rules R1 to R5 in the project documentation. Criteria use EARS style.

## Source facts (from project documentation)
- Supervisor: C/C++ on QNX, highest priority, 10 ms control cycle. AI planner: low priority, untrusted, advisory.
- Safety contract (initial parameters, tuned later, "reported as measured, never as guarantees"): control period 10 ms, AI command validity window 50 ms, AI heartbeat timeout 100 ms.
- Rules: R1 late command (hold last safe command, decelerate, stop), R2 unsafe command (clamp or reject), R3 keep-out zone (stop, request new plan), R4 vitals anomaly (reduce speed, then stop), R5 AI lost (safe stop, restart AI).
- States: NORMAL, DEGRADED, SAFE STOP, RECOVER. DEGRADED to SAFE STOP when the fault persists or is critical. RECOVER to NORMAL when the AI is validated again.
- Design A (naive): AI and control loop in one process. Design B (SafeBeat): separate processes behind the supervisor.
- Scenarios: S1 normal, S2 CPU flood, S3 AI delay 200 ms, S4 AI killed, S5 unsafe command, S6 vitals anomaly. The dashboard's three fault buttons map to S2, S3, S4. S5 and S6 are "should have" and out of the first version.
- Simulator (team's Python simulator): newline-delimited JSON over TCP. Sensor frame `{"t_ms","arm_x","arm_y","hr","spo2"}`, command `{"vx","vy"}`. This is not the dashboard protocol.
- Limitations to carry into the UI: simulation only, not a medical device, QEMU timing is indicative, no certification or clinical claim.

## Glossary (metrics are never merged under one label)
- Control-loop period: time between starts of consecutive control cycles. Target 10 ms.
- Execution duration: time from start to end of one control cycle.
- AI response latency: time from request to a command proposal arriving from the AI planner.
- Command age: time since the latest AI command was received.
- Jitter: absolute deviation of a control-loop period from the 10 ms target.
- Deadline miss: a control cycle that did not meet its deadline. The system reports a cumulative count.
- Frame: one telemetry sample.
- Mock mode: data comes from the deterministic scenario player, not QNX.

## Priority
Mandatory first (not to be delayed by anything else): DR2 latency graph, DR3 supervisor status, DR5 fault controls, DR4 naive versus SafeBeat comparison. Then DR6 to DR10. DR11 to DR13 apply throughout.

## DR1 Monitoring interface
DR1.1 The dashboard shall present a dark industrial monitoring layout containing supervisor status, latency graphs, fault controls, recovery controls, comparison, robot view, vitals and event log.
DR1.2 The header shall show connection status (idle, connecting, connected, lost, error) and the telemetry source.
DR1.3 A footer shall state: simulation only, not a medical device, no clinical or certification claim, timing parameters are initial targets.

## DR2 Latency graphs (mandatory)
DR2.1 A control-loop period graph shall plot the naive controller and SafeBeat on one chart over a rolling window of at most 600 samples.
DR2.2 That graph shall draw a reference line at 10 ms labelled "10 ms target".
DR2.3 An AI response latency graph shall plot AI response latency, with a reference line at the 50 ms validity window labelled "50 ms validity". Missing samples (AI lost) shall appear as gaps.
DR2.4 Samples more than 1 ms (MARKER_TOLERANCE_MS) over the target on the loop graph shall carry a marker whose shape differs from normal points, so the distinction does not depend on colour. The caption shall state the tolerance. AI-latency markers use the validity window with no tolerance.
DR2.5 Each graph shall show current value, window peak and the count of samples over its reference. "Over N ms" counts samples strictly greater than the reported target, with no tolerance (10.1 counts for a 10 ms target; 10.0 does not). The panel shall state that these are observed periods, not deadline misses (D01 SB-004). Execution duration, jitter and deadline misses shall be shown as separate labelled values in the comparison panel, not on these graphs.
DR2.8 Downsampling for drawing shall preserve every missing-data run as a break in the line, never interpolate across missing data, keep bucket peaks and over-target samples, keep chronological order, and stay bounded (at most 4 points per bucket) (D01 SB-003).
DR2.6 Y axes shall rescale so a 200 ms sample is visible. Chart animation shall be disabled.
DR2.7 Target values shall come from the frame's `timing` field, not hard-coded in the chart.

## DR3 Supervisor status (mandatory)
DR3.1 The dashboard shall display exactly one of NORMAL, DEGRADED, SAFE STOP, RECOVER as reported by the telemetry frame.
DR3.2 Each state shall have a distinct colour, icon and text label. All four states shall be visible as a strip with the current one marked.
DR3.3 The dashboard shall not compute, infer or override the state, nor decide whether the robot is safe.
DR3.4 The panel shall show time in the current state, the reported reason, the reported active safety rule (R1 to R5) when provided, and active faults.
DR3.5 Entering SAFE STOP shall be announced through an assertive live region while telemetry is live. Other changes, including loss of telemetry, use a polite region.
DR3.6 A frame shall never replace a newer accepted frame. Frames are ordered per telemetry session: within a session, seq must strictly increase and tMs must not decrease. Duplicate, out-of-order, time-regressing and retired-session frames are rejected, counted separately from malformed frames, and logged once per reason per session. A new session id starts a new ordering window; an explicit reset retires the current session (D01 SB-001, policy in `src/domain/ordering.ts`).

## DR4 Naive versus SafeBeat comparison (mandatory)
DR4.1 The dashboard shall show Design A (naive controller) and Design B (SafeBeat) side by side, stacked on narrow screens.
DR4.2 Each side shall show reported path status, control-loop period, execution duration, jitter, deadline misses and keep-out zone status (inside or clear, as reported).
DR4.3 Both sides shall be driven by the same scenario and fault.
DR4.4 When the reported naive path is inside the keep-out zone the panel shall show "KEEP-OUT VIOLATION" with icon and text.
DR4.5 AI response latency and command age shall appear once, labelled as the shared AI planner, not per path.
DR4.6 In mock mode the panel shall carry a MOCK tag.

## DR5 Fault injection (mandatory)
DR5.1 The dashboard shall provide three buttons: "CPU overload", "AI delay 200 ms", "AI process termination".
DR5.2 Activation shall send a typed `INJECT_FAULT` command through the adapter.
DR5.3 Each button shall expose its active state with `aria-pressed` and be disabled while its command is pending or while not connected, with a visible explanation.
DR5.4 Command failures shall be shown to the user and logged. Identical consecutive failures shall be coalesced into one log entry with a repeat count.
DR5.7 A repeat of a command that is still in flight shall be neither sent nor logged. Distinct commands are not blocked (D01 SB-006).
DR5.5 In mock mode, results shall be deterministic for a given seed.
DR5.6 In mock mode, CPU overload shall not drive the supervisor to SAFE STOP. It shall show AI response latency exceeding the validity window, the supervisor at DEGRADED, the SafeBeat control-loop period remaining near 10 ms, and the naive loop period degrading.

## DR6 Vitals
DR6.1 The dashboard shall show simulated heart rate (bpm) and SpO2 (%) with current value, a short trend and a status of normal, warning or critical (text plus icon).
DR6.2 Thresholds shall be named constants labelled illustrative, not clinical.
DR6.3 The panel shall carry "SIMULATED" and, in mock mode, the MOCK tag.

## DR7 Robot workspace visualization
DR7.1 An SVG view shall show the robot base, SafeBeat arm position, naive arm position, current target and patient keep-out zone, using the 2D position (`arm_x`, `arm_y`) model of the simulator protocol.
DR7.2 Positions shall be taken from telemetry. Elbow geometry is cosmetic and shall be documented as such.
DR7.3 The keep-out zone shall change outline and show text when the reported naive path is inside it.
DR7.4 The view shall have an accessible title, description and a text status line.
DR7.5 The view shall scale to its container from 320 px wide.

## DR8 Safety event log
DR8.1 The log shall list events newest first with time, severity (info, warning, critical), source and message.
DR8.2 The log shall keep at most 200 events and be a scrollable region with `aria-live="polite"`.
DR8.3 Supervisor transitions, fault injection, recovery, reset, command failures and dropped invalid frames shall each produce an event.
DR8.4 The log shall filter by severity.

## DR9 Reset and recovery
DR9.1 "Reset scenario" shall return the mock scenario to its deterministic initial state and clear histories and the log.
DR9.2 "Recover" shall send `REQUEST_RECOVERY` and be enabled only when the reported state is SAFE STOP.
DR9.3 "Clear faults" shall send `CLEAR_FAULTS` and be enabled only when faults are active.
DR9.4 Reset shall need no confirmation when no fault is active and one inline confirmation when a fault is active.
DR9.6 The recovery hint shall describe the mock behaviour: Recover restarts SafeBeat's AI (ending AI termination); other active faults remain and re-validation then returns DEGRADED (CPU overload) or SAFE STOP (AI delay).
DR9.7 The naive controller shall not benefit from SafeBeat's supervisor: SafeBeat recovery does not restart the naive control loop. Only Clear faults or Reset restarts it.
DR9.5 Recovery and reset semantics are provisional. Whether recovery is operator-triggered or automatic is an open team decision.

## DR10 Mock labelling
DR10.1 While the adapter source is `mock`, a persistent banner "MOCK TELEMETRY: simulated data, not measured QNX results" shall be visible at all viewport sizes.
DR10.2 Data panels shall show a MOCK tag in mock mode.
DR10.3 No UI text, doc or comment shall present mock values as measured results. Mock timing numbers are illustrative scripts.

## DR11 Responsive layout
DR11.1 Supported widths 360 to 1920 px, desktop-first presentation.
DR11.2 Below 1024 px panels stack in this order: supervisor, fault controls, recovery controls, latency, comparison, robot view, vitals, event log.
DR11.3 No horizontal page scroll at 360 px. Touch targets at least 44 by 44 px, including the event log filters.

## DR12 Replaceable adapter
DR12.1 All data and commands pass through a `TelemetryAdapter` interface.
DR12.2 UI and state code shall not import a concrete adapter or the simulation layer.
DR12.3 Selection by `VITE_TELEMETRY_SOURCE=mock|qnx`, default `mock`.
DR12.4 A `QnxTelemetryAdapter` stub shall compile and report "not implemented" without breaking mock mode.
DR12.5 Inbound frames shall be runtime-validated. Invalid frames are dropped, counted and surfaced.
DR12.6 The contract shall be marked PROVISIONAL in code and docs.
DR12.8 Each frame carries a `sessionId` (1 to 64 characters) and a `source` that must match the connected adapter's source. A frame never authorizes its own session (D02, see DR14).
DR12.7 The browser shall not use raw TCP. A bridge (for example WebSocket) between the team's metrics source and the browser is required for real integration and is outside our scope.

## DR13 Telemetry health (D01 SB-002)
DR13.1 The dashboard shall show connection status, telemetry health and the reported supervisor state as separate items. Health is one of LIVE, STALE, INVALID, NO DATA, DISCONNECTED or UNAVAILABLE.
DR13.2 Health is LIVE only while connected with an accepted frame received within the freshness limit (`VITE_TELEMETRY_STALE_MS`, default 500 ms, range 100 to 60000). Rejected (out-of-order) frames do not refresh freshness.
DR13.3 When health is not LIVE, a banner shall say that values are last known, not current, and that the current supervisor state is unknown. It shall show the time since the last valid frame and its scenario time. Data panels shall be tagged LAST KNOWN, and the supervisor panel shall show the state as "Last reported" without the live state styling.
DR13.4 The dashboard shall never synthesise a supervisor state (in particular not SAFE STOP) because telemetry is missing. It remains an observer.
DR13.5 Reconnect followed by a fresh accepted frame returns health to LIVE. Reconnect alone never does: until a frame is accepted on the new connection, health is NO DATA (no earlier value) or STALE (earlier values shown as last known) (D02 SB-008).

## DR14 Telemetry and command lifecycle (D02)
The session and handshake semantics below are PROVISIONAL dashboard-side contracts. The real QNX bridge handshake must be agreed with the team.

### Adapter lifecycle
DR14.1 An adapter reports its lifecycle through ordered lifecycle events: `connecting`, `connected`, `session` (authorize a producer session) and `disconnected` (`idle`, `lost` or `error`). Every event, frame and safety event carries the adapter's `connectionId`, which strictly increases for each new connection of that adapter.
DR14.2 Only a `session` lifecycle event on the current, open connection authorizes a producer session. Ordinary telemetry frames never authorize, change or reset a session (SB-007).
DR14.3 A frame is accepted only if: the connection it arrived on is the current open connection; its `sessionId` equals the authorized session; its `source` matches the adapter; and within that session its `seq` is strictly greater and its `tMs` not lower than the last accepted frame. Otherwise it is rejected as `obsolete-connection`, `unauthorized-session`, `source-mismatch`, `duplicate`, `out-of-order` or `time-regression`.
DR14.4 A new connection starts with no authorized session. If the adapter re-authorizes the same session id, ordering and history continue; a different id starts a new ordering window and timing history. Re-authorizing the current session again is a no-op (duplicate notification).
DR14.5 Lifecycle events for an older or already-closed connection are ignored. Duplicate `connected` and `disconnected` notifications are ignored.
DR14.6 Replacing the adapter (or unmounting) creates a new provider binding. Callbacks, frames, events and acknowledgements from an earlier binding are dropped.
DR14.7 Session metadata is bounded: only the current connection, current authorized session and its ordering position are kept. Old session ids are not remembered and are never re-accepted automatically, because nothing is accepted without authorization.

### Freshness
DR14.8 Freshness is set only by an accepted frame and is tied to that frame's connection. Closing or replacing the connection invalidates it immediately. A rejected, malformed or obsolete frame never refreshes it. Receipt timestamps come from a monotonic clock and never decrease.

### Commands
DR14.9 Command acknowledgement never blocks telemetry ingestion or publication. Urgent safety changes are published immediately and routine telemetry keeps flowing while any command is pending.
DR14.10 Each command gets a unique request id and is bound to the binding, connection and session at issue time. Outcomes are `accepted`, `rejected`, `timed-out` (no acknowledgement within COMMAND_ACK_TIMEOUT_MS, default 5000 ms) or `unknown` (connection closed or session replaced before acknowledgement). Timed-out and unknown commands are never retried automatically. Late acknowledgements are ignored and logged.
DR14.11 Reset is a requested lifecycle transition. Its acknowledgement does not clear the display. The display changes only when the adapter authorizes the new session and its frames arrive; an operator reset (`reason: 'reset'`) also clears the event log of the old session.
DR14.12 Command availability, enforced synchronously in the provider (not only by disabled buttons):
- Inject fault and Clear faults: telemetry LIVE; no reset, recovery or clear pending; not the same command already pending.
- Recover: telemetry LIVE and the current (not historical) reported state is SAFE STOP; no other command pending.
- Reset scenario (mock control): connection open; no other command pending.
- Disconnected or unavailable: no command.
Blocked attempts are not sent and not logged. The adapter and the real supervisor remain authoritative and may still reject.

### Invariants (checked by model-based tests)
I1 Only an authorized session updates authoritative data (latest frame, history, freshness).
I2 Only frames from the current connection establish freshness; LIVE implies a frame accepted on the current open connection, in the authorized session, within the freshness limit.
I3 A rejected frame does not change supervisor state, history or freshness.
I4 Command acknowledgement cannot block telemetry observation.
I5 Historical supervisor data cannot authorize recovery.
I6 No command stays pending longer than its acknowledgement timeout.
I7 Old callbacks and acknowledgements cannot alter a newer lifecycle.
I8 Memory, queues, command tracking and session metadata stay bounded.
I9 The dashboard never invents a supervisor state; every displayed state comes from an accepted frame.
I10 Existing mock scenarios and accepted mandatory features keep working.

### Connection phases (D03, SB-010 and SB-011)
DR14.13 Each connection id passes through the phases CONNECTING, OPEN and CLOSED, in that order only. Accepted transitions:
- `connecting(id)` only when `id` is strictly greater than every earlier connection id.
- `connected(id)` only when `id` is the current id and its phase is CONNECTING.
- `session(id)` only when `id` is the current id and its phase is OPEN.
- `disconnected(id)` only when `id` is the current id and its phase is CONNECTING (including an error during establishment) or OPEN.
Every other lifecycle event is rejected: duplicates, delayed callbacks, callbacks for older ids, `connected` with no prior `connecting`, and anything for a CLOSED id. CLOSED is terminal; a reconnection uses a new, higher id.
DR14.14 A rejected lifecycle event has no effect except a bounded diagnostic counter (`ignoredLifecycleEvents`). It settles no command, does not reset frame tracking, does not change freshness and does not change session state.
DR14.15 The reducer and the command registry use one transition decision (`applyLifecycle`). Commands are settled only by accepted transitions that end their context: their connection closed or was replaced, or (except for the reset that requested it) their session was replaced.
DR14.16 A command is issued only with a context: the current adapter binding, an OPEN connection and an authorized session. Without an authorized session every command is blocked.
DR14.17 Adapters capture the connection id when a connection starts and attribute every later callback (frames, events, `connected`, `session`, `disconnected`) to that captured id, never to whatever connection is current when an asynchronous callback finally runs.

I11 Once a connection id is CLOSED it never becomes CONNECTING or OPEN again.
I12 Rejected or ignored lifecycle events cause no command settlement and no authoritative state change.
I13 Every pending command belongs to a specific binding, an OPEN connection id and an authorized session at issue time.

## Non-functional requirements
N1 Determinism: the same seed and tick sequence produce identical frames.
N2 Performance: at most 20 React root commits per second in steady telemetry, measured in the production build (`scripts/measure-commits.mjs`). Routine telemetry flushes at 10 Hz; charts refresh at most 4 Hz (each costs about 2 Recharts commits); safety-relevant changes (supervisor state, faults, path status, keep-out, AI link, events) are flushed immediately and are not delayed for the budget (D01 SB-005). The mock clock is monotonic; a stall longer than the catch-up cap is reported as an event. All timers bounded and cleared on teardown. All buffers bounded (history 600, events 200, batch queue 600).
N3 Accessibility: WCAG 2.1 AA contrast (4.5:1 for small text, checked for the colour tokens), keyboard operable, no colour-only encoding, reduced motion respected.
N4 Offline: no network at runtime, no external fonts.
N5 Quality gates: typecheck, lint, test and build pass.
N6 Portability: everything in `dashboard/`, no absolute paths.
N7 Security: no secrets, no external calls, no `dangerouslySetInnerHTML`, adapter input untrusted.

## Constraints
- Do not implement the supervisor, AI planner or the Python simulator. The scenario player is a scripted replay.
- No backend, database or authentication.
- No fabricated measurements.
- Local git only.

## Open questions
1. Dashboard transport and bridge: WebSocket, SSE or other, who runs the bridge, and the message schema.
2. Metrics schema: which of loop period, execution duration, AI latency, jitter and deadline misses the QNX logger will emit, per design, and at what rate.
3. Coordinate frame and units of `arm_x` and `arm_y`, workspace bounds, keep-out zone geometry (assumed metres, circle).
4. Whether naive and SafeBeat run as two simulator instances or one shadow path.
5. Fault command path from the dashboard and acknowledgement semantics.
6. Recovery: operator-triggered or automatic; what "AI healthy for N cycles" is.
7. How long "persists" is for DEGRADED to SAFE STOP (mock assumes 2 s).
8. Deadline-miss definition and tolerance.
9. Shared repository: answered. `ailanasirai/safebeat`, `main` plus feature branch `michael/dashboard`; the dashboard lives in `dashboard/`.
10. Third-party library licence list for submission (we will supply dashboard dependencies).
