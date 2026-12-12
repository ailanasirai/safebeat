# SafeBeat Dashboard: Implementation Tasks

Status: P00 to P05 complete and handed to Codex for independent acceptance. P06 and later must wait for acceptance.

Rules: tests are written with the code. Typecheck, lint, test and build must pass. Work goes on branch `michael/dashboard` of `ailanasirai/safebeat` and reaches `main` through a pull request.

Commit note: P01 to P05 were implemented in one pass and committed per phase. The commits were then replayed onto the shared repository's `main`, leaving out private team planning material. Intermediate commits are not guaranteed to build alone. All gates are verified on the branch head.

## P00 Specification
- [x] Steering and specs, reconciled with the project documentation (see `reconciliation.md`).

## P01 Scaffold and tooling
- [x] 1.1 Local git, branch `michael/dashboard`, `.gitignore`.
- [x] 1.2 `dashboard/` with Vite 8, React 19, TS strict, Tailwind 3, Vitest 5, RTL, ESLint 10, `@/` alias, exact versions, lockfile.
- [x] 1.3 Layer-boundary lint rules, npm scripts (`check`, `acceptance:browser`).
- [x] 1.4 Tailwind tokens, base shell, MOCK banner.

## P02 Domain and mock simulation
- [x] 2.1 Types, constants, geometry, `parseFrame`/`parseEvent`, metrics helpers (`summarizeSeries`, `niceAxisMax`, `decimateMax`).
- [x] 2.2 Seeded PRNG, scenario player, arm path.
- [x] 2.3 Fault, recovery and reset behaviour. CPU overload never reaches SAFE STOP.

## P03 Transport and state
- [x] 3.1 `TelemetryAdapter`, `AdapterBase`, mock adapter (bounded catch-up keeps scenario time aligned with wall time), QNX stub, `createAdapter`, config.
- [x] 3.2 Bounded append helpers, reducer, provider (20 Hz flush), hooks.

## P04 Core panels
- [x] 4.1 Supervisor panel.
- [x] 4.2 Timing graphs: control-loop period (10 ms reference) and AI response latency (50 ms reference), with over-reference diamonds, downsampled to 300 points.
- [x] 4.3 Fault controls.
- [x] 4.4 Naive vs SafeBeat comparison.
- [x] 4.5 Recovery controls and event log.

## P05 Visualization, vitals, layout
- [x] 5.1 Robot workspace SVG.
- [x] 5.2 Vitals panel.
- [x] 5.3 Full layout, banner, header, footer, responsive stack.
- [x] 5.4 `dashboard/docs/acceptance-checklist.md`, real-browser acceptance script, screenshots.

## D01 Codex A01 defect remediation
- [x] SB-001 (P0) per-session frame ordering (`domain/ordering.ts`), `sessionId` in the contract, rejection counts and first-per-reason logging.
- [x] SB-002 (P0) telemetry health separate from link and state; freshness limit `VITE_TELEMETRY_STALE_MS`; historical display; no fabricated state.
- [x] SB-003 (P1) gap-preserving per-series decimation; production-browser gap harness.
- [x] SB-004 (P1) "Over N ms" strictly above target; marker tolerance stated; deadline misses distinguished.
- [x] SB-005 (P2) commit attribution; 10 Hz routine flush, charts at most 4 Hz, safety changes immediate; at most 20 commits/s measured.
- [x] SB-006 (P2) synchronous in-flight guard; coalesced identical failures.
- [x] Report items: 44 px filter targets, recovery hint, contrast tokens, monotonic mock clock with stall event, portable browser tooling, `tsconfig.json` whitespace, naive not restarted by SafeBeat recovery, keep-out label overlap.
- Done when: the regression tests fail on the A01 commit and pass now; gates, `npm ci`, the original browser checks and the D01 browser checks pass; the PR is updated.

## D02 Telemetry lifecycle and command concurrency (Codex A02)
- [x] 1 Specs: DR14 lifecycle requirements and invariants I1 to I10; design section 11.
- [x] 2 Adapter lifecycle events with connection ids; AdapterBase helpers; mock and QNX stub emit them.
- [x] 3 Authorization-based ordering (`domain/ordering.ts`): no implicit session acceptance, no retired cache.
- [x] 4 Reducer: lifecycle actions, connection-bound freshness, source check, session-boundary handling.
- [x] 5 Provider: binding tokens, monotonic receipt clock, command registry with request ids, timeouts, outcomes and synchronous availability policy; no telemetry hold.
- [x] 6 UI: availability reasons; Recover only on live SAFE STOP.
- [x] 7 Tests: mandatory SB-007/008/009 cases; seeded model-based reducer and provider tests.
- [x] 8 Browser lifecycle checks; harness labelled as a fixture; general decimation fix (A02-05).
- Done when: the mandatory tests pass, all invariants hold over every seeded sequence, gates, `npm ci`, `npm audit` and all browser checks pass, the soak stays at 20 commits/s or fewer, and the PR is updated.

## D03 Connection phases (Codex A03)
- [x] SB-010 explicit phases, terminal CLOSED, transition validation (`domain/ordering.ts`).
- [x] SB-011 provider settles commands only from the shared accepted decision; ignored events inert.
- [x] Command context requires OPEN connection and authorized session (I13).
- [x] Adapter connection scopes capture the originating id.
- [x] Regression tests for all 20 mandatory cases; models extended with I11 to I13; mutation checks.
- [x] Browser startup and resize checks wait for readiness and report it (A03 transient first-run failures).
- Done when: both A03 reproductions pass, both mutations are caught, all gates and browser checks pass, and the PR is updated.

## P06 and P07 (after Codex acceptance, not started)
- Hardening and accessibility pass.
- Integration contract doc, architecture doc, demo script.
- Third-party licence list.
- Adapter implementation guide, once the transport is agreed.

## Integration dependencies
Bridge and transport, metrics schema, coordinate units, fault acknowledgement, recovery semantics and repository layout. See the open questions in the requirements.
