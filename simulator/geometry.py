"""Pure keep-out geometry: closed axis-aligned rectangle and segment tests.

Observational only. Nothing here changes a Proposal, a Command or the arm, and
this module imports no other simulator module. The rectangle comes from the
caller (Config placeholder). The closed-rectangle rule (a boundary or corner
touch counts as inside) is the working assumption of decision D10, still
pending.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Any, Optional, Tuple

Point = Tuple[float, float]


def _finite(value: Any, name: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError(f"{name} must be a number")
    number = float(value)
    if not math.isfinite(number):
        raise ValueError(f"{name} must be finite")
    return number


@dataclass(frozen=True)
class KeepOutRect:
    x_min: float
    x_max: float
    y_min: float
    y_max: float

    def __post_init__(self) -> None:
        values = [_finite(getattr(self, n), n) for n in ("x_min", "x_max", "y_min", "y_max")]
        for name, value in zip(("x_min", "x_max", "y_min", "y_max"), values):
            object.__setattr__(self, name, value)
        if self.x_min > self.x_max or self.y_min > self.y_max:
            raise ValueError("rectangle minimum must not exceed maximum")

    def contains(self, x: float, y: float) -> bool:
        """True when the point is inside or on the boundary of the closed rectangle."""
        return self.x_min <= x <= self.x_max and self.y_min <= y <= self.y_max


def segment_intersects_rect(start: Point, end: Point, rect: KeepOutRect) -> bool:
    """True when any point of the closed segment lies in the closed rectangle.

    Slab clipping (Liang-Barsky). It is not an endpoint test: a segment whose
    endpoints are both outside the rectangle but which passes through it is
    reported as intersecting.
    """
    x0, y0 = _finite(start[0], "start x"), _finite(start[1], "start y")
    x1, y1 = _finite(end[0], "end x"), _finite(end[1], "end y")
    t_enter, t_leave = 0.0, 1.0
    for p0, delta, low, high in ((x0, x1 - x0, rect.x_min, rect.x_max), (y0, y1 - y0, rect.y_min, rect.y_max)):
        if delta == 0.0:
            if p0 < low or p0 > high:
                return False
            continue
        t_a = (low - p0) / delta
        t_b = (high - p0) / delta
        if t_a > t_b:
            t_a, t_b = t_b, t_a
        t_enter = max(t_enter, t_a)
        t_leave = min(t_leave, t_b)
        if t_enter > t_leave:
            return False
    return True


class KeepOutObserver:
    """Records the first cycle whose movement segment intersects the rectangle.

    Use one instance for the planned path and a separate one for the arm's
    actual path. The two results are never merged.
    """

    def __init__(self, rect: KeepOutRect) -> None:
        if not isinstance(rect, KeepOutRect):
            raise ValueError("rect must be a KeepOutRect")
        self._rect = rect
        self._first: Optional[int] = None
        self._last = False

    @property
    def first_entry_cycle(self) -> Optional[int]:
        return self._first

    @property
    def last_segment_intersects(self) -> bool:
        return self._last

    def observe(self, cycle: int, start: Point, end: Point) -> bool:
        hit = segment_intersects_rect(start, end, self._rect)
        self._last = hit
        if hit and self._first is None:
            self._first = cycle
        return hit
