# SafeBeat Dashboard

Monitoring dashboard for SafeBeat, a safety layer between an AI planner and a simulated assistive medical robot on QNX 8.0.

**Status:** P05 plus D01, D02 and D03 acceptance corrections. Runs entirely on **mock telemetry** from a deterministic scripted scenario player. No value shown is a measured QNX result. The telemetry contract is **provisional** (`schemaVersion: 0`).

Everything for the dashboard lives in this `dashboard/` folder. Run every command below from here. Specs and steering are in `../.kiro/specs/safebeat-dashboard/` and `../.kiro/steering/dashboard-*.md`.

## Requirements
- App: Node.js 20 or newer (tested with 24.11.1) and npm. No network access at runtime.
- Dev-only browser checks: Node.js 22 or newer (they use the global `WebSocket`) and Chrome or Chromium.

## Commands
```bash
npm ci                 # clean install from package-lock.json
npm run dev            # dev server on http://localhost:5173
npm run typecheck      # tsc strict
npm run lint           # eslint, zero warnings, layer-boundary rules
npm test               # vitest: unit, component, scenario, regression, architecture
npm run build          # production build into dist/
npm run preview        # serve dist/
npm run check          # all four gates
```

### Real-browser checks (dev only)
The browser is taken from the optional last argument, then `CHROME_PATH`, then common install paths on Windows, macOS and Linux.
```bash
npm run build && npx vite preview --port 4317 --strictPort
npm run acceptance:browser -- http://localhost:4317/        # full suite, screenshots, commit budget
node scripts/measure-commits.mjs http://localhost:4317/ 30   # React commits per second (N2)
node scripts/soak.mjs http://localhost:4317/ 10 soak.json    # long soak: commits, heap, nodes, caps

# SB-003 chart gaps (renders the real chart with synthetic gapped data):
npx vite build scripts/chart-harness --config vite.config.ts --outDir ../../.tmp-chart --emptyOutDir
node scripts/serve-static.mjs .tmp-chart 4324 & node scripts/chart-gap-check.mjs http://127.0.0.1:4324/

# SB-001/SB-002 ordering and telemetry health (scripted adapter, real Dashboard):
npx vite build scripts/health-harness --config vite.config.ts --outDir ../../.tmp-health --emptyOutDir
node scripts/serve-static.mjs .tmp-health 4326 & node scripts/health-check.mjs http://127.0.0.1:4326/
node scripts/lifecycle-check.mjs http://127.0.0.1:4326/        # D02: session, reconnect and command lifecycle

# Unavailable source (QNX stub build):
VITE_TELEMETRY_SOURCE=qnx npx vite build --outDir .tmp-qnx --emptyOutDir
node scripts/serve-static.mjs .tmp-qnx 4325 & node scripts/qnx-unavailable-check.mjs http://127.0.0.1:4325/
```
Results and screenshots go to `docs/screenshots/`.

## Configuration (`.env.local`, see `.env.example`)
| Variable | Default | Meaning |
|---|---|---|
| `VITE_TELEMETRY_SOURCE` | `mock` | `mock` or `qnx` (`qnx` is a stub that reports UNAVAILABLE) |
| `VITE_MOCK_SEED` | `1` | Seed for the deterministic mock |
| `VITE_MOCK_TICK_MS` | `50` | Mock frame interval, 20 to 1000 ms |
| `VITE_TELEMETRY_STALE_MS` | `500` | Freshness limit. With no accepted frame for longer than this, telemetry shows as STALE or INVALID (100 to 60000) |
| `VITE_QNX_BRIDGE_URL` | empty | Reserved for the future bridge |

## Telemetry health and ordering
- **Separate indicators:** the header shows the link status and telemetry health side by side. Health is LIVE, STALE, INVALID, NO DATA, DISCONNECTED or UNAVAILABLE, and it is separate from the supervisor state that telemetry reports.
- **When telemetry is not LIVE:** a banner states that values are last known and that the current supervisor state is unknown, with the age of the last valid frame. The supervisor card shows the state as "Last reported", and data panels are tagged LAST KNOWN.
- **No inferred state:** the dashboard never invents a supervisor state, including SAFE STOP. It only observes.
- **Frame ordering:** frames are ordered per `sessionId`. A duplicate, older or time-regressing frame is rejected and counted separately from malformed frames, so it never replaces a newer state. A new session id starts a new window. Reset retires the session. See `src/domain/ordering.ts`.

## Recorded QNX replay mode
Select **Recorded QNX replay** at the top of the page, or open `/#replay`. It replays one recorded pair at a time from the repository's `results/` folder, the single source of truth (no copies). Choose the scenario with the buttons under the page title, or open its link directly:

- **Baseline** (default, `/#replay`): `results/safebeat_naive.csv` (naive controller) and `results/safebeat_safe.csv` (SafeBeat)
- **S3 · slow AI** (`/#replay/s3`): `results/s3_naive.csv` and `results/s3_safe.csv`
- **S4 · AI killed** (`/#replay/s4`): `results/s4_naive.csv` and `results/s4_safe.csv`

An unknown scenario in the link falls back to the baseline. Required columns: `cycle,t_ms,arm_x,arm_y,in_keepout,verdict,vx_sent,vy_sent`, found by name. The S3 and S4 files also carry `decision_us`, `period_us`, `prop_seq` and `prop_age_us`; replay does not read or display them.

