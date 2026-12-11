"""Validated configuration loader.

``load_config`` takes an already-parsed mapping (for example the result of
``json.load``). It does not read files: the Config file format is decision D7,
still pending, so the format is the caller's choice.

Rules:
  * Every value is required unless listed as optional below. There are no
    defaults for hosts, ports, roles, policies, speeds, timings, vitals bands,
    fault values or geometry.
  * Unknown keys are rejected at every level.
  * Transport settings (``connection_a``, ``connection_p``) are kept separate
    from simulation settings.
  * Sections may carry the spec's metadata keys ``approval_status``,
    ``decision_status`` and ``decision_ids`` (5.7, 5.8). They are reported by
    ``SimulatorConfig.flagged_sections`` and never change behaviour.

Values that are code, not data, are injected when the simulation is built (see
``simulator.driver.build_simulation``): the freshness policy (D6) and the
generator priority rule (D21). They cannot be set here.

Layout (all sections required unless marked optional)::

    proposal_source   "stand_in" | "external"
    loop              cycle_interval_ms
    velocity          command_stale_timeout_cycles
    arm               initial_position [x, y]; optional targets {name: [x, y]},
                      arrival_tolerance (required with targets or r3)
    vitals            either {seed, band {hr_min, hr_max, spo2_min, spo2_max}}
                      or {script [[hr, spo2], ...]}
    connection_a      role, host, port, send_timeout_s, retry_interval_cycles,
                      max_line_bytes, on_disconnect ("reconnect" | "exit")
    connection_p      required in stand_in. role, host, port, send_timeout_s,
                      retry_interval_cycles, on_disconnect ("reconnect" | "none").
                      Validated, then ignored with a logged warning in
                      external mode (3A.12.b)
    nominal           optional (6A.2). enabled (true | false), targets [ordered
                      target names from arm.targets], speed, dwell_cycles,
                      start_cycle. Validated in both modes. Forced off with a
                      logged warning in external mode (6.9.b)
    r2                optional, stand_in only. start_cycle, duration_cycles, vx, vy
    r3                optional, stand_in only. start_cycle, speed,
                      start_position [x, y], waypoints [[x, y], ...],
                      max_duration_cycles, keep_out {x_min, x_max, y_min, y_max}
    r4                optional. start_cycle, duration_cycles, mode ("step" |
                      "ramp"); hr and/or spo2; ramp_cycles for ramp
    disclaimer        optional top-level text (5.9)

``dt`` for the generators is always ``loop.cycle_interval_ms / 1000``, and the
nominal targets and start position come from ``arm``, so they cannot disagree.
"""

from __future__ import annotations

import logging
import math
from dataclasses import dataclass
from typing import Any, Dict, Mapping, Optional, Sequence, Tuple

from .geometry import KeepOutRect
from .loop import LoopConfig
from .proposals import NominalConfig, R2Config, R3Config
from .transport import ConnectionAConfig, ConnectionPConfig, OnDisconnect, Role
from .vitals import NormalBand, R4Config, R4Mode

log = logging.getLogger("simulator.config")

_METADATA_KEYS = frozenset({"approval_status", "decision_status", "decision_ids"})
_REJECTED_IN_EXTERNAL = ("r2", "r3")  # 6.9.b: enabling R2 or R3 in external mode fails at startup


class ConfigError(ValueError):
    """The configuration is missing a key, has an unknown key, or has a bad value."""


# --------------------------------------------------------------- helpers


def _mapping(value: Any, path: str) -> Mapping[str, Any]:
    if not isinstance(value, Mapping):
        raise ConfigError(f"{path} must be an object")
    for key in value:
        if not isinstance(key, str):
            raise ConfigError(f"{path} has a non-string key {key!r}")
    return value


