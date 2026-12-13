"""Run the SafeBeat simulator in stand-in mode for QNX integration tests."""

import logging
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))

from simulator import velocity
from simulator.app import run_from_config
from simulator.driver import RealTimePacer

# Decision D5 (several Commands in one cycle): on older simulator versions it
# raises MultipleCommandsError. By default we apply "latest wins" here and count
# how often it happens. Pass --no-d5-patch to test the simulator's own D5 fix.
SUPERSEDED = [0]
_original_submit = velocity.VelocitySelector.submit


def _submit_latest_wins(self, command):
    if self._pending is not None:
        self._pending = None
        SUPERSEDED[0] += 1
    _original_submit(self, command)


if "--no-d5-patch" not in sys.argv:
    velocity.VelocitySelector.submit = _submit_latest_wins

CONFIG = {
    "proposal_source": "stand_in",
    "loop": {"cycle_interval_ms": 10},
    "velocity": {"command_stale_timeout_cycles": 5},
    "arm": {"initial_position": [0.0, 0.3]},
    "vitals": {
        "seed": 1,
        "band": {"hr_min": 60, "hr_max": 90, "spo2_min": 95, "spo2_max": 99},
    },
    "connection_a": {
        "role": "listen",
        "host": "0.0.0.0",
        "port": 5000,
        "send_timeout_s": 0.5,
        "retry_interval_cycles": 10,
        "max_line_bytes": 4096,
        "on_disconnect": "exit",
    },
    "connection_p": {
        "role": "listen",
        "host": "0.0.0.0",
        "port": 5001,
        "send_timeout_s": 0.5,
        "retry_interval_cycles": 10,
        "on_disconnect": "none",
    },
    # One generator only: several at once need decision D21.
    "r2": {"start_cycle": 100, "duration_cycles": 1, "vx": 0.5, "vy": 0.0},
}

# External mode: a separate planner (src/planner.py) sends the proposals.
# The simulator opens no Connection P and rejects r2/r3 sections.
if "--external" in sys.argv:
    CONFIG["proposal_source"] = "external"
    CONFIG.pop("r2", None)
    CONFIG.pop("connection_p", None)

if __name__ == "__main__":
    logging.basicConfig(level=logging.WARNING)
    logging.getLogger("simulator.velocity").setLevel(logging.ERROR)
    print("Simulator waiting for the supervisor on port 5000 (600 s max)")
    code = run_from_config(CONFIG, duration_s=600, pacer=RealTimePacer(10))
    print("Simulator exit code:", code)
    print("Superseded commands (D5, latest wins):", SUPERSEDED[0])
