---
inclusion: fileMatch
fileMatchPattern: "dashboard/**"
---

# SafeBeat Dashboard: Product Steering

Applies only to work in `dashboard/`. Other parts of the repository belong to teammates and follow their own conventions.

## What SafeBeat is
SafeBeat is an independent safety layer for an AI-assisted simulated medical robot running on QNX 8.0. A trusted supervisor checks AI commands and intervenes when the AI is late, unsafe or unavailable.

Event: QNX Global Hackathon 2026, category Robotics & Medical.
Dashboard owner: Michael Akinwumi (GitHub 9jaDevo).

## Dashboard scope
- The monitoring dashboard and its visualizations.
- Dashboard documentation.

## Out of scope (owned by teammates, never implement here)
- The safety supervisor (QNX, C/C++).
- The AI planner and vitals detector.
- The robot and patient simulator (Python).
- Metrics logger, fault injector, backend, database, authentication.

## Users
- Hackathon judges watching a live demo.
- Teammates verifying integration.
- Presenters who must trigger faults reliably and reproducibly.

## Core story the UI must tell
1. The robot runs normally: supervisor NORMAL, both control loops near the 10 ms target.
2. A fault is injected: CPU overload, a 200 ms AI delay, or AI process termination.
3. The naive controller, which runs the AI and the control loop in one process, degrades and can enter the keep-out zone. The SafeBeat supervisor stays alive. CPU overload shows DEGRADED, not SAFE STOP. AI delay and AI termination end in SAFE STOP, followed by RECOVER.
4. The operator resets and recovers.

## Source of truth
The team's project documentation (v1.0, internal, not published in this repository). It defines safety-contract rules R1 to R5, the four supervisor states and scenarios S1 to S6. The parameters (10 ms period, 50 ms AI command validity window, 100 ms heartbeat timeout) are initial targets. SafeBeat is a simulation and not a medical device. It makes no clinical or certification claim.

## Product principles
- Honesty first. All data is mock until a real adapter is connected. A "MOCK TELEMETRY" label is always visible in mock mode. Never present invented numbers as measured QNX results.
- Glanceable safety state. Supervisor state is readable from across a room, shown by colour, text and icon together and never by colour alone.
- Reproducible. The same scenario and seed produce the same frames.
- Self-contained. Everything lives in `dashboard/`.

## Workflow
- Kiro implements features and fixes bugs. Codex independently reviews and accepts, and does not modify application code.
- Every phase has automated tests and a written definition of done.
- Specs must be approved before implementation starts.
