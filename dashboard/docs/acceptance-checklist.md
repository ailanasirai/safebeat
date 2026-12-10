# Acceptance checklist (P01 to P05, plus D01, D02 and D03)

This checklist maps each requirement in `.kiro/specs/safebeat-dashboard/requirements.md` to its evidence.

- **Unit** means `tests/unit/**`.
- **Comp** means `tests/component/panels.test.tsx`.
- **Scen** means `tests/scenarios/dashboard.test.tsx`, which runs the real mock adapter with fake timers.
- **Reg** means `tests/regression/d01.test.tsx` and `tests/regression/contrast.test.ts`, the D01 regressions.
- **D02** means `tests/regression/d02.test.tsx` (mandatory SB-007/008/009 cases). **Model** means `tests/regression/d02-model.test.ts` (600 seeds x 400 reducer steps) and `tests/regression/d02-commands-model.test.tsx` (100 seeds x 120 provider steps). **Lifecycle** means `scripts/lifecycle-check.mjs` in a real browser.
- **Arch** means `tests/architecture/layers.test.ts`.
- **Browser** means `scripts/browser-acceptance.mjs` in headless Chrome against the production build. Its output is `docs/screenshots/browser-acceptance.json`.
- **Gap**, **Health** and **QNX** mean `scripts/chart-gap-check.mjs`, `scripts/health-check.mjs` and `scripts/qnx-unavailable-check.mjs`. They run real production components in a browser.

| Req | Evidence |
|---|---|
| DR1.1 all panels present | Scen "starts NORMAL…" (panel order); Browser screenshots 01, 02 |
| DR1.2 connection status and source | Scen (Connected); Scen QNX stub (Source unavailable, qnx) |
| DR1.3 limitations footer | Comp "footer states limitations" |
| DR2.1 to DR2.2 loop-period graph with 10 ms reference | Comp LatencyCharts "labels the separate metrics" |
| DR2.3 AI latency graph with 50 ms reference, gaps on loss | Comp LatencyCharts; screenshot 06 (gap after termination) |
| DR2.4 diamond markers, stated tolerance | Reg SB-004 "labels marker tolerance"; Gap "loop spike kept and marked"; screenshots 03, 04, d01-chart-gaps |
| DR2.5 current, peak, "Over N ms" strictly above target | Comp; Reg SB-004 (9.99, 10.0, 10.01, 10.5, 11.0, 11.1; AI 49.9, 50, 50.1); Browser D01 SB-004 consistency |
| DR2.6 axis rescales to 200 ms, no animation, readable ticks | Unit `niceAxisMax`; Browser "Y-axis tick labels integer and unclipped" at 1920, 768, 390, 360 |
| DR2.7 targets from telemetry | Comp "uses timing targets from telemetry" |
| DR2.8 gap-preserving decimation | Reg SB-003 (A01 case, isolated null, consecutive gap, spike, bucket boundary, mixed, no interpolation, bounded); Unit ported decimation test; Gap (11 of 11 runs drawn, bounded); screenshot d01-chart-gaps |
| DR3.1 to DR3.3 reported state only, colour plus icon plus text | Comp SupervisorPanel; Arch (ui imports no simulation) |
| DR3.4 time in state, reason, rule, faults | Comp SupervisorPanel |
| DR3.5 assertive SAFE STOP announcement (live only) | Comp; Scen S3; Browser S3; Reg SB-002 disconnect (assertive empty) |
| DR3.6 ordering per session | Reg SB-001 (A01 case, duplicate, time regression, in-batch, first-log-only, new session, reset, reconnect, end-to-end UI); Health "replayed NORMAL does not overwrite SAFE STOP"; screenshot d01-ordering-safe-stop-kept |
| DR4.1 to DR4.5 naive vs SafeBeat, separate metrics | Comp ComparisonPanel |
| DR4.4 KEEP-OUT VIOLATION | Comp; Scen S2; Browser S2 |
| DR5.1 to DR5.3 three faults, aria-pressed, disabled states | Comp FaultControls; Browser clicks each fault |
| DR5.4 failures shown, logged and coalesced | Scen "a rejected command is shown and logged"; Reg SB-006 (×5 coalescing) |
| DR5.5 determinism | Unit determinism tests; Scen "same seed renders the same values" |
| DR5.6 CPU overload never SAFE STOP | Unit S2 (30 s simulated); Scen S2 (10 s); Browser S2 (15 s real time) |
| DR5.7 in-flight duplicates not sent or logged | Reg SB-006 (40 synchronous clicks, distinct commands); Browser D01 SB-006 burst |
| DR6 vitals | Comp VitalsPanel; Unit vitals thresholds |
| DR7 robot workspace, label not covered | Comp RobotView; Browser D01 keep-out label overlap |
| DR8 event log, bounded, filter | Comp EventLog; Unit reducer bounds; Browser "Event log bounded" |
| DR9.1 to DR9.4 recover, clear, reset with confirmation | Comp RecoveryControls; Scen S3, S4, reset; Browser |
| DR9.6 recovery hint matches mock | Reg "recovery hint"; Browser D01 recovery hint |
| DR9.7 naive not restarted by SafeBeat recovery | Reg "naive controller does not benefit"; Browser D01 naive loop checks |
| DR10 mock labelling | Comp MockBanner; Scen (MOCK tags); Browser banner at every width and under faults; QNX (no mock banner for qnx) |
| DR11 responsive, touch targets | Scen DOM order; Browser overflow at 1920, 1280, 768, 390, 360; Reg filter class; Browser D01 filter buttons 44 by 44 px at 360 px |
| DR12.1 to DR12.4 adapter boundary, config, QNX stub | Unit adapters; Arch; Scen QNX stub |
| DR12.5 runtime validation and dropped-frame counting | Unit guards; Unit AdapterBase; Unit reducer dropped event |
| DR12.6 PROVISIONAL marker | Arch "contract is marked provisional" |
| DR12.8 sessionId in contract | Unit guards (round trip); Reg "mock adapter changes session on reset" |
| DR13 telemetry health | Reg SB-002 (live, malformed to INVALID, silence to STALE at threshold, disconnect, reconnect, unavailable, rejected frames do not refresh, age text, config); Health (STALE, INVALID, DISCONNECTED, reconnect LIVE, no fabricated state); QNX (UNAVAILABLE); screenshots d01-telemetry-* |
| N1 determinism | Unit and Scen determinism |
| N2 bounded timers, buffers and commit budget | Unit adapter timer count and catch-up; Reg stall event; Scen "stops all timers on unmount"; Unit reducer bounds; Reg SB-005 (classifier, routine vs urgent flush); Browser 600-sample cap, heap, nodes, listeners, D01 commits/s ≤ 20; `scripts/measure-commits.mjs` |
| N3 contrast | Reg contrast tokens; Browser D01 computed label contrast |
| N4 no network | Arch (no fetch or WebSocket in src) |
| N5 gates | `npm run check` |
| N6 portability of browser tooling | `scripts/lib/cdp.mjs` resolves Chrome from an argument, `CHROME_PATH`, or common Windows, macOS and Linux paths; Node ≥ 22 requirement is documented |
| N7 no dangerouslySetInnerHTML | Arch |

