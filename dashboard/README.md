# SafeBeat Dashboard

Monitoring dashboard for SafeBeat, a safety layer between an AI planner and a simulated assistive medical robot on QNX 8.0.

**Status:** P05, first working version. Runs entirely on **mock telemetry** from a deterministic scripted scenario player. No value shown is a measured QNX result. The telemetry contract is **provisional** (`schemaVersion: 0`).

Everything for the dashboard lives in this `dashboard/` folder. Run every command below from here. Specs and steering are in `../.kiro/specs/safebeat-dashboard/` and `../.kiro/steering/dashboard-*.md`.

## Requirements
- Node.js 20 or newer (tested with 24.11.1) and npm.
- No network access at runtime.

## Commands
```bash
npm ci                 # clean install from package-lock.json
npm run dev            # dev server on http://localhost:5173
npm run typecheck      # tsc strict
npm run lint           # eslint, zero warnings, layer-boundary rules
npm test               # vitest: unit, component, scenario, architecture
npm run build          # production build into dist/
npm run preview        # serve dist/
npm run check          # all four gates

# Real-browser acceptance (needs Chrome). Start preview first:
npx vite preview --port 4317 --strictPort
npm run acceptance:browser -- http://localhost:4317/ "C:\Program Files\Google\Chrome\Application\chrome.exe"
```
The browser run writes screenshots and `docs/screenshots/browser-acceptance.json`.

## Configuration (`.env.local`, see `.env.example`)
| Variable | Default | Meaning |
|---|---|---|
| `VITE_TELEMETRY_SOURCE` | `mock` | `mock` or `qnx` (`qnx` is a stub that reports "Source unavailable") |
| `VITE_MOCK_SEED` | `1` | Seed for the deterministic mock |
| `VITE_MOCK_TICK_MS` | `50` | Mock frame interval, 20 to 1000 ms |
| `VITE_QNX_BRIDGE_URL` | empty | Reserved for the future bridge |

## Demo sequence
1. Start: supervisor NORMAL, both loops near 10 ms.
2. **CPU overload (S2):** AI latency rises past the 50 ms validity window and the supervisor goes DEGRADED (R1). It stays DEGRADED and never reaches SAFE STOP. The SafeBeat loop holds about 10 ms. The naive loop period and deadline misses grow, and its arm drifts into the keep-out zone. Then **Clear faults**.
3. **AI delay 200 ms (S3):** the supervisor goes DEGRADED (R1), then SAFE STOP after 2 s of late commands. Next **Clear faults**, then **Recover**: RECOVER for 1.5 s, then NORMAL.
4. **AI process termination (S4):** SAFE STOP (R5) at the 100 ms heartbeat timeout. The naive control loop goes down with the AI. Press **Recover** to restart the AI.
5. **Reset scenario:** restores the initial deterministic state. When a fault is active it asks for confirmation first.

## Architecture
`ui -> state -> transport -> simulation -> domain`. ESLint and `tests/architecture` enforce this order.

- `src/domain`: provisional telemetry types, runtime guards (`parseFrame`), constants, geometry.
- `src/simulation`: the scripted mock player. It is **not** the supervisor and holds no real safety logic.
- `src/transport`: the `TelemetryAdapter` interface, `MockTelemetryAdapter`, and the `QnxTelemetryAdapter` stub. Only `createAdapter.ts` picks a concrete adapter.
- `src/state`: reducer, bounded buffers (600 samples, 200 events, 600 queued items), and a provider that flushes to React at 20 Hz or less.
- `src/ui`: presentational panels. They show the supervisor state that telemetry reports and never decide safety.

## Integration notes
Browsers cannot open raw TCP. The team's Python simulator speaks newline-delimited JSON over TCP (`t_ms, arm_x, arm_y, hr, spo2` in, `vx, vy` out). That is the simulator protocol, not the dashboard protocol. Real integration needs a bridge, for example WebSocket, in front of the QNX metrics logger. That adapter would map messages to `TelemetryFrame` and call `ingestFrame()`. The transport, schema, units, fault acknowledgement and recovery semantics are still open team decisions.

## Third-party licences (runtime)
React, React DOM, react-is (MIT), Recharts (MIT), Lucide React (ISC).