- **Loading:** Vite bundles every file as raw text (one lazy chunk per file, loaded when its scenario is selected), so they work in `npm run dev` and in the production build. The dev server is allowed to read `../results` only (`vite.config.ts`).
- **Validation:** each file is checked for required columns, numeric values, `in_keepout` 0/1, verdict 0 to 4, increasing cycle and non-decreasing `t_ms`. A load or parse failure is shown as an error; there is no fallback to mock data.
- **Display:** both arms are drawn on the same scale against the rectangular keep-out zone (x 0.30–0.50, y 0.20–0.40), with the path so far. Per run, the view shows the current cycle, the recorded verdict (0 = OK, 1 = Speed clamped, 2 = Stopped before the keep-out zone, 3 = Held: AI command late `V_HOLD_LATE`, 4 = Held: AI link lost `V_HOLD_LOST`), arm x/y, the original `t_ms`, the keep-out count so far and the final totals for the whole recording.
- **Counts:** keep-out counts come from the recorded `in_keepout` column, never from geometry. Every reached row is counted, including when several rows pass in one screen update. Seeking and Restart recompute them.
- **Playback:** Play, Pause, Restart, a timeline scrubber and speed 0.25× to 4×. Each run starts at its own first timestamp (elapsed 0) and plays at its recorded pace, including the irregular 20 ms and 50 ms gaps. Playback stops at the end and does not loop.
- **Honest labelling:** a banner reads **RECORDED QNX VM REPLAY — NOT LIVE DATA** and "One recorded run per controller on VMware. Results are indicative." Latency, vitals, AI response time, heartbeat and full supervisor state are not displayed. In the baseline CSVs they are not recorded and are listed as such; the S3 and S4 CSVs have related columns (`decision_us`, `period_us`, `prop_age_us`) that replay does not read, and the page says so. Nothing is filled with mock values. Switching scenario resets playback and the counts.
- **No commands:** fault and recovery controls are not shown, the mock adapter is not running, and playback never sends commands.

Smoke test (needs Chrome): `node scripts/replay-smoke.mjs http://localhost:5173/ replay.png`.

## Telemetry and command lifecycle (D02, provisional)
- **Authorization:** an adapter reports `connecting`, `connected`, `session` and `disconnected` lifecycle events with an increasing `connectionId`. Only a `session` event authorizes a producer session. A frame never authorizes itself, whatever session id it carries.
- **Connection phases (D03):** each connection id goes CONNECTING, OPEN, CLOSED, in that order only. CLOSED is terminal, so a delayed callback for a closed connection is ignored; a reconnection uses a higher id. Ignored lifecycle events have no effect except a diagnostic counter, and they never settle a command. Adapters attribute every callback to the connection that started it (`ConnectionScope`).
- **Freshness:** freshness belongs to the connection a frame arrived on. Reconnecting never makes old data LIVE.
- **Commands:** every command gets a request id and a 5 s acknowledgement timeout (`COMMAND_ACK_TIMEOUT_MS`). Its outcome is accepted, rejected, timed-out or unknown, and it is never retried. Late acknowledgements are ignored and logged.
- **No blocking:** commands never pause telemetry. Reset, recovery and clear exclude each other, and Recover needs a live, current SAFE STOP.
- **Not yet agreed:** the real QNX handshake that would emit `session` events needs team agreement. See `src/domain/ordering.ts` and `src/state/commandPolicy.ts`.

## Demo sequence
1. **Start:** supervisor NORMAL, both loops near 10 ms.
2. **CPU overload (S2):** AI latency rises past the 50 ms validity window and the supervisor goes DEGRADED (R1). It stays DEGRADED and never reaches SAFE STOP. The SafeBeat loop holds about 10 ms. The naive loop period and deadline misses grow, and its arm drifts into the keep-out zone. Then **Clear faults**.
3. **AI delay 200 ms (S3):** the supervisor goes DEGRADED (R1), then SAFE STOP after 2 s of late commands. Next **Clear faults**, then **Recover**: RECOVER for 1.5 s, then NORMAL.
4. **AI process termination (S4):** SAFE STOP (R5) at the 100 ms heartbeat timeout. The naive control loop goes down with the AI. **Recover** restarts SafeBeat's AI only. The naive controller has no supervisor and stays down until **Clear faults** or **Reset**.
5. **Reset scenario:** restores the initial deterministic state and starts a new telemetry session. When a fault is active it asks for confirmation first.

## Architecture
`ui -> state -> transport -> simulation -> domain`. ESLint and `tests/architecture` enforce this order.

- `src/domain`: provisional telemetry types, runtime guards (`parseFrame`), ordering policy, constants (timing display and UI budget rules), geometry, gap-preserving decimation.
- `src/simulation`: the scripted mock player. It is **not** the supervisor and holds no real safety logic.
- `src/transport`: the `TelemetryAdapter` interface, `MockTelemetryAdapter` (monotonic clock, bounded catch-up, stall warning), and the `QnxTelemetryAdapter` stub. Only `createAdapter.ts` picks a concrete adapter.
- `src/state`: reducer (ordering, health, bounded buffers of 600 samples, 200 events and 600 queued items) and a provider. The provider flushes routine telemetry at 10 Hz, refreshes charts at up to 4 Hz, and delivers safety-relevant changes immediately. Steady state stays at 20 React commits/s or fewer.
- `src/ui`: presentational panels. They show the supervisor state that telemetry reports and never decide safety.

## Integration notes
Browsers cannot open raw TCP. The team's Python simulator speaks newline-delimited JSON over TCP (`t_ms, arm_x, arm_y, hr, spo2` in, `vx, vy` out). That is the simulator protocol, not the dashboard protocol.

Real integration needs a bridge, for example WebSocket, in front of the QNX metrics logger. That adapter would map messages to `TelemetryFrame`, including a per-run `sessionId`, and call `ingestFrame()`. The transport, schema, units, fault acknowledgement and recovery semantics are still open team decisions.

## Third-party licences (runtime)
React, React DOM, react-is (MIT), Recharts (MIT), Lucide React (ISC).
