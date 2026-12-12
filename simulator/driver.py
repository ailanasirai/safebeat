"""Thin driver: builds the components from a SimulatorConfig and runs cycles.

The driver only wires and sequences. Each cycle it calls
``TcpConnectionP.service()`` (accept, reconnect, drain) and then
``SimulationLoop.run_cycle()``, whose own step order is unchanged. All
behaviour lives in the existing modules.

Stopping (requirement 5.11): a cycle limit, an explicit stop condition, or an
interrupt (KeyboardInterrupt). All three close both connections and return a
``RunResult``. Any other exception, including the pending-decision exceptions
(``MultipleCommandsError`` for D5, ``ArbitrationPendingError`` for D21, and
``PolicyPendingError`` if the caller injects a policy that raises it) and
``ConnectionAExitRequested``, propagates unchanged after both connections are
closed. Mapping them to exit statuses belongs to a future entry point.

Pacing: fixed-step by default (no waiting, ``t_ms`` is cycle based). Real-time
mode is the injected ``RealTimePacer``, which sleeps to hold the configured
interval (5.4). How real-time ``t_ms`` should behave is pending under D20, and
the loop's ``t_ms`` stays cycle based in both modes.

D6 (team-confirmed): unless the caller injects another freshness policy,
``build_simulation`` uses ``HoldStillPolicy``, which holds the arm still when
the approved Command is missing or stale. Not resolved here: the D21 priority
rule is injected by the caller, and without it the loop raises when it first
needs one. The D25 nominal startup checks are not implemented.
"""

from __future__ import annotations

import time
from dataclasses import dataclass
from typing import Callable, Dict, Mapping, Optional

from .arm import ArmModel
from .config import SimulatorConfig
from .loop import (
    CycleResult,
    PendingPriorityArbiter,
    ProposalArbiter,
    SimulationLoop,
    SingleSourceArbiter,
)
from .proposals import NominalGenerator, ProposalEmitter, R2Generator, R3Generator, SequenceCounter
from .transport import TcpConnectionA, TcpConnectionP
from .velocity import FreshnessPolicy, HoldStillPolicy, VelocitySelector
from .vitals import R4Fault, ScriptedVitals, SeededVitals, VitalsGenerator

ArbiterFactory = Callable[[Mapping[str, ProposalEmitter]], ProposalArbiter]
StopCondition = Callable[[CycleResult], bool]


class RealTimePacer:
    """Sleeps so that cycle ``n`` starts no earlier than ``n * interval`` after the first.

    The clock and sleep functions are injectable for tests. Overruns are not
    caught up by skipping cycles.
    """

    def __init__(
        self,
        cycle_interval_ms: int,
        clock: Callable[[], float] = time.monotonic,
        sleep: Callable[[float], None] = time.sleep,
    ) -> None:
        if isinstance(cycle_interval_ms, bool) or not isinstance(cycle_interval_ms, int) or cycle_interval_ms < 1:
            raise ValueError("cycle_interval_ms must be a positive integer")
        self._interval = cycle_interval_ms / 1000
        self._clock = clock
        self._sleep = sleep
        self._start: Optional[float] = None
        self.overruns = 0

    def wait_for_cycle(self, cycle: int) -> None:
        now = self._clock()
        if self._start is None:
            self._start = now
            return
        due = self._start + cycle * self._interval
        delay = due - now
        if delay > 0:
            self._sleep(delay)
        elif delay < 0:
            self.overruns += 1


@dataclass(frozen=True)
class Simulation:
    """Everything ``build_simulation`` wired together."""

    config: SimulatorConfig
    loop: SimulationLoop
    connection_a: TcpConnectionA
    connection_p: Optional[TcpConnectionP]
    arm: ArmModel
    selector: VelocitySelector
    counter: Optional[SequenceCounter]
    emitters: Mapping[str, ProposalEmitter]


