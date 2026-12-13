"""Velocity selection (requirement 4A). Pure, socket-free, deterministic.

The only input that can set the arm's velocity is an ``ApprovedCommand``
decoded from Connection A. ``VelocitySelector.submit`` rejects every other
type. ``VelocitySelector.select`` is the only place that creates a
``SelectedVelocity``, and the arm model accepts nothing else.

Confirmed and implemented here:
  * A fresh Command is applied as received and resets the command age to 0
    (4A.1). A zero-velocity Command is a normal Command (4A.8).
  * Before the first Command the last Command is (0, 0) with age 0 (4A.10).
  * ``stale_timeout_cycles`` is a caller-supplied parameter. The team's initial
    value is 5 (decision D20). It is not the six-cycle trajectory validation
    horizon, which is a Supervisor-side planning interval and is not used here.
  * States are classified from the command age: FRESH, NO_NEW_COMMAND
    (age <= timeout), STALE (age > timeout) and CONNECTION_LOST.

Decision D6 (team-confirmed): when the approved Command is missing or stale,
the arm is held still (vx = 0, vy = 0), and an old Command is never repeated or
reused. ``HoldStillPolicy`` implements this. Every cycle without a fresh
Command is a NO_NEW_COMMAND, STALE or CONNECTION_LOST event: the selector logs
one record per event (logger ``simulator.velocity``) and counts it in
``event_counts``, whatever the policy. ``simulator.driver.build_simulation``
uses ``HoldStillPolicy`` unless the caller injects another policy.

``VelocitySelector`` itself still takes the policy as a parameter. Constructed
without one, it uses ``UnresolvedFreshnessPolicy``, which raises
``PolicyPendingError``; that is kept for direct, low-level use and tests.

Decision D5 (confirmed by Aila; the requirements update is still pending): when
several Commands arrive in one cycle, the latest one wins. Every ``submit``
before the cycle's ``select`` replaces the pending Command, so ``select``
applies the last Command received in that cycle. Each replaced Command is
counted in ``commands_superseded``, is never applied and is not kept:
``select`` clears the pending Command, so nothing carries over to a later
cycle, where D6 applies again.
"""

from __future__ import annotations

import logging
import math
from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from enum import Enum
from typing import Any, Dict, Optional

from .protocol import ApprovedCommand, ClassifiedLine, LineKind

log = logging.getLogger("simulator.velocity")

# The team's confirmed initial value (decision D20). Callers pass the value to
# VelocitySelector from Config. The selector has no default.
INITIAL_COMMAND_STALE_TIMEOUT_CYCLES = 5


class CommandState(Enum):
    FRESH = "fresh"
    NO_NEW_COMMAND = "no_new_command"
    STALE = "stale"
    CONNECTION_LOST = "connection_lost"


class PolicyPendingError(RuntimeError):
    """A freshness policy is needed but the team has not decided it (D6)."""


class ConnectionStateError(RuntimeError):
    """A Command was submitted while Connection A is reported down."""


@dataclass(frozen=True)
class Velocity:
    """A velocity chosen by a FreshnessPolicy. Not a Command."""

    vx: float
    vy: float


class FreshnessPolicy(ABC):
    """Chooses the velocity for cycles without a fresh Command (D6: see HoldStillPolicy)."""

    @abstractmethod
    def velocity(self, state: CommandState, last_command: ApprovedCommand) -> Velocity:
        """Return the velocity for NO_NEW_COMMAND, STALE or CONNECTION_LOST."""


class HoldStillPolicy(FreshnessPolicy):
    """Decision D6: hold the arm still whenever the approved Command is missing or stale.

    Returns zero velocity for every non-fresh state and never reads
    ``last_command``, so an old Command is never repeated or reused.
    """

    def velocity(self, state: CommandState, last_command: ApprovedCommand) -> Velocity:
        return Velocity(0.0, 0.0)


class UnresolvedFreshnessPolicy(FreshnessPolicy):
    """Refuses to choose a velocity. The selector's low-level default (see module docstring)."""

    def velocity(self, state: CommandState, last_command: ApprovedCommand) -> Velocity:
        raise PolicyPendingError(
            f"no freshness policy is configured for state {state.value!r} "
            "(UnresolvedFreshnessPolicy refuses to choose; inject a policy such as HoldStillPolicy)"
        )


_ISSUER = object()


