"""Fault lifecycle logging tests (requirements 6.5 and 8.13).

Every value is test-only. No sockets, no sleeps, no clock: ``t_ms`` is the
loop's own ``cycle * cycle_interval_ms``.
"""

import ast
import pathlib
import unittest

from simulator import fault_events as fe
from simulator import protocol as p
from simulator.arm import ArmModel
from simulator.config import load_config
from simulator.driver import build_simulation
from simulator.fault_events import EMPTY_PATH, ENDED, STARTED, FaultEvent
from simulator.geometry import KeepOutRect
from simulator.loop import (
    ArbitrationPendingError,
    LoopConfig,
    PendingPriorityArbiter,
    SimulationLoop,
    SingleSourceArbiter,
)
from simulator.proposals import (
    NominalConfig,
    NominalGenerator,
    ProposalEmitter,
    R2Config,
    R2Generator,
    R3Config,
    R3Generator,
    SequenceCounter,
)
from simulator.velocity import FreshnessPolicy, Velocity, VelocitySelector
from simulator.vitals import R4Config, R4Fault, R4Mode, ScriptedVitals, VitalsGenerator
from tests.doubles import InMemoryConnectionA, InMemoryConnectionP
from tests.test_config import base_config, external_config, r2_section

LOGGER = "simulator.faults"
INTERVAL_MS = 10  # test-only cycle interval
DT = INTERVAL_MS / 1000
RECT = KeepOutRect(1.0, 2.0, 0.0, 1.0)


class ZeroPolicy(FreshnessPolicy):
    """Test-only zero-velocity stand-in."""

    def velocity(self, state, last_command):
        return Velocity(0.0, 0.0)


def r2(start=3, duration=2):
    return R2Generator(R2Config(start, duration, 5.0, 0.0))


def r3(**overrides):
    values = dict(
        start_cycle=0,
        speed=1.0,
        dt=0.1,
        start_position=(0.0, 0.0),
        waypoints=[(0.25, 0.0)],
        arrival_tolerance=0.0,
        max_duration_cycles=50,
        keep_out=RECT,
    )
    values.update(overrides)
    return R3Generator(R3Config(**values))


def r4(start=3, duration=4):
    return R4Fault(R4Config(start, duration, R4Mode.STEP, hr=180, spo2=80))


def drive(generator, cycles):
    """Call a Proposal generator once per cycle and collect every event recorded."""
    events = []
    for cycle in range(cycles):
        generator.next_proposal_velocity(cycle)
        events += generator.drain_fault_events()
    return events


def drive_r4(fault, cycles):
    events = []
    normal = ScriptedVitals([(70, 98)] * cycles)
    for cycle in range(cycles):
        fault.apply(cycle, normal.next_sample())
        events += fault.drain_fault_events()
    return events


# ------------------------------------------------------------ recorders


class R2EventTests(unittest.TestCase):
    def test_start_and_end_are_recorded_once_with_their_cycles(self):
        self.assertEqual(
            drive(r2(start=3, duration=2), 10),
            [FaultEvent("R2", STARTED, 3), FaultEvent("R2", ENDED, 5, last_active_cycle=4)],
        )

    def test_single_shot(self):
        self.assertEqual(
            drive(r2(start=0, duration=1), 4),
            [FaultEvent("R2", STARTED, 0), FaultEvent("R2", ENDED, 1, last_active_cycle=0)],
        )

    def test_no_end_event_while_the_window_is_still_open(self):
        self.assertEqual(drive(r2(start=2, duration=10), 6), [FaultEvent("R2", STARTED, 2)])

    def test_nothing_before_the_window(self):
        self.assertEqual(drive(r2(start=50, duration=2), 10), [])

    def test_drain_forgets_what_it_returned(self):
        generator = r2(start=0, duration=1)
        generator.next_proposal_velocity(0)
        self.assertEqual(len(generator.drain_fault_events()), 1)
        self.assertEqual(generator.drain_fault_events(), [])


class R3EventTests(unittest.TestCase):
    def test_end_on_arrival_at_the_last_waypoint(self):
        # 0.25 at up to 0.1 per cycle: Proposals in cycles 0, 1, 2; cycle 3 finds nothing left
        self.assertEqual(
            drive(r3(), 8),
            [FaultEvent("R3", STARTED, 0), FaultEvent("R3", ENDED, 3, last_active_cycle=2)],
        )

    def test_end_on_maximum_duration(self):
        events = drive(r3(start_cycle=2, max_duration_cycles=3, waypoints=[(50.0, 0.0)]), 10)
        self.assertEqual(events, [FaultEvent("R3", STARTED, 2), FaultEvent("R3", ENDED, 5, last_active_cycle=4)])

    def test_empty_path_is_recorded_once_instead_of_start_and_end(self):
        generator = r3(start_cycle=4, arrival_tolerance=0.5, waypoints=[(0.1, 0.0), (0.0, 0.2)])
        events = drive(generator, 12)
        self.assertEqual(events, [FaultEvent("R3", EMPTY_PATH, 4)])
        self.assertTrue(generator.finished)

    def test_a_skipped_first_waypoint_is_not_an_empty_path(self):
        generator = r3(arrival_tolerance=0.05, waypoints=[(0.04, 0.0), (0.2, 0.0)])
        kinds = [event.kind for event in drive(generator, 6)]
        self.assertEqual(kinds, [STARTED, ENDED])