def _section(
    root: Mapping[str, Any], name: str, required: Sequence[str], optional: Sequence[str] = (), path: str = ""
) -> Dict[str, Any]:
    full = f"{path}{name}"
    data = _mapping(root[name], full)
    allowed = set(required) | set(optional) | _METADATA_KEYS
    unknown = sorted(set(data) - allowed)
    if unknown:
        raise ConfigError(f"{full} has unknown keys: {', '.join(unknown)}")
    missing = [key for key in required if key not in data]
    if missing:
        raise ConfigError(f"{full} is missing required keys: {', '.join(missing)}")
    _check_metadata(data, full)
    return dict(data)


def _check_metadata(data: Mapping[str, Any], path: str) -> None:
    for key in ("approval_status", "decision_status"):
        if key in data and not isinstance(data[key], str):
            raise ConfigError(f"{path}.{key} must be a string")
    if "decision_ids" in data:
        ids = data["decision_ids"]
        if not isinstance(ids, list) or not all(isinstance(i, str) and i for i in ids):
            raise ConfigError(f"{path}.decision_ids must be a list of non-empty strings")


def _int(value: Any, path: str, minimum: Optional[int] = None, maximum: Optional[int] = None) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        raise ConfigError(f"{path} must be an integer")
    if minimum is not None and value < minimum:
        raise ConfigError(f"{path} must be at least {minimum}")
    if maximum is not None and value > maximum:
        raise ConfigError(f"{path} must be at most {maximum}")
    return value


def _number(value: Any, path: str, positive: bool = False, non_negative: bool = False) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ConfigError(f"{path} must be a number")
    try:
        number = float(value)
    except OverflowError:
        raise ConfigError(f"{path} is out of range") from None
    if not math.isfinite(number):
        raise ConfigError(f"{path} must be finite")
    if positive and number <= 0:
        raise ConfigError(f"{path} must be positive")
    if non_negative and number < 0:
        raise ConfigError(f"{path} must not be negative")
    return number


def _string(value: Any, path: str) -> str:
    if not isinstance(value, str) or not value:
        raise ConfigError(f"{path} must be a non-empty string")
    return value


def _choice(value: Any, path: str, options: Sequence[str]) -> str:
    if value not in options:
        raise ConfigError(f"{path} must be one of {list(options)}")
    return value


def _point(value: Any, path: str) -> Tuple[float, float]:
    if not isinstance(value, (list, tuple)) or len(value) != 2:
        raise ConfigError(f"{path} must be a list of two numbers")
    return (_number(value[0], f"{path}[0]"), _number(value[1], f"{path}[1]"))


def _wrap(build: Any, path: str) -> Any:
    """Run a component constructor and report its ValueError against the config path."""
    try:
        return build()
    except ConfigError:
        raise
    except ValueError as exc:
        raise ConfigError(f"{path}: {exc}") from None


# --------------------------------------------------------------- result


@dataclass(frozen=True)
class ArmSettings:
    initial_position: Tuple[float, float]
    targets: Mapping[str, Tuple[float, float]]
    arrival_tolerance: Optional[float]


@dataclass(frozen=True)
class VitalsSettings:
    """Exactly one of ``band`` (with ``seed``) or ``script`` is set."""

    seed: Optional[int]
    band: Optional[NormalBand]
    script: Optional[Tuple[Tuple[int, int], ...]]


@dataclass(frozen=True)
class SimulatorConfig:
    proposal_source: str
    loop: LoopConfig
    command_stale_timeout_cycles: int
    arm: ArmSettings
    vitals: VitalsSettings
    connection_a: ConnectionAConfig
    connection_p: Optional[ConnectionPConfig]
    nominal: Optional[NominalConfig]
    r2: Optional[R2Config]
    r3: Optional[R3Config]
    r4: Optional[R4Config]
    flagged_sections: Tuple[str, ...]
    disclaimer: Optional[str]

    @property
    def generator_names(self) -> Tuple[str, ...]:
        return tuple(name for name in ("nominal", "r2", "r3") if getattr(self, name) is not None)


# --------------------------------------------------------------- loader

