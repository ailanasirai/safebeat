"""Robot arm model. Pure, socket-free, deterministic.

Holds the arm's ACTUAL position only. Planned positions (R3, nominal) and
proposed movement live in other modules and never touch this one. The only way
to move the arm is ``step`` with a ``SelectedVelocity``, which only
``VelocitySelector.select`` creates from a decoded ApprovedCommand.

The model applies the velocity as given: ``x += vx * dt``, ``y += vy * dt``.
It does not clamp, scale or reject velocity or position, and it knows nothing
about keep-out regions or limits. Those are Supervisor responsibilities.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Any, Dict, Mapping, Optional, Tuple

from .velocity import SelectedVelocity


@dataclass(frozen=True)
class Position:
    x: float
    y: float


def _finite(value: Any, name: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError(f"{name} is not a number")
    number = float(value)
    if not math.isfinite(number):
        raise ValueError(f"{name} is not finite")
    return number


class ArmModel:
    def __init__(
        self,
        initial_x: float,
        initial_y: float,
        *,
        targets: Optional[Mapping[str, Tuple[float, float]]] = None,
        arrival_tolerance: Optional[float] = None,
    ) -> None:
        self._x = _finite(initial_x, "initial_x")
        self._y = _finite(initial_y, "initial_y")
        self._vx = 0.0
        self._vy = 0.0
        self._targets: Dict[str, Position] = {}
        if targets:
            if arrival_tolerance is None:
                raise ValueError("arrival_tolerance is required when targets are given")
            for name, (tx, ty) in targets.items():
                self._targets[name] = Position(_finite(tx, f"target {name} x"), _finite(ty, f"target {name} y"))
        self._tolerance = None if arrival_tolerance is None else _finite(arrival_tolerance, "arrival_tolerance")
        if self._tolerance is not None and self._tolerance < 0:
            raise ValueError("arrival_tolerance must not be negative")

    @property
    def position(self) -> Position:
        """The arm's actual position."""
        return Position(self._x, self._y)

    @property
    def velocity(self) -> Tuple[float, float]:
        """The velocity applied in the most recent step. (0, 0) before any step."""
        return (self._vx, self._vy)

    def step(self, selected: SelectedVelocity, dt: float) -> Position:
        """Apply one cycle of ``selected`` for ``dt`` seconds and return the new position."""
        if not isinstance(selected, SelectedVelocity):
            raise TypeError(
                "only a SelectedVelocity from VelocitySelector.select can move the arm, "
                f"got {type(selected).__name__}"
            )
        step_seconds = _finite(dt, "dt")
        if step_seconds <= 0:
            raise ValueError("dt must be positive")
        self._vx = selected.vx
        self._vy = selected.vy
        self._x += self._vx * step_seconds
        self._y += self._vy * step_seconds
        return self.position

    # ------------------------------------------------------------ targets

    def distance_to(self, name: str) -> float:
        target = self._targets[name]  # KeyError for an unknown target
        return math.hypot(self._x - target.x, self._y - target.y)

    def is_at_target(self, name: str) -> bool:
        """True when the actual position is within the arrival tolerance (inclusive)."""
        distance = self.distance_to(name)  # raises KeyError for an unknown target
        return distance <= self._tolerance

    def targets_within_tolerance(self) -> Tuple[str, ...]:
        if self._tolerance is None:
            return ()
        return tuple(name for name in self._targets if self.is_at_target(name))