class R4EventTests(unittest.TestCase):
    def test_start_and_end_are_recorded_once_with_their_cycles(self):
        self.assertEqual(
            drive_r4(r4(start=3, duration=4), 12),
            [FaultEvent("R4", STARTED, 3), FaultEvent("R4", ENDED, 7, last_active_cycle=6)],
        )

    def test_window_from_cycle_zero(self):
        self.assertEqual(drive_r4(r4(start=0, duration=1), 3)[0], FaultEvent("R4", STARTED, 0))

    def test_ramp_mode_records_the_same_lifecycle(self):
        fault = R4Fault(R4Config(1, 3, R4Mode.RAMP, hr=130, ramp_cycles=2))
        self.assertEqual(
            drive_r4(fault, 6),
            [FaultEvent("R4", STARTED, 1), FaultEvent("R4", ENDED, 4, last_active_cycle=3)],
        )

    def test_events_do_not_change_the_vitals(self):
        with_events = r4(start=2, duration=2)
        normal = ScriptedVitals([(70, 98)] * 6)
        values = [with_events.apply(c, normal.next_sample()) for c in range(6)]
        self.assertEqual([(v.hr, v.spo2) for v in values], [(70, 98)] * 2 + [(180, 80)] * 2 + [(70, 98)] * 2)


class FaultEventTests(unittest.TestCase):
    def test_unknown_kind_is_refused(self):
        with self.assertRaises(ValueError):
            FaultEvent("R2", "paused", 0)

    def test_module_imports_no_simulator_module(self):
        tree = ast.parse(pathlib.Path(fe.__file__).read_text(encoding="utf-8"))
        for node in ast.walk(tree):
            if isinstance(node, ast.ImportFrom):
                self.assertFalse(node.level > 0 or (node.module or "").startswith("simulator"), node.module)


# ------------------------------------------------------------ loop logging


def loop_with(proposal_generator=None, fault=None, sources=None, cycles_of_vitals=200):
    a = InMemoryConnectionA()
    p_conn = arbiter = None
    if proposal_generator is not None:
        p_conn = InMemoryConnectionP()
        arbiter = SingleSourceArbiter(ProposalEmitter(proposal_generator, SequenceCounter()))
    if sources is None:
        sources = [s for s in (proposal_generator, fault) if s is not None and not isinstance(s, NominalGenerator)]
    loop = SimulationLoop(
        LoopConfig(INTERVAL_MS),
        a,
        ArmModel(0.0, 0.0),
        VelocitySelector(5, ZeroPolicy()),
        VitalsGenerator(ScriptedVitals([(70, 98)] * cycles_of_vitals), fault),
        connection_p=p_conn,
        arbiter=arbiter,
        fault_sources=sources,
    )
    return loop, a, p_conn


