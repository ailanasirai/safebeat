# safebeat

**SafeBeat** is a safety layer for an AI-assisted, simulated medical robot running on QNX 8.0. A small, trusted supervisor checks every AI movement command against a written safety contract and never waits for the AI. If the AI is late, unsafe or unavailable, the supervisor forces a safe state.

> **SafeBeat is a simulation prototype built for the QNX Global Hackathon 2026 (Robotics & Medical).** No real patient, robot or medical device is involved. It is not a medical device and makes no clinical, safety or certification claim. The monitoring dashboard's default mode shows **mock telemetry**; a separate recorded-replay mode shows recorded QNX VM logs and is labelled as such.

### Problem

Software and system faults in robotic medical systems are documented and reach patients. An AI planner adds a component whose response time varies and which can hang, crash or return an unsafe command. Near a patient, a correct command that arrives late is still a wrong command. Teams need a concrete, testable example of a non-AI safety function that protects AI-controlled equipment.

### Proposed solution

SafeBeat places a trusted supervisor between an untrusted AI planner and the robot:

- The supervisor runs a fixed 10 ms control cycle at high priority on QNX.
- Every AI command must arrive within its validity window and pass the safety rules. Otherwise the supervisor holds, clamps or stops.
- A naive design (AI and control loop together) and the SafeBeat design are run through the same fault scenarios and compared.

The timing values (10 ms control period, 50 ms AI command validity window) are initial parameters. They are tuned during development and will be reported as measured, not as guarantees.

### Architecture

```
 AI command source ──proposal (Connection P)──▶ ┌──────────────────────┐
 (planner / fault injector)                     │  QNX Supervisor (C)  │
                                                │  10 ms cycle, rules  │
 Python Simulator ──telemetry (Connection A)──▶ │  R1–R3 implemented   │
  (arm + vitals)  ◀─approved_command (Conn. A)─ └──────────┬───────────┘
                                                           │ metrics (format pending)
                                                           ▼
                                           host-side WebSocket bridge (approved, not built)
                                                           ▼
                                              Monitoring dashboard (browser)
                                              default mode: mock telemetry
```

**QNX supervisor** (`src/`, C, owner: Aila). The trusted core.
- `supervisor.c` runs the 10 ms timing loop.
- `safety.c` implements rules R1 (late command: stop), R2 (unsafe speed: clamp) and R3 (planned path through the keep-out zone: stop).
- `compare.c` replays the naive design against the SafeBeat design.
- `hello.c` is the first QNX proof program.

