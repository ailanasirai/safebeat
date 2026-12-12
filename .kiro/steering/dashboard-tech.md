---
inclusion: fileMatch
fileMatchPattern: "dashboard/**"
---

# SafeBeat Dashboard: Tech Steering

## Stack
React, Vite, TypeScript (strict), Tailwind CSS, Recharts, Lucide React, inline SVG for the robot view, and Vitest with React Testing Library and jsdom.

Pin exact versions (`dashboard/.npmrc` has `save-exact=true`) and commit the lockfile. Do not add dependencies beyond this list without stating the reason in the PR.

## TypeScript rules
- Use `strict: true` and `noUncheckedIndexedAccess: true`, and never `any`. At boundaries, use `unknown` plus type guards.
- Supervisor state, fault kind and event severity are string-literal unions with an exhaustive `switch` (`assertNever`).
- Telemetry types live only in `src/domain/`.
- Field names carry their time unit (`latencyMs`, `tMs`).

## Layering (presentation -> state -> transport -> simulation -> domain)
- **domain:** pure types and helpers. No React and no I/O.
- **simulation:** the deterministic scripted mock player. No React, no timers, no `Date.now()`, no `Math.random()`.
- **transport:** the `TelemetryAdapter` interface and its implementations. Transport owns timers and connections.
- **state:** subscribes to an adapter, holds bounded buffers and exposes hooks.
- **ui:** presentational components. Never import from simulation or a concrete adapter.

## Metric terminology (never merge under one label)
Control-loop period, execution duration, AI response latency, command age, jitter and deadline misses are separate fields with separate labels. The timing parameters (10 ms period, 50 ms validity window, 100 ms heartbeat timeout, 200 ms injected delay) are initial targets, not proven guarantees.

## Safety-logic boundary
The dashboard displays the supervisor state that telemetry reports. It never computes, overrides or decides supervisor state. The mock scenario player is a scripted demonstration replay, not a supervisor implementation.

## Integration contract
- The contract (`schemaVersion: 0`) is PROVISIONAL until the team agrees it.
- Inbound data is validated at the adapter boundary. Invalid frames are dropped and counted, never rendered.
- The browser cannot use raw TCP. The team's Python simulator speaks newline-delimited JSON over TCP (sensor frame `t_ms, arm_x, arm_y, hr, spo2`; command `vx, vy`). That is the simulator protocol, not the dashboard protocol. A bridge (for example WebSocket) is a team decision.
- Commands (inject fault, clear, recover, reset) go through `sendCommand`.

## Testing
- Unit tests cover simulation, guards, reducer and geometry. Component tests cover the panels. Scenario tests run the mock adapter with Vitest fake timers. Architecture tests check the layer boundaries.
- No test depends on wall-clock time or randomness.
- Gates: `npm ci`, `npm run typecheck`, `npm run lint`, `npm test` and `npm run build` must all pass.
- For the real browser, run `npm run acceptance:browser` against `vite preview`.

## Performance
- Cap UI updates at 20 Hz. Buffers are bounded at 600 samples, 200 events and 600 queued items. Charts render deferred, draw at most 300 points per series and run without animation.
- Respect `prefers-reduced-motion`.

## Accessibility and design
- WCAG AA contrast. Show state by colour, icon and text together. Controls are keyboard-operable with visible focus. The event log uses a polite live region; SAFE STOP alone uses an assertive one.
- Use a dark industrial theme with tokens in `tailwind.config.ts`.
- Test responsive layouts at 360, 768, 1280 and 1920 px.

## Git
- The shared repository is `ailanasirai/safebeat`. Dashboard work goes on the `michael/dashboard` branch, and changes reach `main` through pull requests.
- Never push to `main`, force-push, or rewrite pushed history. Use conventional commit messages.

## Prohibited
Real or implied measured QNX results, backend servers, databases, authentication, telemetry persistence, analytics, runtime network calls, and publishing private team planning material.