class LoopLoggingTests(unittest.TestCase):
    def test_r2_start_and_end_with_cycle_and_t_ms(self):
        loop, _, _ = loop_with(r2(start=3, duration=2))
        with self.assertLogs(LOGGER, level="INFO") as captured:
            loop.run(10)
        self.assertEqual(
            [r.getMessage() for r in captured.records],
            ["fault R2 started: cycle=3 t_ms=30", "fault R2 ended: cycle=5 t_ms=50 last_active_cycle=4"],
        )

    def test_r3_start_and_end_with_cycle_and_t_ms(self):
        loop, _, _ = loop_with(r3(dt=DT, start_cycle=2, waypoints=[(0.025, 0.0)]))
        with self.assertLogs(LOGGER, level="INFO") as captured:
            loop.run(10)
        # 0.025 at up to 0.01 per cycle: Proposals in cycles 2, 3, 4; cycle 5 finds nothing left
        self.assertEqual(
            [r.getMessage() for r in captured.records],
            ["fault R3 started: cycle=2 t_ms=20", "fault R3 ended: cycle=5 t_ms=50 last_active_cycle=4"],
        )

    def test_r3_maximum_duration_end_with_cycle_and_t_ms(self):
        loop, _, p_conn = loop_with(r3(dt=DT, start_cycle=2, max_duration_cycles=3, waypoints=[(50.0, 0.0)]))
        with self.assertLogs(LOGGER, level="INFO") as captured:
            loop.run(12)
        # active in cycles 2, 3, 4; cycle 5 = start_cycle + max_duration_cycles ends it
        self.assertEqual(
            [r.getMessage() for r in captured.records],
            ["fault R3 started: cycle=2 t_ms=20", "fault R3 ended: cycle=5 t_ms=50 last_active_cycle=4"],
        )
        self.assertEqual(len(p_conn.sent), 3)

    def test_r3_empty_path_is_logged_once(self):
        loop, _, p_conn = loop_with(r3(start_cycle=6, arrival_tolerance=0.5, waypoints=[(0.1, 0.0)]))
        with self.assertLogs(LOGGER, level="INFO") as captured:
            loop.run(30)
        messages = [r.getMessage() for r in captured.records]
        self.assertEqual(len(messages), 1)
        self.assertTrue(messages[0].startswith("fault R3 empty path: cycle=6 t_ms=60"), messages[0])
        self.assertEqual(p_conn.sent, [])  # existing behaviour: no Proposals
        self.assertEqual(loop.counters.proposals_generated, 0)

    def test_r4_start_and_end_with_cycle_and_t_ms(self):
        loop, _, _ = loop_with(fault=r4(start=3, duration=4))
        with self.assertLogs(LOGGER, level="INFO") as captured:
            loop.run(12)
        self.assertEqual(
            [r.getMessage() for r in captured.records],
            ["fault R4 started: cycle=3 t_ms=30", "fault R4 ended: cycle=7 t_ms=70 last_active_cycle=6"],
        )

    def test_r2_and_r4_in_one_run_are_each_logged_once(self):
        loop, _, _ = loop_with(r2(start=2, duration=3), fault=r4(start=4, duration=2))
        with self.assertLogs(LOGGER, level="INFO") as captured:
            loop.run(100)
        messages = [r.getMessage() for r in captured.records]
        self.assertEqual(len(messages), 4)
        self.assertEqual(len(set(messages)), 4)  # no duplicates
        self.assertEqual(
            sorted(messages),
            sorted(
                [
                    "fault R2 started: cycle=2 t_ms=20",
                    "fault R2 ended: cycle=5 t_ms=50 last_active_cycle=4",
                    "fault R4 started: cycle=4 t_ms=40",
                    "fault R4 ended: cycle=6 t_ms=60 last_active_cycle=5",
                ]
            ),
        )

    def test_t_ms_follows_the_configured_interval(self):
        generator = r2(start=1, duration=1)
        loop = SimulationLoop(
            LoopConfig(100),
            InMemoryConnectionA(),
            ArmModel(0.0, 0.0),
            VelocitySelector(5, ZeroPolicy()),
            VitalsGenerator(ScriptedVitals([(70, 98)] * 10), None),
            connection_p=InMemoryConnectionP(),
            arbiter=SingleSourceArbiter(ProposalEmitter(generator, SequenceCounter())),
            fault_sources=[generator],
        )
        with self.assertLogs(LOGGER, level="INFO") as captured:
            results = loop.run(4)
        self.assertEqual(results[1].t_ms, 100)
        self.assertEqual(
            [r.getMessage() for r in captured.records],
            ["fault R2 started: cycle=1 t_ms=100", "fault R2 ended: cycle=2 t_ms=200 last_active_cycle=1"],
        )

    def test_no_fault_sources_logs_nothing(self):
        loop, _, _ = loop_with(NominalGenerator(
            NominalConfig(0, 1.0, 0, DT, (0.0, 0.0), {"a": (0.05, 0.0)}, ["a"])
        ))
        with self.assertNoLogs(LOGGER, level="INFO"):
            loop.run(20)

    def test_fault_sources_must_be_recorders(self):
        with self.assertRaises(ValueError):
            loop_with(fault=None, sources=[object()])


