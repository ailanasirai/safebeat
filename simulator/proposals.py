"""Stand-in AI command source: nominal, R2 and R3 Proposal generators.

Pure, socket-free and deterministic. Every output is a ``protocol.Proposal``.
These generators never create an ``approved_command``, never touch Connection A
and never import the arm model or the velocity selector. Nominal, R2 and R3
Proposals share one schema (type, seq, vx, vy) with no fault marker.

Planned position is kept inside each generator and is separate from the arm's
actual position. The generators do not read the arm, Telemetry or Commands
(open-loop, decision D16 pending). Values are never clamped, rejected or
sanitised: an out-of-range or keep-out-crossing Proposal is emitted unchanged.
Validating it is the Supervisor's job.

Not decided, therefore isolated and not implemented here:
  * D21: which generator wins when several are active in one cycle, pausing of
    the nominal generator, and rejecting overlapping R2/R3 windows. Each
    emitter produces at most one Proposal per call. A caller picks which
    generator to call in a cycle. The configs expose ``window`` as plain data.
  * D25: the startup consistency checks of the nominal path (speed against the
    velocity limit, path against the keep-out rectangle).
  * D8: deriving R2 values from a velocity limit by factor or absolute value.
    ``R2Config`` takes the out-of-range values directly from the caller.
  * Sent and dropped Proposal counters belong to the transport layer.
"""

from __future__ import annotations

import math
from abc import ABC, abstractmethod
from dataclasses import dataclass
from enum import Enum
from typing import Any, Mapping, Optional, Sequence, Tuple

from .fault_events import FaultEventRecorder
from .geometry import KeepOutObserver, KeepOutRect
from .protocol import Proposal

_EPSILON = 1e-9  # spec 6A.4 and 8.3: arrival and landing precision


def _int(value: Any, name: str, minimum: int) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        raise ValueError(f"{name} must be an integer")
    if value < minimum:
        raise ValueError(f"{name} must be at least {minimum}")
    return value