@dataclass(frozen=True)
class SelectedVelocity:
    """The velocity to apply this cycle. Only VelocitySelector can create it."""

    vx: float
    vy: float
    state: CommandState
    _issuer: Any = field(default=None, repr=False, compare=False)

    def __post_init__(self) -> None:
        if self._issuer is not _ISSUER:
            raise TypeError("SelectedVelocity can only be created by VelocitySelector.select")


def _finite_pair(vx: Any, vy: Any, what: str) -> tuple:
    for name, value in (("vx", vx), ("vy", vy)):
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            raise ValueError(f"{what}: {name} is not a number")
    try:
        fx, fy = float(vx), float(vy)
    except OverflowError:
        raise ValueError(f"{what}: value is out of float range") from None
    if not (math.isfinite(fx) and math.isfinite(fy)):
        raise ValueError(f"{what}: value is not finite")
    return fx, fy


class VelocitySelector:
    def __init__(self, stale_timeout_cycles: int, policy: Optional[FreshnessPolicy] = None) -> None:
        if isinstance(stale_timeout_cycles, bool) or not isinstance(stale_timeout_cycles, int) or stale_timeout_cycles < 0:
            raise ValueError("stale_timeout_cycles must be a non-negative integer")
        self._timeout = stale_timeout_cycles
        self._policy = policy if policy is not None else UnresolvedFreshnessPolicy()
        self._last = ApprovedCommand(0.0, 0.0)  # 4A.10
        self._age = 0
        self._pending: Optional[ApprovedCommand] = None
        self._superseded = 0
        self._state: Optional[CommandState] = None
        self._events: Dict[CommandState, int] = {
            CommandState.NO_NEW_COMMAND: 0,
            CommandState.STALE: 0,
            CommandState.CONNECTION_LOST: 0,
        }

    @property
    def event_counts(self) -> Dict[CommandState, int]:
        """Cycles without a fresh Command so far, by state. One count per logged event."""
        return dict(self._events)

    @property
    def commands_superseded(self) -> int:
        """Commands replaced by a later Command in the same cycle and never applied (D5)."""
        return self._superseded

    @property
    def state(self) -> Optional[CommandState]:
        """State of the most recent select(), or None before the first cycle."""
        return self._state

    @property
    def command_age(self) -> int:
        return self._age

    @property
    def last_command(self) -> ApprovedCommand:
        return self._last

    def submit(self, command: ApprovedCommand) -> None:
        """Offer a decoded Command for the next select(). Accepts nothing else.

        D5: a later Command in the same cycle replaces the pending one, which is
        counted as superseded. Validation happens first, so a rejected Command
        never replaces a valid one.
        """
        if not isinstance(command, ApprovedCommand):
            raise TypeError(f"only an ApprovedCommand can drive the arm, got {type(command).__name__}")
        _finite_pair(command.vx, command.vy, "ApprovedCommand")
        if self._pending is not None:
            self._superseded += 1
        self._pending = command

    def accept(self, classified: ClassifiedLine) -> bool:
        """Submit the Command of a classified Connection A line, if it has one.

        Invalid and misdirected lines (including Proposals and Telemetry) are
        ignored and change nothing. Returns True only if a Command was submitted.
        """
        if classified.kind is not LineKind.COMMAND or classified.command is None:
            return False
        self.submit(classified.command)
        return True

    def select(self, connected: bool) -> SelectedVelocity:
        """Advance one cycle and return the velocity to apply in it."""
        if self._pending is not None:
            if not connected:
                raise ConnectionStateError("a Command is pending but Connection A is reported down")
            self._last = self._pending
            self._pending = None
            self._age = 0
            self._state = CommandState.FRESH
            vx, vy = _finite_pair(self._last.vx, self._last.vy, "ApprovedCommand")
            return SelectedVelocity(vx, vy, CommandState.FRESH, _issuer=_ISSUER)

        self._age += 1
        if not connected:
            state = CommandState.CONNECTION_LOST
        elif self._age <= self._timeout:
            state = CommandState.NO_NEW_COMMAND
        else:
            state = CommandState.STALE
        self._state = state

        chosen = self._policy.velocity(state, self._last)
        if not isinstance(chosen, Velocity):
            raise TypeError("a FreshnessPolicy must return a Velocity")
        vx, vy = _finite_pair(chosen.vx, chosen.vy, "FreshnessPolicy velocity")
        self._events[state] += 1
        log.warning(
            "approved Command %s: state=%s age=%d timeout=%d velocity=(%s, %s)",
            "stale" if state is CommandState.STALE else "missing",
            state.value,
            self._age,
            self._timeout,
            vx,
            vy,
        )
        return SelectedVelocity(vx, vy, state, _issuer=_ISSUER)