def build_simulation(
    config: SimulatorConfig,
    *,
    freshness_policy: Optional[FreshnessPolicy] = None,
    arbiter_factory: Optional[ArbiterFactory] = None,
) -> Simulation:
    """Wire the components. Opens no socket.

    ``freshness_policy`` defaults to ``HoldStillPolicy`` (decision D6): zero
    velocity whenever the approved Command is missing or stale.
    ``arbiter_factory`` (D21) is only consulted when two or more generators are
    configured. Without it they get ``PendingPriorityArbiter``, which raises
    ``ArbitrationPendingError`` on the first cycle.
    """
    if not isinstance(config, SimulatorConfig):
        raise ValueError("config must be a SimulatorConfig")
    if freshness_policy is not None and not isinstance(freshness_policy, FreshnessPolicy):
        raise ValueError("freshness_policy must be a FreshnessPolicy")

    arm = ArmModel(
        config.arm.initial_position[0],
        config.arm.initial_position[1],
        targets=config.arm.targets or None,
        arrival_tolerance=config.arm.arrival_tolerance if config.arm.targets else None,
    )
    policy = freshness_policy if freshness_policy is not None else HoldStillPolicy()
    selector = VelocitySelector(config.command_stale_timeout_cycles, policy)
    if config.vitals.script is not None:
        source = ScriptedVitals(config.vitals.script)
    else:
        source = SeededVitals(config.vitals.band, config.vitals.seed)
    r4 = R4Fault(config.r4) if config.r4 is not None else None
    vitals = VitalsGenerator(source, r4)
    connection_a = TcpConnectionA(config.connection_a)

    connection_p: Optional[TcpConnectionP] = None
    counter: Optional[SequenceCounter] = None
    emitters: Dict[str, ProposalEmitter] = {}
    arbiter: Optional[ProposalArbiter] = None
    fault_sources = []  # R2, R3, R4 instances whose lifecycle events the loop logs (6.5, 8.13)
    if config.proposal_source == "stand_in":
        connection_p = TcpConnectionP(config.connection_p)
        counter = SequenceCounter()
        if config.nominal is not None:
            emitters["nominal"] = ProposalEmitter(NominalGenerator(config.nominal), counter)
        if config.r2 is not None:
            r2 = R2Generator(config.r2)
            fault_sources.append(r2)
            emitters["r2"] = ProposalEmitter(r2, counter)
        if config.r3 is not None:
            r3 = R3Generator(config.r3)
            fault_sources.append(r3)
            emitters["r3"] = ProposalEmitter(r3, counter)
        if len(emitters) == 1:
            arbiter = SingleSourceArbiter(next(iter(emitters.values())))
        elif arbiter_factory is not None:
            arbiter = arbiter_factory(dict(emitters))
            if not isinstance(arbiter, ProposalArbiter):
                raise ValueError("arbiter_factory must return a ProposalArbiter")
        else:
            arbiter = PendingPriorityArbiter(list(emitters.values()))
    elif arbiter_factory is not None:
        raise ValueError("arbiter_factory is only valid with proposal_source stand_in")

    if r4 is not None:
        fault_sources.append(r4)
    loop = SimulationLoop(
        config.loop,
        connection_a,
        arm,
        selector,
        vitals,
        connection_p=connection_p,
        arbiter=arbiter,
        fault_sources=fault_sources,
    )
    return Simulation(config, loop, connection_a, connection_p, arm, selector, counter, emitters)


@dataclass(frozen=True)
class RunResult:
    cycles_run: int
    reason: str  # "cycle_limit", "stop_condition" or "interrupted"


class SimulationDriver:
    def __init__(
        self,
        loop: SimulationLoop,
        connection_a: TcpConnectionA,
        connection_p: Optional[TcpConnectionP] = None,
        *,
        pacer: Optional[RealTimePacer] = None,
    ) -> None:
        if not isinstance(loop, SimulationLoop):
            raise ValueError("loop must be a SimulationLoop")
        if not isinstance(connection_a, TcpConnectionA):
            raise ValueError("connection_a must be a TcpConnectionA")
        if connection_p is not None and not isinstance(connection_p, TcpConnectionP):
            raise ValueError("connection_p must be a TcpConnectionP or None")
        if pacer is not None and not isinstance(pacer, RealTimePacer):
            raise ValueError("pacer must be a RealTimePacer or None")
        self._loop = loop
        self._a = connection_a
        self._p = connection_p
        self._pacer = pacer
        self._closed = False

    @classmethod
    def from_simulation(cls, simulation: Simulation, *, pacer: Optional[RealTimePacer] = None) -> "SimulationDriver":
        return cls(simulation.loop, simulation.connection_a, simulation.connection_p, pacer=pacer)

    def open(self) -> None:
        """Open both connections (bind listeners). Idempotent. Closes both on failure."""
        if self._closed:
            raise RuntimeError("the driver is closed")
        try:
            self._a.open()
            if self._p is not None:
                self._p.open()
        except BaseException:
            self.close()
            raise

    def close(self) -> None:
        """Close both connections. Idempotent. Never raises for an already closed link."""
        self._closed = True
        for connection in (self._a, self._p):
            if connection is not None:
                connection.close()

    def run(self, max_cycles: Optional[int] = None, stop: Optional[StopCondition] = None) -> RunResult:
        """Run until the cycle limit, the stop condition or an interrupt. Always closes both links.

        With neither ``max_cycles`` nor ``stop`` it runs until interrupted.
        """
        if max_cycles is not None and (isinstance(max_cycles, bool) or not isinstance(max_cycles, int) or max_cycles < 0):
            raise ValueError("max_cycles must be a non-negative integer or None")
        if stop is not None and not callable(stop):
            raise ValueError("stop must be callable or None")
        cycles = 0
        try:
            self.open()
            while max_cycles is None or cycles < max_cycles:
                if self._pacer is not None:
                    self._pacer.wait_for_cycle(cycles)
                if self._p is not None:
                    self._p.service()
                result = self._loop.run_cycle()
                cycles += 1
                if stop is not None and stop(result):
                    return RunResult(cycles, "stop_condition")
            return RunResult(cycles, "cycle_limit")
        except KeyboardInterrupt:
            return RunResult(cycles, "interrupted")
        finally:
            self.close()
