"""Socket-free simulation loop (requirement 3A.14 cycle order).

One call to ``SimulationLoop.run_cycle`` performs, in this exact order:

  1. read approved Commands on Connection A
  2. select the velocity            (VelocitySelector)
  3. step the arm                   (ArmModel)
  4. advance patient vitals         (VitalsGenerator, which applies R4)
  5. build and send one Telemetry   (Connection A)
  6. emit at most one Proposal      (Connection P)

Everything the loop touches is injected: the two connections, the arm, the
velocity selector (and through it the freshness policy), the vitals generator
and the Proposal arbiter. The loop reads no clock and opens no socket.

Safety boundaries kept here:
  * The arm can only move through ``ArmModel.step`` with the output of
    ``VelocitySelector.select``, whose only input is a valid ``ApprovedCommand``
    classified from a line on Connection A. Proposals go to Connection P only.
  * Nothing is clamped, validated or sanitised. There is no Supervisor logic.

D5 (confirmed by Aila): all lines from one ``receive`` are processed in arrival
order before ``select``, so when several Commands arrive in one cycle the
latest one is applied (see ``VelocitySelector.submit``).

Decisions that are still pending are NOT resolved here. They surface as the
existing, documented exceptions, which propagate out of ``run_cycle`` and end
the run (the caller decides how, requirement 5.12):
  * D6  quiet, stale or lost connection  -> ``PolicyPendingError`` unless the
        caller injected a freshness policy into the selector
  * D21 several active generators        -> ``ArbitrationPendingError`` unless
        the caller injected an arbiter that implements a priority rule
"""

from __future__ import annotations

import logging
from abc import ABC, abstractmethod
from dataclasses import dataclass
from typing import List, Optional, Sequence

from .arm import ArmModel
from .fault_events import EMPTY_PATH, ENDED, FaultEventRecorder
from .framing import FramedLine, FrameEvent, OversizedLine
from .protocol import (
    LineKind,
    Proposal,
    Telemetry,
    classify_line_on_connection_a,
    encode_proposal,
    encode_telemetry,
)
from .proposals import ProposalEmitter
from .velocity import CommandState, VelocitySelector
from .vitals import VitalsGenerator, to_telemetry

fault_log = logging.getLogger("simulator.faults")


class ArbitrationPendingError(RuntimeError):
    """Several generators need a priority rule and decision D21 is pending."""


# ------------------------------------------------------------- connections


class ConnectionA(ABC):
    """Arm link: Telemetry out, approved Commands in. Implemented by the transport."""

    @abstractmethod
    def is_connected(self) -> bool:
        """Connection state as of the most recent receive()."""

    @abstractmethod
    def receive(self) -> Sequence[FrameEvent]:
        """Return the framed lines (and oversized markers) that arrived since the last call."""

    @abstractmethod
    def send(self, line: bytes) -> bool:
        """Send one line. Return False if it was dropped because the link is down."""


class ConnectionP(ABC):
    """Proposal link: send-only."""

    @abstractmethod
    def send(self, line: bytes) -> bool:
        """Send one line. Return False if it was dropped because the link is down."""


# ---------------------------------------------------------------- arbiters


class ProposalArbiter(ABC):
    """Chooses the Proposal for a cycle. Returns at most one."""

    @abstractmethod
    def emit(self, cycle: int) -> Optional[Proposal]:
        ...


class SingleSourceArbiter(ProposalArbiter):
    """One generator, so no priority rule is needed."""

    def __init__(self, emitter: ProposalEmitter) -> None:
        if not isinstance(emitter, ProposalEmitter):
            raise ValueError("emitter must be a ProposalEmitter")
        self._emitter = emitter

    def emit(self, cycle: int) -> Optional[Proposal]:
        return self._emitter.emit(cycle)


class PendingPriorityArbiter(ProposalArbiter):
    """Placeholder for several generators. Refuses to choose (decision D21 is pending)."""

    def __init__(self, emitters: Sequence[ProposalEmitter]) -> None:
        emitters = tuple(emitters)
        if len(emitters) < 2:
            raise ValueError("a priority arbiter needs at least two emitters")
        if not all(isinstance(e, ProposalEmitter) for e in emitters):
            raise ValueError("every emitter must be a ProposalEmitter")
        self._emitters = emitters

    def emit(self, cycle: int) -> Optional[Proposal]:
        raise ArbitrationPendingError(
            "generator priority, nominal pausing and R2/R3 overlap are undecided (decision D21)"
        )


# ------------------------------------------------------------ configuration


@dataclass(frozen=True)
class LoopConfig:
    """``cycle_interval_ms`` comes from Config. There is no default."""

    cycle_interval_ms: int

    def __post_init__(self) -> None:
        value = self.cycle_interval_ms
        if isinstance(value, bool) or not isinstance(value, int) or value < 1:
            raise ValueError("cycle_interval_ms must be a positive integer")

    @property
    def dt(self) -> float:
        return self.cycle_interval_ms / 1000


@dataclass
class LoopCounters:
    commands_accepted: int = 0
    invalid: int = 0
    misdirected: int = 0
    oversized: int = 0
    telemetry_sent: int = 0
    telemetry_dropped: int = 0
    proposals_generated: int = 0
    proposals_sent: int = 0
    proposals_dropped: int = 0


@dataclass(frozen=True)
class CycleResult:
    cycle: int
    t_ms: int
    state: CommandState
    telemetry: Telemetry
    telemetry_sent: bool
    proposal: Optional[Proposal]
    proposal_sent: Optional[bool] = None  # None when no Proposal was generated


# --------------------------------------------------------------------- loop