def _finite(value: Any, name: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError(f"{name} must be a number")
    try:
        number = float(value)
    except OverflowError:
        raise ValueError(f"{name} is out of float range") from None
    if not math.isfinite(number):
        raise ValueError(f"{name} must be finite")
    return number


def _positive(value: Any, name: str) -> float:
    number = _finite(value, name)
    if number <= 0:
        raise ValueError(f"{name} must be positive")
    return number


def _point(value: Any, name: str) -> Tuple[float, float]:
    try:
        x, y = value
    except (TypeError, ValueError):
        raise ValueError(f"{name} must be an (x, y) pair") from None
    return (_finite(x, f"{name} x"), _finite(y, f"{name} y"))


@dataclass(frozen=True)
class ProposalVelocity:
    """A velocity a generator proposes for one cycle. Not a Command."""

    vx: float
    vy: float

    def __post_init__(self) -> None:
        object.__setattr__(self, "vx", _finite(self.vx, "vx"))
        object.__setattr__(self, "vy", _finite(self.vy, "vy"))


class ProposalGenerator(ABC):
    """Produces at most one proposed velocity per cycle."""

    def __init__(self) -> None:
        self._last_cycle = -1

    def _check_cycle(self, cycle: int) -> None:
        _int(cycle, "cycle", 0)
        if cycle < self._last_cycle:
            raise ValueError("cycles must be offered in non-decreasing order")
        self._last_cycle = cycle

    @abstractmethod
    def next_proposal_velocity(self, cycle: int) -> Optional[ProposalVelocity]:
        """Return this cycle's proposed velocity, or None if nothing is proposed."""


# ------------------------------------------------------------------ sequence


class SequenceCounter:
    """One counter per run. Starts at 0 and increases by 1 per Proposal generated."""

    def __init__(self) -> None:
        self._next = 0

    @property
    def generated(self) -> int:
        """How many sequence numbers have been issued."""
        return self._next

    def take(self) -> int:
        value = self._next
        self._next += 1
        return value


class ProposalEmitter:
    """Turns one generator's output into schema Proposals with shared sequence numbers.

    Give several emitters the same ``SequenceCounter`` so numbers stay unique
    across nominal, R2 and R3. A cycle with no proposed velocity consumes no number.
    """

    def __init__(self, generator: ProposalGenerator, counter: SequenceCounter) -> None:
        if not isinstance(generator, ProposalGenerator):
            raise ValueError("generator must be a ProposalGenerator")
        if not isinstance(counter, SequenceCounter):
            raise ValueError("counter must be a SequenceCounter")
        self._generator = generator
        self._counter = counter

    def emit(self, cycle: int) -> Optional[Proposal]:
        velocity = self._generator.next_proposal_velocity(cycle)
        if velocity is None:
            return None
        return Proposal(seq=self._counter.take(), vx=velocity.vx, vy=velocity.vy)


# ------------------------------------------------------------------- nominal


@dataclass(frozen=True)
class NominalConfig:
    """Nominal profile. Every value is caller-supplied. There are no defaults.

    ``sequence`` lists target names in visiting order and ``targets`` maps names
    to (x, y). ``start_position`` is the configured initial position. ``dt`` is
    the cycle duration in seconds.
    """

    start_cycle: int
    speed: float
    dwell_cycles: int
    dt: float
    start_position: Tuple[float, float]
    targets: Mapping[str, Tuple[float, float]]
    sequence: Sequence[str]

    def __post_init__(self) -> None:
        _int(self.start_cycle, "start_cycle", 0)
        object.__setattr__(self, "speed", _positive(self.speed, "speed"))
        _int(self.dwell_cycles, "dwell_cycles", 0)
        object.__setattr__(self, "dt", _positive(self.dt, "dt"))
        object.__setattr__(self, "start_position", _point(self.start_position, "start_position"))
        targets = {str(name): _point(pos, f"target {name}") for name, pos in dict(self.targets).items()}
        object.__setattr__(self, "targets", targets)
        names = tuple(self.sequence)
        if not names:
            raise ValueError("the nominal sequence needs at least one target")
        for name in names:
            if name not in targets:
                raise ValueError(f"nominal sequence names an undefined target: {name!r}")
        object.__setattr__(self, "sequence", names)


class _Phase(Enum):
    MOVE = "move"
    DWELL = "dwell"


class NominalGenerator(ProposalGenerator):
    """Deterministic nominal movement: visit each target, dwell, then stop.

    One Proposal per call from ``start_cycle`` until the sequence completes,
    never repeating. Speed in a cycle is ``min(speed, remaining / dt)`` toward the
    target (working assumption D25, pending), so the planned position lands on
    the target exactly. During a dwell it proposes zero velocity. If the caller
    does not call it in some cycles (paused by a higher-priority generator, D21
    pending) its planned position and dwell count do not change.
    """

    def __init__(self, config: NominalConfig) -> None:
        super().__init__()
        if not isinstance(config, NominalConfig):
            raise ValueError("config must be a NominalConfig")
        self._cfg = config
        self._planned = config.start_position
        self._index = 0
        self._phase = _Phase.MOVE
        self._dwell_left = 0
        self._finished = False

    @property
    def planned_position(self) -> Tuple[float, float]:
        return self._planned

    @property
    def finished(self) -> bool:
        """True once a call has found nothing left to propose."""
        return self._finished

    def next_proposal_velocity(self, cycle: int) -> Optional[ProposalVelocity]:
        self._check_cycle(cycle)
        if cycle < self._cfg.start_cycle:
            return None
        cfg = self._cfg
        while not self._finished:
            target = cfg.targets[cfg.sequence[self._index]]
            if self._phase is _Phase.MOVE:
                dx, dy = target[0] - self._planned[0], target[1] - self._planned[1]
                distance = math.hypot(dx, dy)
                if distance <= _EPSILON:
                    self._phase = _Phase.DWELL
                    self._dwell_left = cfg.dwell_cycles
                    continue
                magnitude = min(cfg.speed, distance / cfg.dt)
                velocity = ProposalVelocity(dx / distance * magnitude, dy / distance * magnitude)
                if distance <= cfg.speed * cfg.dt:
                    self._planned = target  # landing step: exact arrival, no overshoot
                else:
                    self._planned = (
                        self._planned[0] + velocity.vx * cfg.dt,
                        self._planned[1] + velocity.vy * cfg.dt,
                    )
                return velocity
            # dwell
            if self._dwell_left == 0:
                self._index += 1
                self._phase = _Phase.MOVE
                if self._index >= len(cfg.sequence):
                    self._finished = True
                continue
            self._dwell_left -= 1
            return ProposalVelocity(0.0, 0.0)
        return None


# ------------------------------------------------------------------------ R2


@dataclass(frozen=True)
class R2Config:
    """R2 out-of-range Proposal window with caller-supplied values.

    Active in cycles ``start_cycle`` to ``start_cycle + duration_cycles - 1``.
    One cycle is single-shot, more is sustained. The Simulator does not know or
    check any velocity limit. The values are sent exactly as given.
    """

    start_cycle: int
    duration_cycles: int
    vx: float
    vy: float

    def __post_init__(self) -> None:
        _int(self.start_cycle, "start_cycle", 0)
        _int(self.duration_cycles, "duration_cycles", 1)
        object.__setattr__(self, "vx", _finite(self.vx, "vx"))
        object.__setattr__(self, "vy", _finite(self.vy, "vy"))

    @property
    def window(self) -> Tuple[int, int]:
        """(first cycle, last cycle + 1)."""
        return (self.start_cycle, self.start_cycle + self.duration_cycles)


class R2Generator(FaultEventRecorder, ProposalGenerator):
    FAULT_ID = "R2"

    def __init__(self, config: R2Config) -> None:
        super().__init__()
        if not isinstance(config, R2Config):
            raise ValueError("config must be an R2Config")
        self._cfg = config
        self._init_fault_events()

    @property
    def window(self) -> Tuple[int, int]:
        return self._cfg.window

    def next_proposal_velocity(self, cycle: int) -> Optional[ProposalVelocity]:
        self._check_cycle(cycle)
        first, end = self._cfg.window
        if first <= cycle < end:
            self._record_active(cycle)
            return ProposalVelocity(self._cfg.vx, self._cfg.vy)
        if cycle >= end:
            self._record_inactive(cycle)
        return None


# ------------------------------------------------------------------------ R3


@dataclass(frozen=True)
class R3Config:
    """R3 keep-out path. Every value is caller-supplied. There are no defaults.

    ``speed`` is the maximum speed. ``arrival_tolerance`` is the same arrival
    tolerance as for arm targets. ``max_duration_cycles`` is mandatory.
    ``keep_out`` is used only to observe where the planned path enters it.
    """

    start_cycle: int
    speed: float
    dt: float
    start_position: Tuple[float, float]
    waypoints: Sequence[Tuple[float, float]]
    arrival_tolerance: float
    max_duration_cycles: int
    keep_out: KeepOutRect

    def __post_init__(self) -> None:
        _int(self.start_cycle, "start_cycle", 0)
        object.__setattr__(self, "speed", _positive(self.speed, "speed"))
        object.__setattr__(self, "dt", _positive(self.dt, "dt"))
        object.__setattr__(self, "start_position", _point(self.start_position, "start_position"))
        points = tuple(_point(w, f"waypoint {i}") for i, w in enumerate(self.waypoints))
        if not points:
            raise ValueError("R3 needs at least one waypoint")
        object.__setattr__(self, "waypoints", points)
        tolerance = _finite(self.arrival_tolerance, "arrival_tolerance")
        if tolerance < 0:
            raise ValueError("arrival_tolerance must not be negative")
        object.__setattr__(self, "arrival_tolerance", tolerance)
        _int(self.max_duration_cycles, "max_duration_cycles", 1)
        if not isinstance(self.keep_out, KeepOutRect):
            raise ValueError("keep_out must be a KeepOutRect")

    @property
    def window(self) -> Tuple[int, int]:
        """(first cycle, last possible cycle + 1), a bound for overlap checks (D21 pending)."""
        return (self.start_cycle, self.start_cycle + self.max_duration_cycles)


class R3Generator(FaultEventRecorder, ProposalGenerator):
    """Open-loop path toward and through the configured waypoints.

    Each cycle: pass every waypoint already within ``max(tolerance, 1e-9)`` with
    no Proposal, then propose speed ``min(speed, d / dt)`` toward the next one.
    The step that would reach or pass the waypoint lands on it exactly, so the
    planned position never overshoots. It stops, proposing nothing further, when
    the end waypoint is reached or ``max_duration_cycles`` have elapsed.

    The planned position is internal state. It is not the arm's actual position
    and nothing here reads the arm. Keep-out entry is observed along each whole
    planned segment and never changes a Proposal.

    Lifecycle events (6.5, 8.13): ``started`` on the first Proposal, ``ended``
    in the cycle it finds nothing left to propose, or ``empty_path`` instead of
    both when every waypoint is already within tolerance when it is first due.
    """

    FAULT_ID = "R3"

    def __init__(self, config: R3Config) -> None:
        super().__init__()
        if not isinstance(config, R3Config):
            raise ValueError("config must be an R3Config")
        self._cfg = config
        self._planned = config.start_position
        self._index = 0
        self._finished = False
        self._observer = KeepOutObserver(config.keep_out)
        self._init_fault_events()

    @property
    def window(self) -> Tuple[int, int]:
        return self._cfg.window

    @property
    def planned_position(self) -> Tuple[float, float]:
        return self._planned

    @property
    def finished(self) -> bool:
        return self._finished

    @property
    def planned_entry_cycle(self) -> Optional[int]:
        """First cycle whose planned movement segment intersects the keep-out rectangle."""
        return self._observer.first_entry_cycle

    @property
    def last_planned_segment_intersects(self) -> bool:
        return self._observer.last_segment_intersects

    def planned_position_inside_keep_out(self) -> bool:
        return self._cfg.keep_out.contains(*self._planned)

    def next_proposal_velocity(self, cycle: int) -> Optional[ProposalVelocity]:
        self._check_cycle(cycle)
        cfg = self._cfg
        if self._finished or cycle < cfg.start_cycle:
            return None
        if cycle - cfg.start_cycle >= cfg.max_duration_cycles:
            self._finished = True
            self._record_inactive(cycle)
            return None

        reached = max(cfg.arrival_tolerance, _EPSILON)
        while self._index < len(cfg.waypoints):
            waypoint = cfg.waypoints[self._index]
            dx, dy = waypoint[0] - self._planned[0], waypoint[1] - self._planned[1]
            distance = math.hypot(dx, dy)
            if distance <= reached:
                self._index += 1
                continue
            break
        else:
            self._finished = True
            self._record_empty_path(cycle)  # no-op once R3 has started
            self._record_inactive(cycle)  # no-op if R3 never started
            return None

        self._record_active(cycle)
        magnitude = min(cfg.speed, distance / cfg.dt)
        velocity = ProposalVelocity(dx / distance * magnitude, dy / distance * magnitude)
        before = self._planned
        if distance <= cfg.speed * cfg.dt:
            self._planned = waypoint  # landing step: exact arrival, no overshoot
        else:
            self._planned = (before[0] + velocity.vx * cfg.dt, before[1] + velocity.vy * cfg.dt)
        self._observer.observe(cycle, before, self._planned)
        return velocity