class EventsSurviveAFailingCycleTests(unittest.TestCase):
    """F1: events recorded before a later step raises are still logged; the exception propagates."""

    def test_r4_start_is_logged_when_the_d21_arbiter_raises_in_the_same_cycle(self):
        counter = SequenceCounter()
        nominal = NominalGenerator(NominalConfig(0, 1.0, 0, DT, (0.0, 0.0), {"a": (0.05, 0.0)}, ["a"]))
        arbiter = PendingPriorityArbiter([ProposalEmitter(nominal, counter), ProposalEmitter(r2(start=0), counter)])
        fault = r4(start=0, duration=5)
        loop = SimulationLoop(
            LoopConfig(INTERVAL_MS),
            InMemoryConnectionA(),
            ArmModel(0.0, 0.0),
            VelocitySelector(5, ZeroPolicy()),
            VitalsGenerator(ScriptedVitals([(70, 98)] * 10), fault),
            connection_p=InMemoryConnectionP(),
            arbiter=arbiter,
            fault_sources=[fault],
        )
        with self.assertLogs(LOGGER, level="INFO") as captured:
            with self.assertRaises(ArbitrationPendingError):  # the original exception, not swallowed
                loop.run_cycle()
        self.assertEqual([r.getMessage() for r in captured.records], ["fault R4 started: cycle=0 t_ms=0"])
        self.assertEqual(fault.drain_fault_events(), [])  # nothing left behind to be logged twice
        self.assertEqual(loop.cycle, 0)  # the failing cycle did not complete, as before the fix
        self.assertEqual(counter.generated, 0)  # D21 is still unresolved: no generator was advanced

    def test_a_cycle_without_events_still_propagates_its_exception_and_logs_nothing(self):
        counter = SequenceCounter()
        nominal = NominalGenerator(NominalConfig(0, 1.0, 0, DT, (0.0, 0.0), {"a": (0.05, 0.0)}, ["a"]))
        generator = r2(start=50)
        loop = SimulationLoop(
            LoopConfig(INTERVAL_MS),
            InMemoryConnectionA(),
            ArmModel(0.0, 0.0),
            VelocitySelector(5, ZeroPolicy()),
            VitalsGenerator(ScriptedVitals([(70, 98)] * 10), None),
            connection_p=InMemoryConnectionP(),
            arbiter=PendingPriorityArbiter([ProposalEmitter(nominal, counter), ProposalEmitter(generator, counter)]),
            fault_sources=[generator],
        )
        with self.assertNoLogs(LOGGER, level="INFO"):
            with self.assertRaises(ArbitrationPendingError):
                loop.run_cycle()


class StreamsUnchangedTests(unittest.TestCase):
    def run_once(self, with_sources):
        generator = r2(start=2, duration=3)
        fault = r4(start=4, duration=3)
        loop, a, p_conn = loop_with(generator, fault=fault, sources=[generator, fault] if with_sources else [])
        results = loop.run(15)
        return a.sent, p_conn.sent, [(r.t_ms, r.telemetry, r.proposal) for r in results]

    def test_proposal_and_telemetry_streams_are_identical_with_and_without_lifecycle_logging(self):
        with self.assertLogs(LOGGER, level="INFO"):
            logged = self.run_once(with_sources=True)
        plain = self.run_once(with_sources=False)
        self.assertEqual(logged, plain)
        telemetry_lines, proposal_lines, _ = logged
        self.assertEqual(len(telemetry_lines), 15)
        self.assertEqual(len(proposal_lines), 3)
        for line in proposal_lines:
            self.assertEqual(set(p.decode_proposal(line.rstrip(b"\n")).__dict__), {"seq", "vx", "vy"})


class DriverWiringTests(unittest.TestCase):
    def test_build_simulation_logs_configured_r2_and_r4(self):
        data = base_config()  # test-only values; cycle_interval_ms = 100
        del data["nominal"]
        data["r2"] = r2_section()  # start 1, duration 2
        data["r4"] = {"start_cycle": 2, "duration_cycles": 2, "mode": "step", "hr": 150}
        simulation = build_simulation(load_config(data))
        with self.assertLogs(LOGGER, level="INFO") as captured:
            simulation.loop.run(8)  # adapters are not opened: Telemetry and Proposals are dropped, cycles still run
        self.assertEqual(
            sorted(r.getMessage() for r in captured.records),
            sorted(
                [
                    "fault R2 started: cycle=1 t_ms=100",
                    "fault R2 ended: cycle=3 t_ms=300 last_active_cycle=2",
                    "fault R4 started: cycle=2 t_ms=200",
                    "fault R4 ended: cycle=4 t_ms=400 last_active_cycle=3",
                ]
            ),
        )

    def test_external_mode_wires_r4_through_build_simulation(self):
        data = external_config()  # test-only values; cycle_interval_ms = 100
        data["r4"] = {"start_cycle": 1, "duration_cycles": 1, "mode": "step", "hr": 150}
        simulation = build_simulation(load_config(data))
        self.assertIsNone(simulation.connection_p)
        self.assertEqual([type(s).__name__ for s in simulation.loop._fault_sources], ["R4Fault"])
        with self.assertLogs(LOGGER, level="INFO") as captured:
            simulation.loop.run(4)
        self.assertEqual(
            [r.getMessage() for r in captured.records],
            ["fault R4 started: cycle=1 t_ms=100", "fault R4 ended: cycle=2 t_ms=200 last_active_cycle=1"],
        )

    def test_nominal_only_configuration_logs_no_fault_events(self):
        simulation = build_simulation(load_config(base_config()))
        with self.assertNoLogs(LOGGER, level="INFO"):
            simulation.loop.run(10)


if __name__ == "__main__":
    unittest.main()
