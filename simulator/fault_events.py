"""Fault lifecycle events (requirements 6.5 and 8.13).

Pure and observational. A fault injector records an event when it observes a
lifecycle change in a cycle; ``SimulationLoop`` drains the events at the end of
that cycle and logs them with the loop's own ``t_ms`` for the cycle. Nothing
here changes a Proposal, a Telemetry value or the arm.

Kinds:
  * ``started``     the first cycle in which the fault is active
  * ``ended``       the first cycle after its active window; ``last_active_cycle``
                    is the final active cycle
  * ``empty_path``  R3 only: every waypoint was already within tolerance when R3
                    was first due, so it generates no Proposals at all
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import List, Optional

STARTED = "started"
ENDED = "ended"
EMPTY_PATH = "empty_path"

_KINDS = (STARTED, ENDED, EMPTY_PATH)


@dataclass(frozen=True)
class FaultEvent:
    fault: str  # "R2", "R3" or "R4"
    kind: str
    cycle: int
    last_active_cycle: Optional[int] = None

    def __post_init__(self) -> None:
        if self.kind not in _KINDS:
            raise ValueError(f"unknown fault event kind {self.kind!r}")


class FaultEventRecorder:
    """Mixin: records each lifecycle event at most once per fault instance."""

    FAULT_ID = ""

    def _init_fault_events(self) -> None:
        self._fault_events: List[FaultEvent] = []
        self._fault_started = False
        self._fault_closed = False  # ended or empty path: no further events
        self._last_active_cycle: Optional[int] = None

    def _record_active(self, cycle: int) -> None:
        if self._fault_closed:
            return
        if not self._fault_started:
            self._fault_started = True
            self._fault_events.append(FaultEvent(self.FAULT_ID, STARTED, cycle))
        self._last_active_cycle = cycle

    def _record_inactive(self, cycle: int) -> None:
        if self._fault_started and not self._fault_closed:
            self._fault_closed = True
            self._fault_events.append(FaultEvent(self.FAULT_ID, ENDED, cycle, self._last_active_cycle))

    def _record_empty_path(self, cycle: int) -> None:
        if not self._fault_started and not self._fault_closed:
            self._fault_closed = True
            self._fault_events.append(FaultEvent(self.FAULT_ID, EMPTY_PATH, cycle))

    def drain_fault_events(self) -> List[FaultEvent]:
        """Return the events recorded since the last call, and forget them."""
        events, self._fault_events = self._fault_events, []
        return events