**Python simulator and fault injector** (`simulator/`, owner: Bilal). Standard library only.
- It moves a simulated arm only by Supervisor-approved Commands and streams telemetry: arm position, heart rate and SpO₂.
- It sends movement Proposals, including the R2 out-of-range, R3 keep-out path and R4 abnormal-vitals faults.
- See [Simulator](#simulator) and [docs/simulator-integration.md](docs/simulator-integration.md).

**Monitoring dashboard** (`dashboard/`, React + TypeScript, owner: Michael). Shows:
- supervisor state (NORMAL, DEGRADED, SAFE STOP, RECOVER);
- control-loop period against the 10 ms target, and AI response latency against the 50 ms validity window;
- a naive vs SafeBeat comparison;
- fault controls, the robot workspace, simulated vitals and the safety event log.

In its default mode it runs entirely on deterministic mock telemetry until the supervisor metrics format is confirmed. A separate recorded-replay mode plays back two recorded logs (see [Running the dashboard](#running-the-dashboard)). See [dashboard/README.md](dashboard/README.md).

### Repository structure

```
.
├── README.md                 this file
├── LICENSE                   MIT
├── src/                      QNX supervisor sources (C)
├── simulator/                Python simulator and fault injector
├── tests/                    simulator tests (unittest / pytest)
├── docs/
│   └── simulator-integration.md   connections, message schemas, timing, Supervisor contract
├── dashboard/                monitoring dashboard (self-contained npm project)
│   ├── src/  tests/  scripts/  docs/
│   └── README.md
└── .kiro/specs/              specifications for the simulator and the dashboard
```

### Prerequisites

| Component | Needs |
|---|---|
| Dashboard | Node.js 20 or newer and npm. The dev-only browser checks also need Node.js 22+ and Chrome or Chromium |
| Simulator | Python 3 (standard library only); `pytest` is optional for running its tests |
| Supervisor | QNX SDP 8.0 and a QNX 8.0 target such as a QEMU VM. *Setup details to be added by Aila* |

### Running the dashboard

```bash
cd dashboard
npm ci            # clean install from the lockfile
npm run dev       # development server, http://localhost:5173
npm run check     # typecheck, lint, tests, production build
npm run build     # production build into dashboard/dist
npm run preview   # serve the production build
```

The dashboard has two modes, chosen with the buttons at the top of the page:

- **Mock demo (simulated)**, the default: a persistent **MOCK TELEMETRY** banner. All values are scripted illustrations from a seeded mock, not QNX results.
- **Recorded QNX replay** (or open `http://localhost:5173/#replay`): replays `results/safebeat_naive.csv` and `results/safebeat_safe.csv` side by side. It shows the recorded arm position against the rectangular keep-out zone (x 0.30–0.50, y 0.20–0.40), the recorded verdict per cycle and the in-keep-out count, all read from the CSV files. It is labelled **RECORDED QNX VM REPLAY — NOT LIVE DATA**: one recorded run per controller on VMware, so results are indicative. Latency, vitals, AI timing and full supervisor state are not in the CSVs and are not shown.

Configuration, the demo sequence and the browser checks are described in [dashboard/README.md](dashboard/README.md).

### Running the simulator

See the [Simulator](#simulator) section below and [docs/simulator-integration.md](docs/simulator-integration.md#running-the-simulator). The simulator has no command-line interface yet. It is started from Python through `run_from_config()` with a fully specified configuration mapping. Hosts, ports and connection roles are not decided yet.

### QNX supervisor: build and run

> **Placeholder for Aila.** Add the QNX SDP 8.0 / QEMU target setup and the build and run commands for `supervisor.c`, `safety.c` and `compare.c`. Also add how the supervisor connects to the simulator on Connections A and P.

### Integration and message formats

**Agreed (team-confirmed, see [docs/simulator-integration.md](docs/simulator-integration.md)):**

| Connection | Message | Direction |
|---|---|---|
| A (arm link) | `telemetry` | Simulator → Supervisor |
| A (arm link) | `approved_command` | Supervisor → Simulator |
| P (proposal link) | `proposal` | AI command source → Supervisor |

- Messages are JSON Lines (protocol version 1). Every message has a `type` field.
- A Proposal is never applied to the arm. Only an `approved_command` moves it.
- Exact schemas, timing values and the Supervisor contract are in the integration note.

**Approved but not yet implemented:**
- **Bridge:** a host-side WebSocket bridge between the supervisor's metrics output and the dashboard. Browsers cannot read the TCP JSON Lines links directly.

**Still to agree before the dashboard can show real data:**
- **Metrics schema:** loop period, execution duration, AI latency, deadline misses, naive vs SafeBeat, and their publish rate.
- **Session handshake:** a bridge handshake that authorizes a telemetry session, with strictly increasing connection ids.
- **Fault commands:** how fault commands are acknowledged, and the timeout to use.
- **Units and geometry:** the keep-out geometry and units. `safety.c` uses a rectangle; the dashboard mock uses a circle.

The dashboard's provisional side of this contract is documented in `dashboard/src/domain/ordering.ts` and `dashboard/README.md`.

### Demo scenarios

| Scenario | Where it is produced | What should happen |
|---|---|---|
| S1 normal operation | Simulator nominal Proposals | Supervisor NORMAL; commands approved |
| S2 CPU flood | QNX / AI side (not the simulator) | Expected behavior, not the measured outcome: the supervisor loop keeps its period while the AI degrades. See [Results and Limitations](#results-and-limitations) for the measured S2 run |
| S3 AI delay (200 ms) | QNX / AI side | R1: late commands are not used; the arm holds, then stops |
| S4 AI killed | QNX / AI side | Safe stop, then recovery |
| R2 out-of-range command | Simulator fault injector | Supervisor clamps or rejects |
| R3 keep-out path | Simulator fault injector | Supervisor stops before the patient zone |
| R4 abnormal vitals | Simulator fault injector | Defined by the Supervisor contract |

The dashboard can already replay S1 to S4 with **mock** data for presentation (`cd dashboard && npm run dev`).

### Results and Limitations

#### Results

> **Indicative, not conclusive.** The normal-run and S2 figures are single runs on a QNX 8.0 VM running under VMware. The S3 and S4 figures are read from one recorded CSV per design in `results/`; the repository does not state the platform or the number of runs behind them, so they are not claimed to share the VMware setup. No run was repeated, so none of the figures is a statistic or a real-time guarantee.

| Scenario | Metric | Naive design | SafeBeat |
|---|---|---|---|
| Normal run (300 cycles) | Cycles inside the keep-out zone | 46 | 0 (the arm stopped before the zone) |
| S2 CPU flood (four busy loops) | Cycles inside the keep-out zone | 41 | 0 |
| S2 CPU flood (four busy loops) | Longest gap between cycles | 167 ms | approx. 44 ms |
| S3 AI delay (300 cycles) | Cycles inside the keep-out zone | 66 | 0 |
| S4 AI killed (300 cycles) | Cycles inside the keep-out zone | 80 | 0 |

**S2 CPU flood.** SafeBeat prevented keep-out entry (0 cycles, against 41 for the naive design) but did not consistently maintain the 10 ms period: its longest recorded gap between cycles was approximately 44 ms, against 167 ms for the naive design. Average decision time rose for both designs:

| Design | Normal run | Under the CPU flood |
|---|---|---|
| Naive | 0.136 ms | 8.76 ms |
| SafeBeat | 0.150 ms | 8.52 ms |

**S3 and S4 verdicts.** The recorded SafeBeat verdicts show the supervisor holding the arm instead of applying proposals. In S3 (AI delay), 223 of 300 cycles are V_HOLD_LATE. In S4 (AI killed), 158 of 300 cycles are V_HOLD_LOST and 1 is V_HOLD_LATE. The naive logs record verdict 0 (V_OK) in every cycle of both scenarios. For S3 and S4 only keep-out counts and verdict counts are reported here. Time to safe state and recovery are not reported, and the delay value used for S3 is not recorded in the CSV.

Dashboard figures and screenshots in the default mock mode are mock data and must not be read as measurements. The dashboard's replay mode displays the recorded CSV files in `results/` without changing them, but it reads only `safebeat_naive.csv` and `safebeat_safe.csv`.

#### Limitations

- **Simulation only:** no real patient, robot or medical device. Not a medical device. No clinical, safety or certification claim.
- **Not the certified product:** the prototype uses the free QNX SDP 8.0, not the safety-certified QNX OS for Safety.
- **Indicative VM timing:** the normal-run and S2 figures are single runs on a QNX 8.0 VM under VMware. VM timing is indicative, not a real-time guarantee, and is compared between designs rather than treated as absolute. The setup behind the S3 and S4 recordings is not stated in the repository.
- **Mock dashboard:** the dashboard's default mode uses mock telemetry. The WebSocket bridge and the real dashboard adapter are not implemented. Its recorded-replay mode is not live and currently reads only `safebeat_naive.csv` and `safebeat_safe.csv`; the latency, S2, S3 and S4 recordings are not replayed.
- **Initial parameters:** timing values, speed limits, keep-out geometry and vitals bands are initial placeholders, tunable and not team-approved clinical or safety limits.
- **Simulator start-up:** the simulator has no CLI or configuration file loader yet, and several simulator decisions are still pending (see the integration note).
- **ClockPeriod:** `ClockPeriod` is unsupported on this VM.
- **Equal priority in S2:** the supervisor and the CPU flood run at the same priority.
- **Latency scope:** latency is measured inside the supervisor, not as a network round trip.
- **Firewall:** VM-to-host TCP requires a firewall exception.
- **S3 and S4 coverage:** S3 (AI delay) and S4 (AI killed) report keep-out counts and recorded verdicts only. Time to safe state and recovery are not reported.

### License

MIT. See [LICENSE](LICENSE).

## Simulator

Host-side Python Simulator and Fault Injector (standard library only, in `simulator/`). It streams one Telemetry line per cycle on Connection A, applies only Supervisor-approved Commands received on Connection A, and sends movement Proposals on Connection P. Messages are JSON Lines (one JSON object per line, `\n`-terminated), and every message has a `type` field:

`{"type":"telemetry","t_ms":1234,"arm_x":0.12,"arm_y":0.4,"hr":72,"spo2":98}`

There is no command-line interface yet. The entry point is the Python function `run_from_config()` in `simulator/app.py`, which takes an already-parsed configuration mapping. Hosts, ports and connection roles must be supplied in that mapping; none is decided yet.

See [docs/simulator-integration.md](docs/simulator-integration.md) for the connections, message schemas, scenarios, timing values, Supervisor contract, `run_from_config()` arguments and pending decisions.

Run the tests:

```
python -m unittest discover
python -m pytest -q
```
