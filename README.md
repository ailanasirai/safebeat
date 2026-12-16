<div align="center">

![SafeBeat: QNX Safety Supervisor](docs/banner.png)

# SafeBeat

**A small trusted supervisor on QNX 8.0 that keeps a simulated medical robot arm safe when its AI planner is late, lost or unsafe.**

![License: MIT](https://img.shields.io/badge/license-MIT-green)
![QNX SDP 8.0](https://img.shields.io/badge/QNX-SDP%208.0-red)
![Supervisor: C](https://img.shields.io/badge/supervisor-C-blue)
![Tooling: Python](https://img.shields.io/badge/tooling-Python-yellow)
![Dashboard: React + TypeScript](https://img.shields.io/badge/dashboard-React%20%2B%20TypeScript-informational)

*Built for the QNX Global Hackathon 2026 (Robotics & Medical)*

</div>

> **SafeBeat is a simulation prototype.** No real patient, robot or medical device is involved. It is not a medical device and makes no clinical, safety or certification claim. All results are single recorded runs on a QNX 8.0 virtual machine (VMware) and are indicative only. The monitoring dashboard has a mock demo mode and a recorded-run replay mode, it is not connected to live QNX telemetry.

## Contents

1. [The idea in 30 seconds](#the-idea-in-30-seconds)
2. [Results at a glance](#results-at-a-glance)
3. [How it works](#how-it-works)
4. [Architecture](#architecture)
5. [Repository structure](#repository-structure)
6. [Build and run on QNX](#build-and-run-on-qnx)
7. [Demo scenarios](#demo-scenarios)
8. [Results](#results)
9. [Limitations](#limitations)
10. [Running the dashboard](#running-the-dashboard)
11. [Simulator](#simulator)
12. [Team and credits](#team-and-credits)
13. [License](#license)

## The idea in 30 seconds

**The problem.** Software faults in robotic medical systems are documented and can reach patients. An AI planner adds a component whose response time varies and which can hang, crash or return an unsafe command. Near a patient, a correct command that arrives late is still a wrong command.

**The idea.** Put a tiny, trusted, non-AI program between the AI and the arm. The AI can only *propose*. The supervisor checks every proposal against a written safety contract and is the **only** component that can move the arm. If the AI is late, unsafe or gone, the supervisor forces a safe state.

**The proof.** Every fault scenario was run twice under identical conditions: once with a **naive** controller that forwards whatever the AI says, and once with **SafeBeat**. The metric is how many of 300 control cycles the arm spent inside the keep-out zone.

**What makes it different.**
- A controlled naive vs SafeBeat comparison, not just a demo of one controller
- Four fault scenarios recorded cycle by cycle on QNX, with the raw CSV logs in the repository
- Honest limitations: single runs, VM timing, what is not implemented

## Results at a glance

Cycles spent inside the keep-out zone, out of 300 (lower is better):

| Scenario | Naive | SafeBeat |
|---|---|---|
| **S1** unsafe AI command | 46 | **0** |
| **S2** CPU flood on the QNX VM | 41 | **0** |
| **S3** AI delayed by 200 ms | 66 | **0** |
| **S4** AI process killed | 80 | **0** |

![S3 trajectory: naive enters the keep-out zone, SafeBeat holds the arm before it](docs/images/s3_trajectory.png)

*S3 (AI delayed by 200 ms). Orange: naive controller, it drives the arm into the red keep-out zone. Blue: SafeBeat, it holds the arm before the zone.*

These are single runs on a VMware virtual machine, so they are indicative, not proof of guaranteed safety. See [Results](#results) and [Limitations](#limitations).

## How it works

Every control cycle (nominal 10 ms period) the supervisor reads the latest arm telemetry and the newest AI proposal, applies the safety contract, sends one `approved_command` to the simulator and logs one CSV row.

```mermaid
flowchart TD
    A([Start of control cycle]) --> B[Read telemetry and newest AI proposal]
    B --> C{AI link closed?}
    C -- yes --> H1[R5: hold the arm still<br/>verdict 4]
    C -- no --> D{No proposal, or older than 50 ms?}
    D -- yes --> H2[R1: hold the arm still<br/>verdict 3]
    D -- no --> E{Speed above the 0.20 limit?}
    E -- yes --> F[R2: clamp the speed<br/>verdict 1]
    E -- no --> G
    F --> G{Path enters the keep-out zone<br/>within the next 6 cycles?}
    G -- yes --> S[R3: stop before the zone<br/>verdict 2]
    G -- no --> OK[Forward the command<br/>verdict 0 or 1]
    H1 --> O[Send approved_command and log one CSV row]
    H2 --> O
    S --> O
    OK --> O
```

### The safety contract

| Rule | Condition | Action | Verdict code |
|---|---|---|---|
| **R1** late command | no proposal, or proposal older than 50 ms on the supervisor's own receive clock | hold the arm still | 3 `V_HOLD_LATE` |
| **R2** unsafe speed | command speed above 0.20 | clamp to the limit | 1 `V_CLAMPED` |
| **R3** keep-out zone | the next 6 cycles of this command would enter the zone (x 0.30 to 0.50, y 0.20 to 0.40) | stop before the zone | 2 `V_STOP_KEEPOUT` |
| **R5** AI lost | the AI connection is closed | hold the arm still | 4 `V_HOLD_LOST` |
| none | command is safe | forward it | 0 `V_OK` |

Only an `approved_command` moves the arm, and only for one cycle. A missing or stale approved command means the arm holds still. R4 (abnormal vitals) is defined in the simulator but **not implemented** in the supervisor.

The timing values (10 ms control period, 50 ms validity window) and the speed and zone parameters are nominal initial parameters, not verified or clinical limits.

### How the comparison works

- **Naive:** forwards the latest AI proposal unchanged. If the AI becomes late or disappears it keeps repeating the last proposal. It has no R1 to R5.
- **SafeBeat:** the supervisor above.
- Both use the same simulator, the same planner and the same fault, and log the same CSV columns.

## Architecture

![SafeBeat architecture](docs/images/architecture.png)

The message flow between the three processes (JSON Lines over TCP, see [docs/simulator-integration.md](docs/simulator-integration.md)):

```mermaid
sequenceDiagram
    participant P as AI planner (Python, host)
    participant S as QNX Supervisor (C, VM)
    participant A as Simulator (Python, host)
    P->>S: proposal (Connection P)
    A->>S: telemetry (Connection A)
    S->>S: check R5, R1, R2, R3
    S->>A: approved_command (Connection A)
    Note over A: the arm moves only on approved_command
    S->>S: write one CSV row
```

**QNX supervisor** (`src/`, C). The trusted core.
- `supervisor_main.c` is the supervisor used for **all recorded results**: rules R1, R2, R3 and R5, naive and safe modes, planner mode, CSV logging.
- Earlier development programs also in `src/`: `supervisor.c` (timing loop), `safety.c` (rules R1 to R3), `compare.c` (naive vs SafeBeat replay), `hello.c` (first QNX proof program), plus small network test and fake-simulator helpers.
- `planner.py` is the external AI planner with fault flags (`--delay-ms`, `--exit-after-ms`). `run_sim.py` starts the simulator for the recorded runs.

**Python simulator and fault injector** (`simulator/`). Standard library only.
- It moves a simulated arm only by supervisor-approved commands and streams telemetry: arm position, heart rate and SpO2.
- It can send movement proposals including the R2 out-of-range and R3 keep-out path faults. See [Simulator](#simulator).

**Monitoring dashboard** (`dashboard/`, React and TypeScript). It has two modes, a mock demo driven by deterministic mock telemetry, and a replay of recorded QNX runs read from `results/`. It is not connected to live QNX telemetry. See [Running the dashboard](#running-the-dashboard).

**Plot tool** (`tools/plot_supervisor_log.py`). Draws the arm trajectory and the keep-out cycle comparison from the CSV logs.

## Repository structure

```
.
├── README.md
├── LICENSE                        MIT
├── src/                           QNX supervisor (C), planner and simulator runner (Python)
│   ├── supervisor_main.c          supervisor used for all recorded results
│   ├── planner.py                 external AI planner with fault flags
│   └── run_sim.py                 simulator runner
├── simulator/                     Python simulator and fault injector
├── tools/                         plot_supervisor_log.py (graphs from the CSV logs)
├── tests/                         simulator and plot tool tests
├── results/                       recorded per-cycle CSV logs from the QNX VM runs
├── docs/
│   ├── banner.png
│   ├── images/                    architecture diagram and S1 to S4 graphs
│   └── simulator-integration.md   connections, message schemas, timing, supervisor contract
├── dashboard/                     monitoring dashboard (self-contained npm project)
└── .kiro/specs/                   specifications for the simulator and the dashboard
```

## Build and run on QNX

**Prerequisites**

| Component | Needs |
|---|---|
| Supervisor | QNX SDP 8.0 and a QNX 8.0 target. The recorded results used a QNX 8.0 x86_64 VM in VMware Workstation |
| Simulator and planner | Python 3 (standard library only) |
| Plot tool | Python 3 with `matplotlib` (`pip install -r tools/requirements.txt`) |
| Dashboard | Node.js 20 or newer and npm |

Setup used: QNX SDP 8.0 (`C:\qnx800`) on a Windows host, QNX 8.0 x86_64 VM in VMware Workstation, Python 3 on the host. The supervisor host IP `192.168.40.1` is hard-coded in `src/supervisor_main.c`, change it if your VM network is different.

**1. Build the supervisor (Windows cmd)**

```bat
C:\qnx800\qnxsdp-env.bat
cd src
qcc -V gcc_ntox86_64 supervisor_main.c -o supervisor_main -lsocket -lm
```

**2. Copy it to the VM (one line)**

```sh
scp -O -o Ciphers=aes128-ctr -o MACs=hmac-sha2-256 supervisor_main root@<VM_IP>:/tmp/supervisor_main
```

**3. Start the simulator and planner on the host (two terminals, in `src`)**

```sh
python run_sim.py --no-d5-patch --external
python planner.py
```

**4. Run the supervisor on the VM (safe or naive, 300 cycles, with planner)**

```sh
/tmp/supervisor_main safe 300 planner
/tmp/supervisor_main naive 300 planner
```

The CSV log is written to `/tmp/safebeat_<mode>.csv`. Copy it back with `scp`. The simulator exits when the supervisor disconnects, so start it again before each run.

**Fault scenarios**

| Scenario | How |
|---|---|
| S2 CPU flood on the VM | `for i in 1 2 3 4; do (while true; do :; done) & done`, run the supervisor, then `kill %1 %2 %3 %4` |
| S3 slow AI | `python planner.py --delay-ms 200` |
| S4 AI killed | `python planner.py --exit-after-ms 1500` |

Note: the host firewall must allow the VM to reach ports 5000 and 5001. We turned the Windows firewall off only during the tests and back on afterwards.

**Plot a comparison**

```sh
python tools/plot_supervisor_log.py --naive results/s3_naive.csv --safe results/s3_safe.csv --output-dir output/s3
```

### CSV log columns

`cycle, t_ms, arm_x, arm_y, in_keepout, verdict, vx_sent, vy_sent, decision_us, period_us, prop_seq, prop_age_us`

`decision_us` is the time the supervisor spent deciding inside one cycle. `period_us` is the recorded time between consecutive cycles.

## Demo scenarios

| Scenario | What is injected | What SafeBeat does |
|---|---|---|
| **S1** unsafe AI command | the supervisor's built-in demo proposal: speed 0.5, above the 0.20 limit, heading into the keep-out zone | R2 clamps the speed, R3 stops before the zone |
| **S2** CPU flood | four busy loops inside the QNX VM | keeps the arm out of the zone while the CPU is loaded |
| **S3** AI delay | `planner.py --delay-ms 200` | R1: late commands are not used, the arm holds (verdict 3) |
| **S4** AI killed | `planner.py --exit-after-ms 1500` | R5: AI link lost, the arm holds (verdict 4) |

The dashboard's mock demo mode also plays S1 to S4 with **mock** data for presentation (`cd dashboard && npm run dev`). Those values are not measurements.

## Results

**Experimental setup.** Each scenario was recorded once per controller (naive and SafeBeat) on QNX 8.0 running inside a VMware virtual machine. Each run logged 300 control cycles to a CSV file in `results/`. These are single runs, so the results are indicative only.

**Cycles inside the keep-out zone** (count of cycles with `in_keepout = 1`, out of 300):

| Scenario | Naive | SafeBeat |
|---|---|---|
| S1 unsafe AI command | 46/300 | 0/300 |
| S2 CPU flood | 41/300 | 0/300 |
| S3 AI delay (200 ms) | 66/300 | 0/300 |
| S4 AI killed (1500 ms) | 80/300 | 0/300 |

### Trajectories: naive vs SafeBeat

| S1 unsafe AI command | S2 CPU flood |
|---|---|
| ![S1 trajectory](docs/images/s1_trajectory.png) | ![S2 trajectory](docs/images/s2_trajectory.png) |

| S3 AI delay (200 ms) | S4 AI killed (1500 ms) |
|---|---|
| ![S3 trajectory](docs/images/s3_trajectory.png) | ![S4 trajectory](docs/images/s4_trajectory.png) |

### Cycles inside the keep-out zone

| S1 | S2 |
|---|---|
| ![S1 keep-out cycles](docs/images/s1_keepout.png) | ![S2 keep-out cycles](docs/images/s2_keepout.png) |

| S3 | S4 |
|---|---|
| ![S3 keep-out cycles](docs/images/s3_keepout.png) | ![S4 keep-out cycles](docs/images/s4_keepout.png) |

### Timing

Mean of `decision_us` and maximum of `period_us`, converted to ms:

| Scenario | Naive mean decision | SafeBeat mean decision | Naive max period | SafeBeat max period |
|---|---|---|---|---|
| S1 | 0.136 | 0.150 | 22.742 | 25.953 |
| S2 | 8.761 | 8.520 | 167.295 | 43.760 |
| S3 | 0.206 | 0.218 | 23.184 | 69.302 |
| S4 | 0.191 | 0.233 | 21.328 | 23.881 |

Decision time is the time the supervisor spent deciding on a command within one cycle, measured inside the supervisor. It is **not** end-to-end network latency.

### Interpretation

- In every scenario the naive design drove the arm into the keep-out zone, and SafeBeat recorded 0 keep-out cycles. This is an experimental observation from one run per scenario, **not proof of guaranteed safety**.
- SafeBeat did not consistently meet the nominal 10 ms control period. Its maximum recorded period ranged from 23.881 ms (S4) to 69.302 ms (S3). The naive design also exceeded 10 ms in every scenario.
- Under the S2 CPU flood, SafeBeat kept the arm out of the keep-out zone (0/300) but did not consistently hold the nominal 10 ms period. Mean decision time increased for both designs: naive from 0.136 ms (S1) to 8.761 ms, SafeBeat from 0.150 ms (S1) to 8.520 ms. The naive design's maximum period reached 167.295 ms, against 43.760 ms for SafeBeat.
- In S3 and S4 the SafeBeat logs show the supervisor holding the arm instead of applying late or missing AI commands. In S3, 223 of 300 cycles have verdict 3 (`V_HOLD_LATE`). In S4, 158 cycles have verdict 4 (`V_HOLD_LOST`) and 1 has verdict 3. The naive logs record verdict 0 (`V_OK`) in every cycle.

### Source data

| Scenario | Naive | SafeBeat |
|---|---|---|
| S1 | [results/latency_naive.csv](results/latency_naive.csv) | [results/latency_safe.csv](results/latency_safe.csv) |
| S2 | [results/s2_naive.csv](results/s2_naive.csv) | [results/s2_safe.csv](results/s2_safe.csv) |
| S3 | [results/s3_naive.csv](results/s3_naive.csv) | [results/s3_safe.csv](results/s3_safe.csv) |
| S4 | [results/s4_naive.csv](results/s4_naive.csv) | [results/s4_safe.csv](results/s4_safe.csv) |

## Limitations

What is **not** done or **not** proven:

- **VM timing:** all runs used QNX 8.0 inside VMware. Timing is indicative and is not a real-time guarantee. The 10 ms period is a target, not a guarantee.
- **Single runs:** each scenario was recorded once per design. Repeated statistical experiments were not completed.
- **R1 and pipelined delay:** lateness is measured on the supervisor's own receive clock because proposals carry no timestamp. R1 cannot detect a pipelined delay where old content keeps arriving every 10 ms. Our S3 delays the planner sequentially.
- **Not implemented:** R4 (abnormal vitals) in the supervisor, and a telemetry freshness check.
- **Naive model:** the naive controller is modelled as repeating its last proposal, it is a baseline we defined.
- **Equal priority in S2:** the supervisor and the CPU flood ran at the same priority.
- **ClockPeriod:** `ClockPeriod` is not supported on this VM, so the system tick could not be made finer.
- **Transport:** supervisor, simulator and planner talk over TCP sockets. QNX native message passing was not used.
- **Latency scope:** decision latency is measured inside the supervisor, not as a network round trip.
- **Firewall:** VM-to-host TCP communication requires a firewall exception.
- **Dashboard replay:** the dashboard replays recorded runs and is not connected to live QNX telemetry. It replays the original normal-run CSV pair (`results/safebeat_naive.csv` and `results/safebeat_safe.csv`) and the S3 and S4 pairs (`results/s3_*.csv` and `results/s4_*.csv`). It does not replay the S1 and S2 files. The WebSocket bridge and live dashboard adapter are not implemented.
- **Simulation only:** no real patients, robot or medical hardware are involved. SafeBeat is not a medical device and makes no certification or clinical safety claim. The prototype uses the free QNX SDP 8.0, not the safety-certified QNX OS for Safety.
- **Initial parameters:** timing values, speed limits, keep-out geometry and vitals bands are initial placeholders, tunable and not approved clinical or safety limits.

## Running the dashboard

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
- **Recorded QNX replay** (or open `http://localhost:5173/#replay`): replays one recorded pair at a time, naive and SafeBeat side by side. The default is the original pair `results/safebeat_naive.csv` and `results/safebeat_safe.csv`. Buttons under the page title switch to S3 (`#replay/s3`) or S4 (`#replay/s4`). It shows the recorded arm position against the rectangular keep-out zone, the recorded verdict per cycle (including the SafeBeat hold verdicts 3 and 4 in S3 and S4) and the in-keep-out count, all read from the CSV files. It is labelled **RECORDED QNX VM REPLAY: NOT LIVE DATA**. Latency, vitals, AI timing and full supervisor state are not shown. The original CSVs do not record them, and the S3 and S4 CSVs contain related columns (`decision_us`, `period_us`, `prop_seq`, `prop_age_us`) that replay does not read.

![Dashboard replay of a recorded QNX run (not live data)](dashboard/docs/screenshots/replay-recorded-qnx.png)

Configuration, the demo sequence and the browser checks are in [dashboard/README.md](dashboard/README.md).

## Simulator

Host-side Python simulator and fault injector (standard library only, in `simulator/`). It streams one telemetry line per cycle on Connection A, applies only supervisor-approved commands received on Connection A, and sends movement proposals on Connection P. Messages are JSON Lines (one JSON object per line), and every message has a `type` field:

```json
{"type":"telemetry","t_ms":1234,"arm_x":0.12,"arm_y":0.4,"hr":72,"spo2":98}
```

| Connection | Message | Direction |
|---|---|---|
| A (arm link) | `telemetry` | Simulator to Supervisor |
| A (arm link) | `approved_command` | Supervisor to Simulator |
| P (proposal link) | `proposal` | AI command source to Supervisor |

A proposal is never applied to the arm. Only an `approved_command` moves it.

There is no command-line interface yet. The entry point is `run_from_config()` in `simulator/app.py`. For the recorded QNX runs, `src/run_sim.py` supplies the configuration. See [docs/simulator-integration.md](docs/simulator-integration.md) for the connections, message schemas, timing values and the supervisor contract.

Run the tests:

```sh
python -m unittest discover
python -m pytest -q
```

<details>
<summary>Integration notes: what is agreed, what is not built yet</summary>

**Approved but not yet implemented:**
- **Bridge:** a host-side WebSocket bridge between the supervisor's metrics output and the dashboard. Browsers cannot read the TCP JSON Lines links directly. It is needed only for live telemetry. The recorded replay reads the CSV files and does not use it.

**Still to agree before the dashboard can show live data:**
- **Metrics schema:** loop period, execution duration, AI latency, deadline misses, naive vs SafeBeat, and their publish rate.
- **Session handshake:** a bridge handshake that authorizes a telemetry session, with strictly increasing connection ids.
- **Fault commands:** how fault commands are acknowledged, and the timeout to use.
- **Units and geometry:** the keep-out geometry and units. `safety.c` uses a rectangle, the dashboard mock uses a circle.

The dashboard's provisional side of this contract is documented in `dashboard/src/domain/ordering.ts` and `dashboard/README.md`.

</details>

## Team and credits

| Name | GitHub | Role |
|---|---|---|
| **Aila Nasir** | [@ailanasirai](https://github.com/ailanasirai) | C supervisor on QNX, QNX VM setup, fault injection runs, integration, demo video, submission |
| **Michael Olagoke Akinwumi** | [@9jaDevo](https://github.com/9jaDevo) | Monitoring dashboard, README, results verification |
| **Muhammad Bilal Hussain** | [@bilalwebs](https://github.com/bilalwebs) | Python simulator and fault injector, visualization tools, testing |

**AI assistance.** Claude (Anthropic) was used as an AI assistant. It helped draft parts of the supervisor code, the planner and simulator patches, command-line steps and documentation text. The team chose the design, set up the QNX 8.0 VM, compiled and ran everything on QNX, ran all fault injection tests, and checked every result against the recorded CSV logs.

## License

MIT. See [LICENSE](LICENSE).
