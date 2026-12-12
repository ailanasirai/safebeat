"""Run the SafeBeat simulator in stand-in mode for QNX integration tests."""

import logging
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))

from simulator.app import run_from_config
from simulator.driver import RealTimePacer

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

if __name__ == "__main__":
    logging.basicConfig(level=logging.WARNING)
    logging.getLogger("simulator.velocity").setLevel(logging.ERROR)
    print("Simulator waiting for the supervisor on port 5000 (120 s max)")
    code = run_from_config(CONFIG, duration_s=120, pacer=RealTimePacer(10))
    print("Simulator exit code:", code)