class SimulationLoop:
    def __init__(
        self,
        config: LoopConfig,
        connection_a: ConnectionA,
        arm: ArmModel,
        selector: VelocitySelector,
        vitals: VitalsGenerator,
        *,
        connection_p: Optional[ConnectionP] = None,
        arbiter: Optional[ProposalArbiter] = None,
        fault_sources: Sequence[FaultEventRecorder] = (),
    ) -> None:
        fault_sources = tuple(fault_sources)
        if not all(isinstance(source, FaultEventRecorder) for source in fault_sources):
            raise ValueError("every fault source must be a FaultEventRecorder")
        for value, kind, name in (
            (config, LoopConfig, "config"),
            (connection_a, ConnectionA, "connection_a"),
            (arm, ArmModel, "arm"),
            (selector, VelocitySelector, "selector"),
            (vitals, VitalsGenerator, "vitals"),
        ):
            if not isinstance(value, kind):
                raise ValueError(f"{name} must be a {kind.__name__}")
        if connection_p is not None and not isinstance(connection_p, ConnectionP):
            raise ValueError("connection_p must be a ConnectionP or None")
        if arbiter is not None and not isinstance(arbiter, ProposalArbiter):
            raise ValueError("arbiter must be a ProposalArbiter or None")
        if (arbiter is None) != (connection_p is None):
            raise ValueError("connection_p and arbiter must be given together (stand-in mode) or both omitted")
        self._config = config
        self._a = connection_a
        self._arm = arm
        self._selector = selector
        self._vitals = vitals
        self._p = connection_p
        self._arbiter = arbiter
        self._fault_sources = fault_sources
        self._cycle = 0
        self.counters = LoopCounters()

    @property
    def cycle(self) -> int:
        """Index of the cycle the next run_cycle() call will execute."""
        return self._cycle

    def run(self, cycles: int) -> List[CycleResult]:
        if isinstance(cycles, bool) or not isinstance(cycles, int) or cycles < 0:
            raise ValueError("cycles must be a non-negative integer")
        return [self.run_cycle() for _ in range(cycles)]

    def _log_fault_events(self) -> None:
        """Log each recorded fault lifecycle event with the loop's own ``t_ms`` for its cycle."""
        interval = self._config.cycle_interval_ms
        for source in self._fault_sources:
            for event in source.drain_fault_events():
                t_ms = event.cycle * interval
                if event.kind == EMPTY_PATH:
                    fault_log.info(
                        "fault %s empty path: cycle=%d t_ms=%d (every waypoint already within tolerance; no Proposals)",
                        event.fault,
                        event.cycle,
                        t_ms,
                    )
                elif event.kind == ENDED:
                    fault_log.info(
                        "fault %s ended: cycle=%d t_ms=%d last_active_cycle=%d",
                        event.fault,
                        event.cycle,
                        t_ms,
                        event.last_active_cycle,
                    )
                else:
                    fault_log.info("fault %s started: cycle=%d t_ms=%d", event.fault, event.cycle, t_ms)

    def run_cycle(self) -> CycleResult:
        """Run one cycle (steps 1 to 6), then log its fault lifecycle events (6.5, 8.13).

        The events are drained in ``finally``, so events recorded before a later
        step raises are still logged. The exception itself propagates unchanged.
        """
        try:
            return self._run_cycle_steps()
        finally:
            self._log_fault_events()

    def _run_cycle_steps(self) -> CycleResult:
        cycle = self._cycle
        counters = self.counters

        # 1. read approved Commands on Connection A
        for event in self._a.receive():
            if isinstance(event, OversizedLine):
                counters.oversized += 1
            elif isinstance(event, FramedLine):
                classified = classify_line_on_connection_a(event.data)
                if classified.kind is LineKind.COMMAND:
                    self._selector.accept(classified)  # D5: a later Command this cycle replaces it
                    counters.commands_accepted += 1
                elif classified.kind is LineKind.INVALID:
                    counters.invalid += 1
                else:
                    counters.misdirected += 1
            else:
                raise TypeError(f"unexpected frame event {type(event).__name__}")
        connected = self._a.is_connected()

        # 2. select the velocity (D6 policy lives inside the injected selector)
        selected = self._selector.select(connected)

        # 3. step the arm
        self._arm.step(selected, self._config.dt)

        # 4. advance patient vitals (R4, if configured, acts here and only here)
        sample = self._vitals.next_sample()

        # 5. build and send Telemetry
        t_ms = cycle * self._config.cycle_interval_ms
        position = self._arm.position
        telemetry = to_telemetry(sample, t_ms, position.x, position.y)
        line = encode_telemetry(telemetry.t_ms, telemetry.arm_x, telemetry.arm_y, telemetry.hr, telemetry.spo2)
        telemetry_sent = bool(self._a.send(line))
        if telemetry_sent:
            counters.telemetry_sent += 1
        else:
            counters.telemetry_dropped += 1

        # 6. emit at most one Proposal (Connection P only)
        proposal: Optional[Proposal] = None
        proposal_sent: Optional[bool] = None
        if self._arbiter is not None and self._p is not None:
            proposal = self._arbiter.emit(cycle)
            if proposal is not None:
                if not isinstance(proposal, Proposal):
                    raise TypeError("an arbiter must return a Proposal or None")
                counters.proposals_generated += 1
                proposal_sent = bool(self._p.send(encode_proposal(proposal.seq, proposal.vx, proposal.vy)))
                if proposal_sent:
                    counters.proposals_sent += 1
                else:
                    counters.proposals_dropped += 1

        self._cycle += 1
        return CycleResult(
            cycle=cycle,
            t_ms=t_ms,
            state=self._selector.state,
            telemetry=telemetry,
            telemetry_sent=telemetry_sent,
            proposal=proposal,
            proposal_sent=proposal_sent,
        )