_TOP_REQUIRED = ("proposal_source", "loop", "velocity", "arm", "vitals", "connection_a")
_TOP_OPTIONAL = ("connection_p", "nominal", "r2", "r3", "r4", "disclaimer")


def load_config(data: Any) -> SimulatorConfig:
    """Validate a parsed configuration mapping and build the component configs."""
    root = _mapping(data, "config")
    unknown = sorted(set(root) - set(_TOP_REQUIRED) - set(_TOP_OPTIONAL))
    if unknown:
        raise ConfigError(f"config has unknown keys: {', '.join(unknown)}")
    missing = [key for key in _TOP_REQUIRED if key not in root]
    if missing:
        raise ConfigError(f"config is missing required keys: {', '.join(missing)}")

    source = _choice(root["proposal_source"], "proposal_source", ("stand_in", "external"))
    external = source == "external"
    if external:
        present = [name for name in _REJECTED_IN_EXTERNAL if name in root]
        if present:
            raise ConfigError(f"proposal_source external does not allow: {', '.join(present)}")
    elif "connection_p" not in root:
        raise ConfigError("proposal_source stand_in requires connection_p")

    disclaimer = None
    if "disclaimer" in root:
        disclaimer = _string(root["disclaimer"], "disclaimer")

    loop_cfg = _load_loop(root)
    dt = loop_cfg.dt
    timeout = _load_velocity(root)
    arm = _load_arm(root, needs_tolerance="r3" in root)
    vitals = _load_vitals(root)
    connection_a = _load_connection_a(root)
    connection_p = _load_connection_p(root) if "connection_p" in root else None
    nominal_enabled, nominal = _load_nominal(root, arm, dt) if "nominal" in root else (False, None)
    r2 = _load_r2(root) if "r2" in root else None
    r3 = _load_r3(root, arm, dt) if "r3" in root else None
    r4 = _load_r4(root) if "r4" in root else None

    if source == "stand_in" and not (nominal or r2 or r3):
        raise ConfigError("proposal_source stand_in needs at least one of nominal, r2 or r3")

    # Validation is complete. Only now apply and log the external-mode overrides,
    # so a rejected configuration never emits them (3A.12.b, 6.9.b).
    if external and connection_p is not None:
        log.warning("proposal_source is external: the connection_p section is ignored (requirement 3A.12.b)")
        connection_p = None
    if external and nominal_enabled:
        log.warning("proposal_source is external: the nominal generator is forced off (requirement 6.9.b)")
        nominal = None

    flagged = tuple(
        name
        for name in (*_TOP_REQUIRED, *_TOP_OPTIONAL)
        if name in root
        and isinstance(root[name], Mapping)
        and any(key in root[name] for key in ("approval_status", "decision_status"))
    )
    return SimulatorConfig(
        proposal_source=source,
        loop=loop_cfg,
        command_stale_timeout_cycles=timeout,
        arm=arm,
        vitals=vitals,
        connection_a=connection_a,
        connection_p=connection_p,
        nominal=nominal,
        r2=r2,
        r3=r3,
        r4=r4,
        flagged_sections=flagged,
        disclaimer=disclaimer,
    )


def _load_loop(root: Mapping[str, Any]) -> LoopConfig:
    data = _section(root, "loop", ("cycle_interval_ms",))
    return LoopConfig(_int(data["cycle_interval_ms"], "loop.cycle_interval_ms", 1))


def _load_velocity(root: Mapping[str, Any]) -> int:
    data = _section(root, "velocity", ("command_stale_timeout_cycles",))
    return _int(data["command_stale_timeout_cycles"], "velocity.command_stale_timeout_cycles", 0)


