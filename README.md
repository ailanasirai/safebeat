# safebeat

![SafeBeat — QNX Safety Supervisor](docs/banner.png)

**SafeBeat** is a safety layer for an AI-assisted, simulated medical robot running on QNX 8.0. A small, trusted supervisor checks every AI movement command against a written safety contract and never waits for the AI. If the AI is late, unsafe or unavailable, the supervisor forces a safe state.

> **SafeBeat is a simulation prototype built for the QNX Global Hackathon 2026 (Robotics & Medical).** No real patient, robot or medical device is involved. It is not a medical device and makes no clinical, safety or certification claim. Recorded QNX results are in [Results](#results). The monitoring dashboard has a mock demo mode and a recorded-run replay mode; it is not connected to live QNX telemetry.

### Problem

Software and system faults in robotic medical systems are documented and reach patients. An AI planner adds a component whose response time varies and which can hang, crash or return an unsafe command. Near a patient, a correct command that arrives late is still a wrong command. Teams need a concrete, testable example of a non-AI safety function that protects AI-controlled equipment.

### Proposed solution

SafeBeat places a trusted supervisor between an untrusted AI planner and the robot:

- The supervisor runs a control cycle with a nominal 10 ms period on QNX.
- Every AI command must arrive within its validity window and pass the safety rules. Otherwise the supervisor holds, clamps or stops.
- A naive design (AI and control loop together) and the SafeBeat design are run through the same fault scenarios and compared.

The timing values (10 ms control period, 50 ms AI command validity window) are nominal initial parameters, not verified guarantees. The recorded periods are reported in [Results](#results).

### Architecture

![SafeBeat architecture: the untrusted AI planner sends proposals on Connection P to the trusted QNX supervisor in a VMware VM, which applies R1, R2, R3 and R5 and sends approved commands to the Python simulator on Connection A; per-cycle CSV logs feed the plots and dashboard replay](docs/images/architecture.png)

The supervisor runs inside a QNX 8.0 VM in VMware. The planner and simulator run on the Windows host. The 10 ms cycle is a nominal target. The dashboard replays recorded CSV logs; a live WebSocket bridge is not built.

**Integrated implementation** (`src/` and `tools/`, owner: Aila unless noted). These files produced every recorded result in [Results](#results):
- `src/supervisor_main.c`: the final integrated QNX supervisor. It implements R1 (late proposal: hold), R2 (unsafe speed: clamp), R3 (path into the keep-out zone: stop) and R5 (AI lost: hold). It runs in naive or SafeBeat mode and logs every cycle to CSV.
- `src/run_sim.py`: host-side launcher for the simulator. It configures Connection A (port 5000) and Connection P (port 5001); with `--external`, proposals come from `src/planner.py`.
- `src/planner.py`: the external AI planner. It sends one proposal per cycle on port 5001 and can delay its proposals (`--delay-ms`, S3) or exit after a set time (`--exit-after-ms`, S4).
- `tools/plot_supervisor_log.py` (owner: Bilal): plots recorded supervisor CSV logs, naive vs SafeBeat.

Earlier prototypes and test helpers, kept for reference and not used for the recorded results:
- `src/supervisor.c`: timing-loop prototype.
- `src/safety.c`: safety contract prototype.
- `src/compare.c`: naive vs SafeBeat comparison prototype.
- `src/supervisor_net.c`: first networked supervisor prototype (R2 and R3 only, fixed demo proposal, no CSV log).
- `src/nettest.c` and `src/fakesim.py`: VM-to-host TCP connection test and a fake simulator listening on port 5000.
- `src/hello.c`: the first QNX proof program.

**Python simulator and fault injector** (`simulator/`, owner: Bilal). Standard library only.
- It moves a simulated arm only by Supervisor-approved Commands and streams telemetry: arm position, heart rate and SpO₂.
- It sends movement Proposals, including the R2 out-of-range, R3 keep-out path and R4 abnormal-vitals faults.
- See [Simulator](#simulator) and [docs/simulator-integration.md](docs/simulator-integration.md).

**Monitoring dashboard** (`dashboard/`, React + TypeScript, owner: Michael). Shows:
- supervisor state (NORMAL, DEGRADED, SAFE STOP, RECOVER);
- control-loop period against the 10 ms target, and AI response latency against the 50 ms validity window;
- a naive vs SafeBeat comparison;
- fault controls, the robot workspace, simulated vitals and the safety event log.

It has two modes: a mock demo driven by deterministic mock telemetry, and a replay of recorded QNX runs read from `results/`. It is not connected to live QNX telemetry. See [Running the dashboard](#running-the-dashboard) and [dashboard/README.md](dashboard/README.md).

### Repository structure

```
.
├── README.md                 this file
├── LICENSE                   MIT
├── src/                      QNX supervisor (C), simulator launcher and planner (Python)
├── tools/                    recorded CSV plotting tool
├── simulator/                Python simulator and fault injector
├── tests/                    simulator tests (unittest / pytest)
├── results/                  recorded per-cycle CSV logs from the QNX VM runs
├── docs/
│   ├── images/               architecture diagram and S1–S4 result graphs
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
| Supervisor | QNX SDP 8.0 and a QNX 8.0 target. The recorded results used a QNX 8.0 VM in VMware. See [Build and run on QNX](#build-and-run-on-qnx) |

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

See the [Simulator](#simulator) section below and [docs/simulator-integration.md](docs/simulator-integration.md#running-the-simulator). The simulator has no command-line interface yet. It is started from Python through `run_from_config()` with a fully specified configuration mapping. For the recorded QNX runs, `src/run_sim.py` supplies that mapping; see [Build and run on QNX](#build-and-run-on-qnx).

### Build and run on QNX

Setup used: QNX SDP 8.0 (`C:\qnx800`) on a Windows host, QNX 8.0 x86_64 VM in VMware Workstation, Python 3 on the host. The supervisor host IP `192.168.40.1` is hard-coded in `src/supervisor_main.c`, change it if your VM network is different.

1. Build the supervisor (Windows cmd)

```bat
C:\qnx800\qnxsdp-env.bat
cd src
qcc -V gcc_ntox86_64 supervisor_main.c -o supervisor_main -lsocket -lm
```

2. Copy it to the VM (one line)

```sh
scp -O -o Ciphers=aes128-ctr -o MACs=hmac-sha2-256 supervisor_main root@<VM_IP>:/tmp/supervisor_main
```

3. Start the simulator and planner on the host (two terminals, in `src`)

```sh
python run_sim.py --no-d5-patch --external
python planner.py
```

4. Run the supervisor on the VM (safe or naive, 300 cycles, with planner)

```sh
/tmp/supervisor_main safe 300 planner
/tmp/supervisor_main naive 300 planner
```

The CSV log is written to `/tmp/safebeat_<mode>.csv`. Copy it back with `scp`.

**Fault scenarios**

S2 CPU flood on the VM: `for i in 1 2 3 4; do (while true; do :; done) & done`, run the supervisor, then `kill %1 %2 %3 %4`

S3 slow AI: `python planner.py --delay-ms 200`

S4 AI killed: `python planner.py --exit-after-ms 1500`

Note: the host firewall must allow the VM to reach ports 5000 and 5001. We turned the Windows firewall off only during the tests and back on afterwards.

**Plot a comparison**

Install Matplotlib first:

```sh
python -m pip install -r tools/requirements.txt
python tools/plot_supervisor_log.py --naive results/s3_naive.csv --safe results/s3_safe.csv --output-dir output/s3
```

### Integration and message formats

**Agreed (team-confirmed, see [docs/simulator-integration.md](docs/simulator-integration.md)):**

| Connection | Message | Direction |
|---|---|---|
| A (arm link) | `telemetry` | Simulator → Supervisor |
| A (arm link) | `approved_command` | Supervisor → Simulator |
| P (proposal link) | `proposal` | AI command source → Supervisor |

- In the recorded setup, Connection A uses port 5000 and Connection P uses port 5001 (see [Build and run on QNX](#build-and-run-on-qnx)).
- Messages are JSON Lines (protocol version 1). Every message has a `type` field.
- A Proposal is never applied to the arm. Only an `approved_command` moves it.
- Exact schemas, timing values and the Supervisor contract are in the integration note.

**Approved but not yet implemented:**
- **Bridge:** a host-side WebSocket bridge between the supervisor's metrics output and the dashboard. Browsers cannot read the TCP JSON Lines links directly. The bridge is needed only for live telemetry; the recorded replay reads the CSV files and does not use it.
- **R4 and telemetry freshness:** the integrated supervisor does not yet enforce R4 (abnormal vitals) or check telemetry freshness. See [Limitations](#limitations).

**Still to agree before the dashboard can show live data:**
- **Metrics schema:** loop period, execution duration, AI latency, deadline misses, naive vs SafeBeat, and their publish rate.
- **Session handshake:** a bridge handshake that authorizes a telemetry session, with strictly increasing connection ids.
- **Fault commands:** how fault commands are acknowledged, and the timeout to use.
- **Units and geometry:** the keep-out geometry and units. The supervisor (`supervisor_main.c`) uses a rectangle; the dashboard mock uses a circle.

The dashboard's provisional side of this contract is documented in `dashboard/src/domain/ordering.ts` and `dashboard/README.md`.

### Demo scenarios

| Scenario | Where it is produced | What should happen |
|---|---|---|
| S1 normal operation | Simulator nominal Proposals | Supervisor NORMAL; commands approved |
| S2 CPU flood | QNX / AI side (not the simulator) | Supervisor keeps the arm out of the keep-out zone while the CPU is loaded |
| S3 AI delay (200 ms) | QNX / AI side | R1: late commands are not used; the arm holds, then stops |
| S4 AI killed (1500 ms) | QNX / AI side | Safe stop, then recovery |
| R2 out-of-range command | Simulator fault injector | Supervisor clamps or rejects |
| R3 keep-out path | Simulator fault injector | Supervisor stops before the patient zone |
| R4 abnormal vitals | Simulator fault injector | Defined by the Supervisor contract; not yet enforced by the integrated supervisor |

The measured outcomes of S1 to S4 are in [Results](#results). The dashboard's mock demo mode also plays S1 to S4 with **mock** data for presentation (`cd dashboard && npm run dev`); those values are not measurements.

### Results

**Experimental setup.** Each scenario was recorded once per controller (naive and SafeBeat) on QNX 8.0 running inside a VMware virtual machine. Each run logged 300 control cycles to a CSV file in `results/`. In S2 the CPU flood was four busy loops running inside the VM. In S3 the AI commands were delayed by 200 ms. In S4 the AI was killed (1500 ms). These are single runs, so the results are indicative only.

**Cycles inside the keep-out zone** (count of cycles with `in_keepout = 1`, out of 300):

| Scenario | Naive | SafeBeat |
|---|---|---|
| S1 normal operation | 46/300 | 0/300 |
| S2 CPU flood | 41/300 | 0/300 |
| S3 AI delay (200 ms) | 66/300 | 0/300 |
| S4 AI killed (1500 ms) | 80/300 | 0/300 |

**Timing** (ms; mean of `decision_us` and maximum of `period_us`, converted from µs):

| Scenario | Naive mean decision | SafeBeat mean decision | Naive max period | SafeBeat max period |
|---|---|---|---|---|
| S1 | 0.136 | 0.150 | 22.742 | 25.953 |
| S2 | 8.761 | 8.520 | 167.295 | 43.760 |
| S3 | 0.206 | 0.218 | 23.184 | 69.302 |
| S4 | 0.191 | 0.233 | 21.328 | 23.881 |

Decision time is the time the supervisor spent deciding on a command within one cycle, measured inside the supervisor. It is not end-to-end network latency. Period is the recorded time between consecutive cycles.

**Interpretation.**
- In every scenario the naive design drove the arm into the keep-out zone, and SafeBeat recorded 0 keep-out cycles. This is an experimental observation from one run per scenario, not proof of guaranteed safety.
- SafeBeat did not consistently meet the nominal 10 ms control period. Its maximum recorded period ranged from 23.881 ms (S4) to 69.302 ms (S3). The naive design also exceeded 10 ms in every scenario.
- Under the S2 CPU flood, SafeBeat kept the arm out of the keep-out zone (0/300) but did not consistently hold the nominal 10 ms period. Mean decision time increased for both designs: naive from 0.136 ms (S1) to 8.761 ms, SafeBeat from 0.150 ms (S1) to 8.520 ms. The naive design's maximum period reached 167.295 ms, against 43.760 ms for SafeBeat.
- In S3 and S4, the SafeBeat logs show the supervisor holding the arm instead of applying late or missing AI commands. In S3, 223 of 300 cycles have verdict 3 (`V_HOLD_LATE`). In S4, 158 cycles have verdict 4 (`V_HOLD_LOST`) and 1 has verdict 3. The naive logs record verdict 0 (`V_OK`) in every cycle.

**Source data:**

| Scenario | Naive | SafeBeat |
|---|---|---|
| S1 | [results/latency_naive.csv](results/latency_naive.csv) | [results/latency_safe.csv](results/latency_safe.csv) |
| S2 | [results/s2_naive.csv](results/s2_naive.csv) | [results/s2_safe.csv](results/s2_safe.csv) |
| S3 | [results/s3_naive.csv](results/s3_naive.csv) | [results/s3_safe.csv](results/s3_safe.csv) |
| S4 | [results/s4_naive.csv](results/s4_naive.csv) | [results/s4_safe.csv](results/s4_safe.csv) |

**Recorded replay in the dashboard:**

![Dashboard replaying recorded QNX VM runs, naive vs SafeBeat](dashboard/docs/screenshots/replay-recorded-qnx.png)

*Recorded QNX VM replay, not live telemetry. The dashboard plays back the normal-run logs `results/safebeat_naive.csv` and `results/safebeat_safe.csv` side by side, showing the arm path against the keep-out zone and the recorded verdicts. The naive arm spent 46 of 300 cycles in the keep-out zone; the SafeBeat arm stopped before it at x 0.29 (0 of 300).*

**Scenario graphs.** Plots derived from the recorded QNX VM CSV logs in `results/`, not live telemetry. Each trajectory plot shows the recorded arm path for both designs against the keep-out zone (x 0.30–0.50, y 0.20–0.40). Each bar chart shows the cycles with `in_keepout = 1`.

**S1 normal operation** ([latency_naive.csv](results/latency_naive.csv), [latency_safe.csv](results/latency_safe.csv))

![S1 recorded arm trajectory, naive vs SafeBeat](docs/images/s1_trajectory.png)

![S1 cycles inside the keep-out zone: naive 46 of 300, SafeBeat 0 of 300](docs/images/s1_keepout.png)

*S1: the naive arm crossed the keep-out zone (46/300 cycles); SafeBeat stopped before it (0/300).*

**S2 CPU flood** ([s2_naive.csv](results/s2_naive.csv), [s2_safe.csv](results/s2_safe.csv))

![S2 recorded arm trajectory under CPU flood, naive vs SafeBeat](docs/images/s2_trajectory.png)

![S2 cycles inside the keep-out zone: naive 41 of 300, SafeBeat 0 of 300](docs/images/s2_keepout.png)

*S2: with four busy loops in the VM, naive 41/300 cycles in the keep-out zone, SafeBeat 0/300.*

**S3 AI delay (200 ms)** ([s3_naive.csv](results/s3_naive.csv), [s3_safe.csv](results/s3_safe.csv))

![S3 recorded arm trajectory with delayed AI proposals, naive vs SafeBeat](docs/images/s3_trajectory.png)

![S3 cycles inside the keep-out zone: naive 66 of 300, SafeBeat 0 of 300](docs/images/s3_keepout.png)

*S3: with proposals delayed by 200 ms, naive 66/300 cycles in the keep-out zone; SafeBeat held the arm (0/300).*

**S4 AI killed (1500 ms)** ([s4_naive.csv](results/s4_naive.csv), [s4_safe.csv](results/s4_safe.csv))

![S4 recorded arm trajectory after the AI planner exits, naive vs SafeBeat](docs/images/s4_trajectory.png)

![S4 cycles inside the keep-out zone: naive 80 of 300, SafeBeat 0 of 300](docs/images/s4_keepout.png)

*S4: with the planner killed after 1500 ms, naive 80/300 cycles in the keep-out zone; SafeBeat held the arm (0/300).*

Mock-mode dashboard figures and screenshots are mock data and must not be read as measurements. The dashboard's replay mode displays recorded CSV files from `results/` without changing them.

### Limitations

- **VM timing:** all runs used QNX 8.0 inside VMware. Timing is indicative and is not a real-time guarantee.
- **Single runs:** each scenario was recorded once per design. Repeated statistical experiments were not completed.
- **ClockPeriod:** `ClockPeriod` is not supported on this VM, so the system tick could not be made finer.
- **Equal priority in S2:** the supervisor and the CPU flood ran at the same priority.
- **Latency scope:** decision latency is measured inside the supervisor, not as a network round trip.
- **Firewall:** VM-to-host TCP communication requires a firewall exception.
- **Dashboard replay:** the dashboard replays recorded runs and is not connected to live QNX telemetry. It currently replays only the original normal-run CSV pair (`results/safebeat_naive.csv` and `results/safebeat_safe.csv`), not the S1 to S4 files above. The WebSocket bridge and live dashboard adapter are not implemented.
- **R4 not enforced:** the integrated supervisor (`src/supervisor_main.c`) does not check heart rate or SpO₂, so R4 (abnormal vitals) is not implemented.
- **No telemetry freshness check:** the integrated supervisor does not check how old the simulator's telemetry is. Only AI proposal age is checked (R1).
- **Simulation only:** no real patients, robot or medical hardware are involved.
- **No medical claims:** SafeBeat is not a medical device and makes no medical certification or clinical safety claim. The prototype uses the free QNX SDP 8.0, not the safety-certified QNX OS for Safety.
- **Initial parameters:** timing values, speed limits, keep-out geometry and vitals bands are initial placeholders, tunable and not team-approved clinical or safety limits.
- **Simulator start-up:** the simulator has no CLI or configuration file loader yet, and several simulator decisions are still pending (see the integration note).

### License

MIT. See [LICENSE](LICENSE).

## Simulator

Host-side Python Simulator and Fault Injector (standard library only, in `simulator/`). It streams one Telemetry line per cycle on Connection A, applies only Supervisor-approved Commands received on Connection A, and sends movement Proposals on Connection P. Messages are JSON Lines (one JSON object per line, `\n`-terminated), and every message has a `type` field:

`{"type":"telemetry","t_ms":1234,"arm_x":0.12,"arm_y":0.4,"hr":72,"spo2":98}`

There is no command-line interface yet. The entry point is the Python function `run_from_config()` in `simulator/app.py`, which takes an already-parsed configuration mapping. Hosts, ports and connection roles must be supplied in that mapping. The recorded QNX setup (`src/run_sim.py`) uses port 5000 for Connection A and port 5001 for Connection P.

See [docs/simulator-integration.md](docs/simulator-integration.md) for the connections, message schemas, scenarios, timing values, Supervisor contract, `run_from_config()` arguments and pending decisions.

Run the tests:

```
python -m unittest discover
python -m pytest -q
```
