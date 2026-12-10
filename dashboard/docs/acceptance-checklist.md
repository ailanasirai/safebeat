# Acceptance checklist (P01 to P05)

This checklist maps each requirement in `.kiro/specs/safebeat-dashboard/requirements.md` to its evidence.

- **Unit** means `tests/unit/**`.
- **Comp** means `tests/component/panels.test.tsx`.
- **Scen** means `tests/scenarios/dashboard.test.tsx`, which runs the real mock adapter with fake timers.
- **Arch** means `tests/architecture/layers.test.ts`.
- **Browser** means `scripts/browser-acceptance.mjs` in headless Chrome. Its output is `docs/screenshots/browser-acceptance.json`.

| Req | Evidence |
|---|---|
| DR1.1 all panels present | Scen "starts NORMAL…" (panel order); Browser screenshots 01, 02 |
| DR1.2 connection status and source | Scen (Connected); Scen QNX stub (Source unavailable, qnx) |
| DR1.3 limitations footer | Comp "footer states limitations" |
| DR2.1 to DR2.2 loop-period graph with 10 ms reference | Comp LatencyCharts "labels the separate metrics" |
| DR2.3 AI latency graph with 50 ms reference, gaps on loss | Comp LatencyCharts; screenshot 06 (gap after termination) |
| DR2.4 diamond markers over target | Manual: screenshots 03, 04 |
| DR2.5 current, peak, over-reference count | Comp "shows current, peak and over-reference counts" |
| DR2.6 axis rescales to 200 ms, no animation, readable ticks | Unit `niceAxisMax`; Browser "Y-axis tick labels integer and unclipped" at 1920, 768, 390, 360 |
| DR2.7 targets from telemetry | Comp "uses timing targets from telemetry" |
| DR3.1 to DR3.3 reported state only, colour plus icon plus text | Comp SupervisorPanel; Arch (ui imports no simulation) |
| DR3.4 time in state, reason, rule, faults | Comp SupervisorPanel |
| DR3.5 assertive SAFE STOP announcement | Comp "announces SAFE STOP assertively"; Scen S3; Browser S3 |
| DR4.1 to DR4.5 naive vs SafeBeat, separate metrics | Comp ComparisonPanel |
| DR4.4 KEEP-OUT VIOLATION | Comp; Scen S2; Browser S2 |
| DR5.1 to DR5.3 three faults, aria-pressed, disabled states | Comp FaultControls; Browser clicks each fault |
| DR5.4 failures shown and logged | Scen "a rejected command is shown and logged" |
| DR5.5 determinism | Unit determinism tests; Scen "same seed renders the same values" |
| DR5.6 CPU overload never SAFE STOP | Unit S2 (30 s simulated); Scen S2 (10 s); Browser S2 (15 s real time) |
| DR6 vitals | Comp VitalsPanel; Unit vitals thresholds |
| DR7 robot workspace | Comp RobotView |
| DR8 event log, bounded, filter | Comp EventLog; Unit reducer bounds; Browser "Event log bounded" |
| DR9.1 to DR9.4 recover, clear, reset with confirmation | Comp RecoveryControls; Scen S3, S4, reset; Browser |
| DR10 mock labelling | Comp MockBanner; Scen (MOCK tags); Browser banner at every width and under faults |
| DR11 responsive, no horizontal overflow | Scen DOM order; Browser overflow checks at 1920, 1280, 768, 390, 360 |
| DR12.1 to DR12.4 adapter boundary, config, QNX stub | Unit adapters; Arch; Scen QNX stub |
| DR12.5 runtime validation and dropped-frame counting | Unit guards; Unit AdapterBase; Unit reducer dropped event |
| DR12.6 PROVISIONAL marker | Arch "contract is marked provisional" |
| N1 determinism | Unit and Scen determinism |
| N2 bounded timers and buffers | Unit adapter timer count; Scen "stops all timers on unmount"; Unit reducer bounds; Browser 600-sample cap and heap, node and listener stability |
| N4 no network | Arch (no fetch or WebSocket in src) |
| N5 gates | `npm run check` |
| N7 no dangerouslySetInnerHTML | Arch |

Manual checks for Codex: visual quality and hierarchy at 1920 px for the demo; the diamond markers; keyboard-only walkthrough (P06 will go deeper).