def _load_arm(root: Mapping[str, Any], needs_tolerance: bool) -> ArmSettings:
    data = _section(root, "arm", ("initial_position",), ("targets", "arrival_tolerance"))
    initial = _point(data["initial_position"], "arm.initial_position")
    targets: Dict[str, Tuple[float, float]] = {}
    if "targets" in data:
        raw = _mapping(data["targets"], "arm.targets")
        if not raw:
            raise ConfigError("arm.targets must not be empty")
        targets = {name: _point(pos, f"arm.targets.{name}") for name, pos in raw.items()}
    tolerance = None
    if "arrival_tolerance" in data:
        tolerance = _number(data["arrival_tolerance"], "arm.arrival_tolerance", non_negative=True)
    if (targets or needs_tolerance) and tolerance is None:
        raise ConfigError("arm.arrival_tolerance is required when targets or r3 are configured")
    return ArmSettings(initial, targets, tolerance)


def _load_vitals(root: Mapping[str, Any]) -> VitalsSettings:
    data = _section(root, "vitals", (), ("seed", "band", "script"))
    if "script" in data:
        if "seed" in data or "band" in data:
            raise ConfigError("vitals takes either script or seed with band, not both")
        raw = data["script"]
        if not isinstance(raw, list) or not raw:
            raise ConfigError("vitals.script must be a non-empty list")
        script = []
        for i, entry in enumerate(raw):
            if not isinstance(entry, (list, tuple)) or len(entry) != 2:
                raise ConfigError(f"vitals.script[{i}] must be [hr, spo2]")
            script.append((_int(entry[0], f"vitals.script[{i}][0]"), _int(entry[1], f"vitals.script[{i}][1]")))
        return VitalsSettings(None, None, tuple(script))
    missing = [key for key in ("seed", "band") if key not in data]
    if missing:
        raise ConfigError(f"vitals is missing required keys: {', '.join(missing)} (or give script)")
    seed = _int(data["seed"], "vitals.seed")
    band_data = _section(data, "band", ("hr_min", "hr_max", "spo2_min", "spo2_max"), path="vitals.")
    values = {k: _int(band_data[k], f"vitals.band.{k}") for k in ("hr_min", "hr_max", "spo2_min", "spo2_max")}
    band = _wrap(lambda: NormalBand(**values), "vitals.band")
    return VitalsSettings(seed, band, None)


_CONNECTION_COMMON = ("role", "host", "port", "send_timeout_s", "retry_interval_cycles", "on_disconnect")


def _connection_values(data: Mapping[str, Any], name: str, policies: Sequence[str]) -> Dict[str, Any]:
    return dict(
        role=Role(_choice(data["role"], f"{name}.role", ("listen", "connect"))),
        host=_string(data["host"], f"{name}.host"),
        port=_int(data["port"], f"{name}.port", 0, 65535),
        send_timeout=_number(data["send_timeout_s"], f"{name}.send_timeout_s", positive=True),
        retry_interval_cycles=_int(data["retry_interval_cycles"], f"{name}.retry_interval_cycles", 1),
        on_disconnect=OnDisconnect(_choice(data["on_disconnect"], f"{name}.on_disconnect", policies)),
    )


def _load_connection_a(root: Mapping[str, Any]) -> ConnectionAConfig:
    data = _section(root, "connection_a", (*_CONNECTION_COMMON, "max_line_bytes"))
    values = _connection_values(data, "connection_a", ("reconnect", "exit"))
    values["max_line_bytes"] = _int(data["max_line_bytes"], "connection_a.max_line_bytes", 1)
    return _wrap(lambda: ConnectionAConfig(**values), "connection_a")


def _load_connection_p(root: Mapping[str, Any]) -> ConnectionPConfig:
    # on_disconnect is required here even though the spec names reconnect as P's
    # default: the config layer takes no defaults for connection policy.
    data = _section(root, "connection_p", _CONNECTION_COMMON)
    values = _connection_values(data, "connection_p", ("reconnect", "none"))
    return _wrap(lambda: ConnectionPConfig(**values), "connection_p")


