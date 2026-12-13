"""Programmatic application layer: config mapping in, exit status out.

``run_from_config`` connects the existing pieces and adds nothing else:

  1. apply caller-supplied host, port and role overrides (4.2, 5.5) to a copy
     of the mapping
  2. ``load_config`` validates everything, overrides included
  3. log the startup warnings of 5.8 and 6A.11
  4. ``build_simulation`` and ``SimulationDriver.run``
  5. map the outcome to an exit status (5.11, 5.12)

There is no file loading (D7 is pending), no CLI parsing and no
``__main__``. Every value comes from the caller.

Exit statuses (5.11, 5.12). The spec requires "non-zero" without naming a value,
so every failure listed below returns ``EXIT_FAILURE`` (1):

  ========================================  ======
  cycle limit reached                       0
  duration reached                          0
  interrupt (KeyboardInterrupt)             0
  ConfigError (startup Config error)        1
  NonFiniteValueError (3.7)                 1
  ConnectionAExitRequested (4.9.a)          1
  ========================================  ======

The pending-decision exception ``ArbitrationPendingError`` (D21), and
``PolicyPendingError`` if a caller-injected freshness policy raises it, are not
listed in 5.12, so they propagate unchanged. Several Commands in one cycle are
not an error: the latest one wins (D5). Without an injected policy the D6
hold-still policy applies (see ``build_simulation``). The driver closes both
connections on every exit path before any exception leaves ``run``.
"""

from __future__ import annotations

import logging
import math
import time
from typing import Any, Callable, Mapping, Optional

from .config import ConfigError, SimulatorConfig, load_config
from .driver import ArbiterFactory, RealTimePacer, SimulationDriver, build_simulation
from .protocol import NonFiniteValueError
from .transport import ConnectionAExitRequested
from .velocity import FreshnessPolicy

log = logging.getLogger("simulator.app")

EXIT_OK = 0
EXIT_FAILURE = 1

_OVERRIDE_SECTIONS = ("connection_a", "connection_p")
_OVERRIDE_KEYS = frozenset({"host", "port", "role"})


def apply_overrides(mapping: Any, overrides: Optional[Mapping[str, Any]]) -> Any:
    """Return a copy of ``mapping`` with the given host, port and role overrides applied.

    ``overrides`` looks like ``{"connection_a": {"port": 5001}, "connection_p": {"role": "connect"}}``.
    Only the keys given are changed. Values are not checked here: ``load_config``
    validates them like any other value. An override never creates a section, so
    a ``connection_p`` override cannot enable Connection P in external mode.
    The input mapping is not modified.
    """
    if overrides is None:
        return mapping
    if not isinstance(overrides, Mapping):
        raise ConfigError("overrides must be an object")
    unknown = sorted(str(k) for k in overrides if k not in _OVERRIDE_SECTIONS)
    if unknown:
        raise ConfigError(f"overrides has unknown keys: {', '.join(unknown)}")
    for section, values in overrides.items():
        if not isinstance(values, Mapping):
            raise ConfigError(f"overrides.{section} must be an object")
        bad = sorted(str(k) for k in values if k not in _OVERRIDE_KEYS)
        if bad:
            raise ConfigError(f"overrides.{section} has unknown keys: {', '.join(bad)} (only host, port, role)")
    if not isinstance(mapping, Mapping):
        return mapping  # load_config reports the error
    result = dict(mapping)
    for section, values in overrides.items():
        if not values or not isinstance(result.get(section), Mapping):
            continue  # absent or malformed sections are left for load_config to judge
        updated = dict(result[section])
        updated.update(values)
        result[section] = updated
    return result


def _dropped_override_sections(mapping: Any, overrides: Optional[Mapping[str, Any]]) -> list:
    if overrides is None or not isinstance(mapping, Mapping):
        return []
    return [section for section, values in overrides.items() if values and section not in mapping]


def log_startup_warnings(config: SimulatorConfig, dropped_overrides: Optional[list] = None) -> None:
    """Startup warnings that need no pending decision (5.8, 6A.11)."""
    if config.flagged_sections:
        log.warning(
            "configuration sections still marked unapproved or pending: %s (requirement 5.8)",
            ", ".join(config.flagged_sections),
        )
    if config.proposal_source == "stand_in" and config.nominal is None:
        log.warning(
            "the nominal generator is disabled: no baseline movement source exists, and the arm will move "
            "only from R2/R3 Proposals that the Supervisor turns into Commands (requirement 6A.11)"
        )
    for section in dropped_overrides or ():
        log.warning("override for %s ignored: the section is not used in this mode (requirement 3A.12.b)", section)


def _check_duration(duration_s: Any) -> Optional[float]:
    if duration_s is None:
        return None
    if isinstance(duration_s, bool) or not isinstance(duration_s, (int, float)):
        raise ValueError("duration_s must be a positive number of seconds or None")
    value = float(duration_s)
    if not math.isfinite(value) or value <= 0:
        raise ValueError("duration_s must be a positive number of seconds or None")
    return value


def run_from_config(
    mapping: Any,
    *,
    max_cycles: Optional[int] = None,
    duration_s: Optional[float] = None,
    freshness_policy: Optional[FreshnessPolicy] = None,
    arbiter_factory: Optional[ArbiterFactory] = None,
    overrides: Optional[Mapping[str, Any]] = None,
    pacer: Optional[RealTimePacer] = None,
    clock: Callable[[], float] = time.monotonic,
) -> int:
    """Validate, build and run a simulation. Returns the 5.12 exit status.

    ``max_cycles`` and ``duration_s`` are both optional; with neither, the run
    lasts until interrupted. The duration is checked with ``clock`` after each
    cycle, so at least one cycle runs. ``pacer`` selects real-time mode (5.4);
    without it the run is fixed-step. ``t_ms`` stays cycle based either way.
    Bad ``max_cycles`` or ``duration_s`` arguments raise ValueError before
    anything is opened.
    """
    if max_cycles is not None and (isinstance(max_cycles, bool) or not isinstance(max_cycles, int) or max_cycles < 0):
        raise ValueError("max_cycles must be a non-negative integer or None")
    duration = _check_duration(duration_s)
    if not callable(clock):
        raise ValueError("clock must be callable")

    try:
        config = load_config(apply_overrides(mapping, overrides))
    except ConfigError as exc:
        log.error("configuration rejected: %s", exc)
        return EXIT_FAILURE

    log_startup_warnings(config, _dropped_override_sections(mapping, overrides))
    simulation = build_simulation(config, freshness_policy=freshness_policy, arbiter_factory=arbiter_factory)
    driver = SimulationDriver.from_simulation(simulation, pacer=pacer)

    stop = None
    if duration is not None:
        start = clock()

        def stop(_result: Any) -> bool:
            return clock() - start >= duration

    try:
        result = driver.run(max_cycles=max_cycles, stop=stop)
    except NonFiniteValueError as exc:
        log.error("stopped: non-finite outgoing value (requirement 3.7): %s", exc)
        return EXIT_FAILURE
    except ConnectionAExitRequested as exc:
        log.error("stopped: %s (requirement 4.9.a)", exc)
        return EXIT_FAILURE
    finally:
        driver.close()  # already closed by run(); idempotent, kept for clarity

    reason = "duration" if result.reason == "stop_condition" else result.reason
    log.info("run finished after %d cycles (%s)", result.cycles_run, reason)
    return EXIT_OK
