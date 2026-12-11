# safebeat
## Simulator

Host-side Python Simulator and Fault Injector (standard library only, in `simulator/`). It streams one Telemetry line per cycle on Connection A, applies only Supervisor-approved Commands received on Connection A, and sends movement Proposals on Connection P. Messages are JSON Lines (one JSON object per line, `\n`-terminated), and every message has a `type` field:

`{"type":"telemetry","t_ms":1234,"arm_x":0.12,"arm_y":0.4,"hr":72,"spo2":98}`

There is no command-line interface yet. The entry point is the Python function `run_from_config()` in `simulator/app.py`, which takes an already-parsed configuration mapping. Hosts, ports and connection roles are supplied in that mapping. The team-confirmed setup: the Simulator listens on `0.0.0.0`, with Connection A on port 5000 and Connection P on port 5001, and the QNX Supervisor connects to it. Both ports remain configurable.

See [docs/simulator-integration.md](docs/simulator-integration.md) for the connections, message schemas, scenarios, timing values, Supervisor contract, `run_from_config()` arguments and pending decisions.

Run the tests:

```
python -m unittest discover
python -m pytest -q
```