def _load_nominal(root: Mapping[str, Any], arm: ArmSettings, dt: float) -> Tuple[bool, Optional[NominalConfig]]:
    """Validate the 6A.2 section. Returns (enabled, config or None when disabled).

    The whole section is validated even when disabled, so an undefined target
    name still fails at startup (1.6). ``nominal.targets`` is the ordered list of
    names, and their positions come from ``arm.targets``.
    """
    data = _section(root, "nominal", ("enabled", "targets", "speed", "dwell_cycles", "start_cycle"))
    enabled = data["enabled"]
    if not isinstance(enabled, bool):
        raise ConfigError("nominal.enabled must be true or false")
    if not arm.targets:
        raise ConfigError("nominal requires arm.targets")
    names = data["targets"]
    if not isinstance(names, list) or not all(isinstance(s, str) for s in names):
        raise ConfigError("nominal.targets must be a list of target names")
    config = _wrap(
        lambda: NominalConfig(
            start_cycle=_int(data["start_cycle"], "nominal.start_cycle", 0),
            speed=_number(data["speed"], "nominal.speed", positive=True),
            dwell_cycles=_int(data["dwell_cycles"], "nominal.dwell_cycles", 0),
            dt=dt,
            start_position=arm.initial_position,
            targets=arm.targets,
            sequence=names,
        ),
        "nominal",
    )
    return enabled, (config if enabled else None)


def _load_r2(root: Mapping[str, Any]) -> R2Config:
    data = _section(root, "r2", ("start_cycle", "duration_cycles", "vx", "vy"))
    return _wrap(
        lambda: R2Config(
            start_cycle=_int(data["start_cycle"], "r2.start_cycle", 0),
            duration_cycles=_int(data["duration_cycles"], "r2.duration_cycles", 1),
            vx=_number(data["vx"], "r2.vx"),
            vy=_number(data["vy"], "r2.vy"),
        ),
        "r2",
    )


def _load_r3(root: Mapping[str, Any], arm: ArmSettings, dt: float) -> R3Config:
    data = _section(
        root, "r3", ("start_cycle", "speed", "start_position", "waypoints", "max_duration_cycles", "keep_out")
    )
    waypoints = data["waypoints"]
    if not isinstance(waypoints, list) or not waypoints:
        raise ConfigError("r3.waypoints must be a non-empty list")
    rect = _section(data, "keep_out", ("x_min", "x_max", "y_min", "y_max"), path="r3.")
    keep_out = _wrap(
        lambda: KeepOutRect(**{k: _number(rect[k], f"r3.keep_out.{k}") for k in ("x_min", "x_max", "y_min", "y_max")}),
        "r3.keep_out",
    )
    return _wrap(
        lambda: R3Config(
            start_cycle=_int(data["start_cycle"], "r3.start_cycle", 0),
            speed=_number(data["speed"], "r3.speed", positive=True),
            dt=dt,
            start_position=_point(data["start_position"], "r3.start_position"),
            waypoints=[_point(w, f"r3.waypoints[{i}]") for i, w in enumerate(waypoints)],
            arrival_tolerance=arm.arrival_tolerance,
            max_duration_cycles=_int(data["max_duration_cycles"], "r3.max_duration_cycles", 1),
            keep_out=keep_out,
        ),
        "r3",
    )


def _load_r4(root: Mapping[str, Any]) -> R4Config:
    data = _section(root, "r4", ("start_cycle", "duration_cycles", "mode"), ("hr", "spo2", "ramp_cycles"))
    mode = R4Mode(_choice(data["mode"], "r4.mode", ("step", "ramp")))
    return _wrap(
        lambda: R4Config(
            start_cycle=_int(data["start_cycle"], "r4.start_cycle", 0),
            duration_cycles=_int(data["duration_cycles"], "r4.duration_cycles", 1),
            mode=mode,
            hr=_int(data["hr"], "r4.hr") if "hr" in data else None,
            spo2=_int(data["spo2"], "r4.spo2") if "spo2" in data else None,
            ramp_cycles=_int(data["ramp_cycles"], "r4.ramp_cycles", 1) if "ramp_cycles" in data else None,
        ),
        "r4",
    )