| DR14.1 to DR14.6 lifecycle events, authorization only by `session` events, obsolete and duplicate notifications ignored, binding per adapter | D02 SB-007 (unexpected session, >32 transitions then replay, 1,000 transitions bounded, explicit restart, delayed frames after reset and reconnect, obsolete lifecycle callbacks, duplicate notifications, frames before authorization, session change with a command pending, source mismatch); Model I1, I3, I9; Lifecycle SB-007 checks |
| DR14.7 bounded session metadata | D02 "1,000 session transitions"; Model I8 |
| DR14.8 connection-bound freshness, monotonic receipt time | D02 SB-008 (reconnect before 500 ms, health tick before a new frame, after SAFE STOP, invalid only, duplicates only, valid frame, new session, delayed callbacks, rapid cycles, queued batch, monotonic clock); Model I2; Lifecycle SB-008 checks |
| DR14.9 commands never block telemetry | D02 SB-009 (hanging reset with urgent SAFE STOP, routine frames during reset); Commands model I4; Lifecycle "urgent safety change visible while reset is pending" |
| DR14.10 request ids, outcomes, timeout, late acks, no retry | D02 SB-009 (rejected, timeout, late ack after timeout, late ack after reconnect, disconnect, unmount and adapter replacement); Commands model I6, I7 |
| DR14.11 reset as a lifecycle transition | D02 (ack after and before new-session telemetry); Unit reducer reset authorization; Scen reset test |
| DR14.12 availability policy | D02 (Recover during reset, reset during recovery, repeated reset, fault during reset, Recover while stale or unavailable); Commands model I5 and conflict check; Lifecycle "Recover and fault injection blocked", "Recovery blocked while stale" |
| A02-05 general decimation | Unit and Reg decimation tests; Gap browser check |
| A02-06 fixture labelling | Lifecycle "Harness is labelled as a TEST FIXTURE"; overlay visible in the d01/d02 harness screenshots |
| DR14.13 connection phases, CLOSED terminal (SB-010) | D03 SB-010 cases 1 to 10 and the scope-attribution test; Model I11 (reducer and provider); Lifecycle "D03 SB-010" checks (3) |
| DR14.14 ignored lifecycle events are inert | D03 `inert` assertions; Model I12 (full-state comparison in the reducer model, no settlement in the provider model) |
| DR14.15 one transition decision for reducer and commands (SB-011) | D03 SB-011 cases 1 to 10; Commands model I12; Lifecycle "D03 SB-011" checks (2) |
| DR14.16 command context | D03 "I13: without an authorized session every command is blocked"; Commands model I13 |
| DR14.17 adapter connection scopes | D03 "adapter scopes attribute late callbacks to their own connection"; Commands model old-scope callbacks |
| D03 mutations | Reopening a closed id fails 20 tests (4 D03, 12 reducer-model blocks, 4 provider-model blocks); settling on an unvalidated session event fails 6 (D03 SB-011 cases 1 and 9, 4 provider-model blocks) |

Manual checks for Codex: visual quality and hierarchy at 1920 px for the demo; the diamond markers; keyboard-only walkthrough (P06 will go deeper).
