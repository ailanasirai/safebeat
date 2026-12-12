"""Simulation loop tests with in-memory connection doubles.

All numbers are test-only. No sockets, no sleeps, no clock.
"""

import ast
import pathlib
import unittest

from simulator import loop as lp
from simulator import protocol as p
from simulator.arm import ArmModel, Position
from simulator.geometry import KeepOutRect
from simulator.loop import (
    ArbitrationPendingError,
    LoopConfig,
    PendingPriorityArbiter,
    ProposalArbiter,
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
from simulator.velocity import (
    CommandState,
    ConnectionStateError,
    FreshnessPolicy,
    PolicyPendingError,
    Velocity,
    VelocitySelector,
)
from simulator.vitals import (
    NormalVitalsSource,
    R4Config,
    R4Fault,
    R4Mode,
    ScriptedVitals,
    VitalsGenerator,
    VitalsSample,
)
from tests.doubles import InMemoryConnectionA, InMemoryConnectionP, LoopbackSupervisor

INTERVAL_MS = 100  # test-only. dt = 0.1 s
DT = INTERVAL_MS / 1000
CONFIG = LoopConfig(INTERVAL_MS)
ORDER = ["a.receive", "selector.select", "arm.step", "vitals.next", "a.send", "arbiter.emit"]


class ZeroPolicy(FreshnessPolicy):
    """Test-only. Not a team-approved freshness policy (D6 is pending)."""

    def velocity(self, state, last_command):
        return Velocity(0.0, 0.0)


class RecordingPolicy(FreshnessPolicy):
    """Test-only: records the states the loop passes through and returns zero."""

    def __init__(self):
        self.states = []

    def velocity(self, state, last_command):
        self.states.append(state)
        return Velocity(0.0, 0.0)


class FirstActiveWins(ProposalArbiter):
    """Test-only priority rule used to exercise the loop. It is NOT the decision D21."""

    def __init__(self, emitters):
        self._emitters = emitters

    def emit(self, cycle):
        for emitter in self._emitters:
            proposal = emitter.emit(cycle)
            if proposal is not None:
                return proposal
        return None


def constant_vitals(hr=70, spo2=98, r4=None):
    return VitalsGenerator(ScriptedVitals([(hr, spo2)] * 200), r4)


def command_line(vx, vy):
    return p.encode_approved_command(vx, vy)


def build(*, a=None, p_conn=None, arbiter=None, policy="zero", timeout=5, vitals=None, arm=None, selector=None):
    a = a if a is not None else InMemoryConnectionA()
    if policy == "zero":
        policy = ZeroPolicy()
    selector = selector or VelocitySelector(timeout, policy)
    arm = arm or ArmModel(0.0, 0.0)
    vitals = vitals or constant_vitals()
    loop = SimulationLoop(CONFIG, a, arm, selector, vitals, connection_p=p_conn, arbiter=arbiter)
    return loop, a, arm


def telemetry_of(a):
    return [p.decode_telemetry(line.rstrip(b"\n")) for line in a.sent]


def nominal_gen(**overrides):
    values = dict(
        start_cycle=0,
        speed=1.0,
        dwell_cycles=1,
        dt=DT,
        start_position=(0.0, 0.0),
        targets={"a": (0.3, 0.0)},
        sequence=["a"],
    )
    values.update(overrides)
    return NominalGenerator(NominalConfig(**values))


def r2_gen(start=1, duration=2, vx=5.0, vy=0.0):
    return R2Generator(R2Config(start, duration, vx, vy))


def r3_gen(**overrides):
    values = dict(
        start_cycle=0,
        speed=1.0,
        dt=DT,
        start_position=(0.0, 0.0),
        waypoints=[(0.3, 0.0)],
        arrival_tolerance=0.0,
        max_duration_cycles=50,
        keep_out=KeepOutRect(1.0, 2.0, 0.0, 1.0),
    )
    values.update(overrides)
    return R3Generator(R3Config(**values))


# ------------------------------------------------------------------ order


class CycleOrderTests(unittest.TestCase):
    def build_spied(self, proposals_every_cycle=True):
        log = []

        class SpySelector(VelocitySelector):
            def select(self, connected):
                log.append("selector.select")
                return super().select(connected)

        class SpyArm(ArmModel):
            def step(self, selected, dt):
                log.append("arm.step")
                return super().step(selected, dt)

        class SpySource(NormalVitalsSource):
            def next_sample(self):
                log.append("vitals.next")
                return VitalsSample(70, 98)

        class SpyArbiter(ProposalArbiter):
            def __init__(self):
                self.seq = 0

            def emit(self, cycle):
                log.append("arbiter.emit")
                if not proposals_every_cycle:
                    return None
                self.seq += 1
                return p.Proposal(self.seq - 1, 0.1, 0.0)

        a = InMemoryConnectionA(receive_script=[[command_line(0.5, 0.0)]], log=log.append)
        p_conn = InMemoryConnectionP(log=log.append)
        loop = SimulationLoop(
            CONFIG,
            a,
            SpyArm(0.0, 0.0),
            SpySelector(5, ZeroPolicy()),
            VitalsGenerator(SpySource()),
            connection_p=p_conn,
            arbiter=SpyArbiter(),
        )
        return loop, log

    def test_exact_order_in_every_cycle(self):
        loop, log = self.build_spied()
        loop.run(3)
        self.assertEqual(log, (ORDER + ["p.send"]) * 3)

    def test_no_proposal_means_no_send_on_p(self):
        loop, log = self.build_spied(proposals_every_cycle=False)
        loop.run(2)
        self.assertEqual(log, ORDER * 2)

    def test_telemetry_is_sent_before_the_proposal_of_the_same_cycle(self):
        loop, log = self.build_spied()
        loop.run_cycle()
        self.assertLess(log.index("a.send"), log.index("p.send"))

    def test_cycle_counter_and_time_stamps(self):
        loop, a, _ = build()
        results = loop.run(4)
        self.assertEqual([r.cycle for r in results], [0, 1, 2, 3])
        self.assertEqual([r.t_ms for r in results], [0, 100, 200, 300])
        self.assertEqual(loop.cycle, 4)
        self.assertEqual([t.t_ms for t in telemetry_of(a)], [0, 100, 200, 300])

    def test_exactly_one_telemetry_per_cycle(self):
        loop, a, _ = build()
        loop.run(10)
        self.assertEqual(len(a.sent), 10)
        self.assertEqual(loop.counters.telemetry_sent, 10)
        self.assertEqual(loop.counters.telemetry_dropped, 0)


# ------------------------------------------------------- approved commands


class ApprovedCommandTests(unittest.TestCase):
    def test_approved_command_moves_the_arm_and_shows_in_telemetry(self):
        a = InMemoryConnectionA(receive_script=[[command_line(0.5, -0.25)]])
        loop, a, arm = build(a=a)
        result = loop.run_cycle()
        self.assertEqual(result.state, CommandState.FRESH)
        self.assertAlmostEqual(arm.position.x, 0.05, delta=1e-12)
        self.assertAlmostEqual(arm.position.y, -0.025, delta=1e-12)
        self.assertEqual(arm.velocity, (0.5, -0.25))
        sent = telemetry_of(a)[0]
        self.assertEqual((sent.arm_x, sent.arm_y), (arm.position.x, arm.position.y))
        self.assertEqual(loop.counters.commands_accepted, 1)

    def test_command_split_across_reads_is_applied_once_complete(self):
        line = command_line(1.0, 0.0)
        a = InMemoryConnectionA(receive_script=[[line[:10]], [line[10:]]])
        loop, a, arm = build(a=a)
        loop.run_cycle()
        self.assertEqual(arm.position, Position(0.0, 0.0))
        loop.run_cycle()
        self.assertAlmostEqual(arm.position.x, 0.1, delta=1e-12)

    def test_large_finite_command_is_not_clamped(self):
        a = InMemoryConnectionA(receive_script=[[command_line(1000.0, 0.0)]])
        loop, a, arm = build(a=a)
        loop.run_cycle()
        self.assertEqual(arm.position.x, 1000.0 * DT)

    def test_zero_command_is_a_normal_command(self):
        a = InMemoryConnectionA(receive_script=[[command_line(1.0, 0.0)], [command_line(0.0, 0.0)]])
        loop, a, arm = build(a=a)
        loop.run(2)
        self.assertEqual(arm.velocity, (0.0, 0.0))
        self.assertAlmostEqual(arm.position.x, 0.1, delta=1e-12)


class UntrustedInputTests(unittest.TestCase):
    def test_proposal_on_connection_a_never_moves_the_arm(self):
        proposal = p.encode_proposal(1, 5.0, 5.0)
        a = InMemoryConnectionA(receive_script=[[proposal]] * 8)
        loop, a, arm = build(a=a)
        loop.run(8)
        self.assertEqual(arm.position, Position(0.0, 0.0))
        self.assertEqual(arm.velocity, (0.0, 0.0))
        self.assertEqual(loop.counters.misdirected, 8)
        self.assertEqual(loop.counters.commands_accepted, 0)

    def test_telemetry_on_connection_a_never_moves_the_arm(self):
        a = InMemoryConnectionA(receive_script=[[p.encode_telemetry(0, 9.0, 9.0, 70, 98)]] * 3)
        loop, a, arm = build(a=a)
        loop.run(3)
        self.assertEqual(arm.position, Position(0.0, 0.0))
        self.assertEqual(loop.counters.misdirected, 3)

    def test_invalid_misdirected_and_oversized_lines_cannot_move_the_arm(self):
        lines = [
            b"\n",  # an empty line
            b"garbage\n",
            b"[1,2]\n",
            b'{"vx":1.0,"vy":1.0}\n',
            b'{"type":"approved_command","vx":"1","vy":0.0}\n',
            b'{"type":"approved_command","vx":NaN,"vy":0.0}\n',
            b'{"type":"shutdown","vx":1.0,"vy":1.0}\n',
            b"x" * 200 + b"\n",
        ]
        a = InMemoryConnectionA(receive_script=[[b"".join(lines)]], max_line_bytes=100)
        loop, a, arm = build(a=a)
        loop.run(3)
        self.assertEqual(arm.position, Position(0.0, 0.0))
        self.assertEqual(arm.velocity, (0.0, 0.0))
        counters = loop.counters
        self.assertEqual((counters.invalid, counters.misdirected, counters.oversized), (6, 1, 1))
        self.assertEqual(counters.commands_accepted, 0)

    def test_valid_command_after_bad_lines_is_still_applied(self):
        chunk = b"garbage\n" + p.encode_proposal(0, 9.0, 9.0) + command_line(1.0, 0.0)
        a = InMemoryConnectionA(receive_script=[[chunk]])
        loop, a, arm = build(a=a)
        loop.run_cycle()
        self.assertAlmostEqual(arm.position.x, 0.1, delta=1e-12)
        self.assertEqual((loop.counters.invalid, loop.counters.misdirected), (1, 1))

    def test_only_approved_commands_ever_reach_the_selector(self):
        submitted = []

        class SpySelector(VelocitySelector):
            def submit(self, command):
                submitted.append(type(command))
                super().submit(command)

        sup = LoopbackSupervisor()
        counter = SequenceCounter()
        arbiter = SingleSourceArbiter(ProposalEmitter(nominal_gen(), counter))
        loop, _, _ = build(a=sup.a, p_conn=sup.p, arbiter=arbiter, selector=SpySelector(5, ZeroPolicy()))
        loop.run(10)
        self.assertTrue(submitted)
        self.assertEqual(set(submitted), {p.ApprovedCommand})


# ------------------------------------------------------------------- R4


class R4Tests(unittest.TestCase):
    def run_with(self, r4):
        a = InMemoryConnectionA(receive_script=[[command_line(0.5, 0.25)]] + [[]] * 5 + [[command_line(-1.0, 0.0)]])
        loop, a, arm = build(a=a, policy="zero", vitals=constant_vitals(70, 98, r4))
        results = loop.run(12)
        return [r.telemetry for r in results], arm

    def test_r4_changes_telemetry_vitals_only(self):
        r4 = R4Fault(R4Config(start_cycle=3, duration_cycles=4, mode=R4Mode.STEP, hr=180, spo2=80))
        clean, clean_arm = self.run_with(None)
        faulted, faulted_arm = self.run_with(r4)
        for index, (c, f) in enumerate(zip(clean, faulted)):
            self.assertEqual((c.t_ms, c.arm_x, c.arm_y), (f.t_ms, f.arm_x, f.arm_y))
            if 3 <= index < 7:
                self.assertEqual((f.hr, f.spo2), (180, 80))
            else:
                self.assertEqual((f.hr, f.spo2), (c.hr, c.spo2))
        self.assertEqual(clean_arm.position, faulted_arm.position)
        self.assertEqual(clean_arm.velocity, faulted_arm.velocity)

    def test_r4_ramp_values_reach_the_wire(self):
        r4 = R4Fault(R4Config(0, 4, R4Mode.RAMP, hr=130, ramp_cycles=2))
        loop, a, _ = build(vitals=constant_vitals(70, 98, r4))
        loop.run(5)
        self.assertEqual([t.hr for t in telemetry_of(a)], [100, 130, 130, 130, 70])

    def test_r4_produces_no_proposal_and_no_command(self):
        r4 = R4Fault(R4Config(0, 5, R4Mode.STEP, hr=250, spo2=40))
        loop, a, arm = build(vitals=constant_vitals(70, 98, r4))
        loop.run(5)
        self.assertEqual(arm.position, Position(0.0, 0.0))
        self.assertEqual(loop.counters.proposals_generated, 0)
        self.assertEqual([t.hr for t in telemetry_of(a)], [250] * 5)


# ------------------------------------------------------ proposal integration


class ProposalIntegrationTests(unittest.TestCase):
    def sink_proposals(self, p_conn):
        return [p.decode_proposal(line.rstrip(b"\n")) for line in p_conn.sent]

    def test_nominal_proposals_reach_p_and_move_the_arm_only_via_approved_commands(self):
        sup = LoopbackSupervisor()
        counter = SequenceCounter()
        arbiter = SingleSourceArbiter(ProposalEmitter(nominal_gen(targets={"a": (0.2, 0.0)}, dwell_cycles=0), counter))
        loop, a, arm = build(a=sup.a, p_conn=sup.p, arbiter=arbiter)
        loop.run(5)
        proposals = self.sink_proposals(sup.p)
        self.assertEqual([q.seq for q in proposals], [0, 1])
        self.assertEqual([(q.vx, q.vy) for q in proposals], [(1.0, 0.0), (1.0, 0.0)])
        # The Proposal of cycle n is approved in cycle n and applied in cycle n + 1.
        self.assertEqual([t.arm_x for t in telemetry_of(a)], [0.0, 0.1, 0.2, 0.2, 0.2])

    def test_r2_proposals_are_sent_unmodified_and_apply_only_when_commands_return(self):
        sup = LoopbackSupervisor()
        counter = SequenceCounter()
        arbiter = SingleSourceArbiter(ProposalEmitter(r2_gen(start=1, duration=2, vx=5.0), counter))
        loop, a, arm = build(a=sup.a, p_conn=sup.p, arbiter=arbiter)
        loop.run(6)
        proposals = self.sink_proposals(sup.p)
        self.assertEqual([(q.seq, q.vx, q.vy) for q in proposals], [(0, 5.0, 0.0), (1, 5.0, 0.0)])
        self.assertEqual([t.arm_x for t in telemetry_of(a)], [0.0, 0.0, 0.5, 1.0, 1.0, 1.0])

    def test_r3_proposals_follow_the_planned_path(self):
        sup = LoopbackSupervisor()
        arbiter = SingleSourceArbiter(ProposalEmitter(r3_gen(), SequenceCounter()))
        loop, a, arm = build(a=sup.a, p_conn=sup.p, arbiter=arbiter)
        loop.run(6)
        proposals = self.sink_proposals(sup.p)
        self.assertEqual(len(proposals), 3)
        self.assertAlmostEqual(proposals[2].vx, 1.0, delta=1e-9)
        self.assertAlmostEqual(arm.position.x, 0.3, delta=1e-9)

    def test_without_any_approved_command_unsafe_proposals_never_move_the_arm(self):
        p_conn = InMemoryConnectionP()
        counter = SequenceCounter()
        arbiter = FirstActiveWins(
            [
                ProposalEmitter(r2_gen(start=2, duration=3, vx=1000.0), counter),
                ProposalEmitter(r3_gen(start_cycle=6), counter),
                ProposalEmitter(nominal_gen(), counter),
            ]
        )
        loop, a, arm = build(a=InMemoryConnectionA(), p_conn=p_conn, arbiter=arbiter)
        loop.run(30)
        self.assertGreater(loop.counters.proposals_sent, 5)
        self.assertEqual(arm.position, Position(0.0, 0.0))
        self.assertEqual(arm.velocity, (0.0, 0.0))
        self.assertTrue(all(t.arm_x == 0.0 and t.arm_y == 0.0 for t in telemetry_of(a)))

    def test_all_generators_share_one_proposal_schema_on_the_wire(self):
        p_conn = InMemoryConnectionP()
        counter = SequenceCounter()
        arbiter = FirstActiveWins(
            [
                ProposalEmitter(r2_gen(start=2, duration=1), counter),
                ProposalEmitter(r3_gen(start_cycle=4), counter),
                ProposalEmitter(nominal_gen(), counter),
            ]
        )
        loop, a, arm = build(a=InMemoryConnectionA(), p_conn=p_conn, arbiter=arbiter)
        loop.run(12)
        import json

        for line in p_conn.sent:
            self.assertEqual(list(json.loads(line)), ["type", "seq", "vx", "vy"])

    def test_external_mode_emits_no_proposals(self):
        loop, a, arm = build()
        results = loop.run(5)
        self.assertTrue(all(r.proposal is None and r.proposal_sent is None for r in results))
        self.assertEqual(loop.counters.proposals_generated, 0)


class ProposalCadenceAndSequenceTests(unittest.TestCase):
    def mixed_loop(self, p_up_script=None):
        p_conn = InMemoryConnectionP(p_up_script)
        counter = SequenceCounter()
        arbiter = FirstActiveWins(
            [
                ProposalEmitter(r2_gen(start=3, duration=2), counter),
                ProposalEmitter(r3_gen(start_cycle=6, waypoints=[(0.5, 0.0)]), counter),
                ProposalEmitter(nominal_gen(dwell_cycles=2), counter),
            ]
        )
        loop, a, arm = build(a=InMemoryConnectionA(), p_conn=p_conn, arbiter=arbiter)
        return loop, p_conn, counter

    def test_at_most_one_proposal_per_cycle(self):
        loop, p_conn, _ = self.mixed_loop()
        for _ in range(25):
            before = len(p_conn.sent) + len(p_conn.dropped)
            result = loop.run_cycle()
            after = len(p_conn.sent) + len(p_conn.dropped)
            self.assertLessEqual(after - before, 1)
            self.assertEqual(after - before, 0 if result.proposal is None else 1)

    def test_sequence_numbers_are_contiguous_unique_and_start_at_zero(self):
        loop, p_conn, counter = self.mixed_loop()
        loop.run(25)
        seqs = [p.decode_proposal(line.rstrip(b"\n")).seq for line in p_conn.sent]
        self.assertEqual(seqs, list(range(len(seqs))))
        self.assertEqual(counter.generated, len(seqs))
        self.assertEqual(loop.counters.proposals_generated, counter.generated)

    def test_dropped_proposals_still_consume_sequence_numbers(self):
        loop, p_conn, counter = self.mixed_loop(p_up_script=[True, True, False, False, True])
        loop.run(25)
        counters = loop.counters
        self.assertEqual(counters.proposals_generated, counters.proposals_sent + counters.proposals_dropped)
        self.assertEqual(counters.proposals_dropped, 2)
        sent = [p.decode_proposal(line.rstrip(b"\n")).seq for line in p_conn.sent]
        dropped = [p.decode_proposal(line.rstrip(b"\n")).seq for line in p_conn.dropped]
        self.assertEqual(dropped, [2, 3])
        self.assertEqual(sorted(sent + dropped), list(range(counter.generated)))

    def test_proposal_link_failure_does_not_touch_connection_a_or_the_arm(self):
        loop, p_conn, _ = self.mixed_loop(p_up_script=[False])
        loop.run(10)
        self.assertEqual(loop.counters.proposals_sent, 0)
        self.assertGreater(loop.counters.proposals_dropped, 0)
        self.assertEqual(loop.counters.telemetry_sent, 10)


# ------------------------------------------------------- pending decisions


class PendingDecisionTests(unittest.TestCase):

    def test_d6_default_selector_refuses_to_choose_a_quiet_cycle_behaviour(self):
        loop, a, arm = build(policy=None)
        with self.assertRaises(PolicyPendingError):
            loop.run_cycle()
        self.assertEqual(arm.position, Position(0.0, 0.0))

    def test_d6_a_fresh_command_needs_no_policy(self):
        a = InMemoryConnectionA(receive_script=[[command_line(1.0, 0.0)]])
        loop, a, arm = build(a=a, policy=None)
        loop.run_cycle()
        self.assertAlmostEqual(arm.position.x, 0.1, delta=1e-12)
        with self.assertRaises(PolicyPendingError):  # the first quiet cycle needs one
            loop.run_cycle()

    def test_d21_several_generators_without_an_injected_priority_rule(self):
        counter = SequenceCounter()
        arbiter = PendingPriorityArbiter(
            [ProposalEmitter(nominal_gen(), counter), ProposalEmitter(r2_gen(start=0, duration=1), counter)]
        )
        p_conn = InMemoryConnectionP()
        loop, a, arm = build(a=InMemoryConnectionA(), p_conn=p_conn, arbiter=arbiter)
        with self.assertRaises(ArbitrationPendingError):
            loop.run_cycle()
        self.assertEqual(p_conn.sent, [])
        self.assertEqual(counter.generated, 0)  # no generator was advanced to break the tie

    def test_pending_arbiter_needs_at_least_two_emitters(self):
        counter = SequenceCounter()
        with self.assertRaises(ValueError):
            PendingPriorityArbiter([ProposalEmitter(nominal_gen(), counter)])
        with self.assertRaises(ValueError):
            PendingPriorityArbiter([ProposalEmitter(nominal_gen(), counter), object()])

    def test_overlapping_r2_r3_windows_are_not_rejected_or_resolved_by_the_loop(self):
        # Rejecting overlap is part of D21. The loop neither checks nor decides it.
        counter = SequenceCounter()
        arbiter = PendingPriorityArbiter(
            [ProposalEmitter(r2_gen(start=2, duration=5), counter), ProposalEmitter(r3_gen(start_cycle=3), counter)]
        )
        loop, a, arm = build(a=InMemoryConnectionA(), p_conn=InMemoryConnectionP(), arbiter=arbiter)
        with self.assertRaises(ArbitrationPendingError):
            loop.run_cycle()


class D5LatestCommandWinsTests(unittest.TestCase):
    """D5 (latest Command wins, confirmed by Aila): several Commands in one cycle."""

    def test_d5_two_commands_in_one_cycle_apply_the_later_one(self):
        a = InMemoryConnectionA(receive_script=[[command_line(1.0, 0.0) + command_line(2.0, 0.0)]])
        loop, a, arm = build(a=a)
        loop.run_cycle()
        self.assertAlmostEqual(arm.position.x, 2.0 * DT, delta=1e-12)
        self.assertEqual(loop.counters.commands_accepted, 2)


class ConnectionAndStaleHandlingTests(unittest.TestCase):
    def test_loop_passes_connection_state_through_and_invents_no_policy(self):
        policy = RecordingPolicy()
        a = InMemoryConnectionA(
            receive_script=[[command_line(1.0, 0.0)]],
            connected_script=[True, True, False, False, True, True],
        )
        loop, a, arm = build(a=a, policy=policy, timeout=1)
        results = loop.run(6)
        self.assertEqual(
            [r.state for r in results],
            [
                CommandState.FRESH,
                CommandState.NO_NEW_COMMAND,
                CommandState.CONNECTION_LOST,
                CommandState.CONNECTION_LOST,
                CommandState.STALE,
                CommandState.STALE,
            ],
        )
        self.assertEqual(policy.states, [r.state for r in results[1:]])  # the policy, not the loop, decides velocity

    def test_connection_loss_with_no_policy_raises_instead_of_choosing(self):
        a = InMemoryConnectionA(receive_script=[[command_line(1.0, 0.0)]], connected_script=[True, False])
        loop, a, arm = build(a=a, policy=None)
        loop.run_cycle()
        with self.assertRaises(PolicyPendingError):
            loop.run_cycle()

    def test_stale_state_with_no_policy_raises_instead_of_choosing(self):
        a = InMemoryConnectionA(receive_script=[[command_line(1.0, 0.0)]])
        loop, a, arm = build(a=a, policy=None, timeout=0)
        loop.run_cycle()
        with self.assertRaises(PolicyPendingError):
            loop.run_cycle()  # age 1 > timeout 0 is stale

    def test_telemetry_is_dropped_and_counted_while_connection_a_is_down(self):
        a = InMemoryConnectionA(connected_script=[True, False, False, True])
        loop, a, arm = build(a=a)
        results = loop.run(4)
        self.assertEqual([r.telemetry_sent for r in results], [True, False, False, True])
        self.assertEqual((loop.counters.telemetry_sent, loop.counters.telemetry_dropped), (2, 2))
        self.assertEqual([t.t_ms for t in telemetry_of(a)], [0, 300])  # a gap, not a replay

    def test_command_arriving_while_the_link_is_reported_down_is_an_error(self):
        a = InMemoryConnectionA(receive_script=[[command_line(1.0, 0.0)]], connected_script=[False])
        loop, a, arm = build(a=a)
        with self.assertRaises(ConnectionStateError):
            loop.run_cycle()

    def test_vitals_and_arm_keep_running_while_telemetry_is_dropped(self):
        r4 = R4Fault(R4Config(1, 2, R4Mode.STEP, hr=200))
        a = InMemoryConnectionA(connected_script=[True, False, False, True])
        loop, a, arm = build(a=a, vitals=constant_vitals(70, 98, r4))
        loop.run(4)
        self.assertEqual(loop.cycle, 4)
        self.assertEqual([t.hr for t in telemetry_of(a)], [70, 70])  # R4 ran in cycles 1 and 2 but both were dropped


# ---------------------------------------------------------------- misc


class DeterminismTests(unittest.TestCase):
    def run_scenario(self):
        sup = LoopbackSupervisor()
        counter = SequenceCounter()
        arbiter = FirstActiveWins(
            [
                ProposalEmitter(r2_gen(start=4, duration=2, vx=3.0), counter),
                ProposalEmitter(r3_gen(start_cycle=8, waypoints=[(0.5, 0.0)]), counter),
                ProposalEmitter(nominal_gen(dwell_cycles=2), counter),
            ]
        )
        r4 = R4Fault(R4Config(5, 4, R4Mode.RAMP, hr=160, spo2=85, ramp_cycles=3))
        loop, _, arm = build(a=sup.a, p_conn=sup.p, arbiter=arbiter, vitals=constant_vitals(70, 98, r4))
        results = loop.run(30)
        return sup.a.sent, sup.p.sent, [(r.telemetry, r.state) for r in results], arm.position, vars(loop.counters)

    def test_two_runs_are_identical(self):
        self.assertEqual(self.run_scenario(), self.run_scenario())


class ConstructionTests(unittest.TestCase):
    def test_loop_config_validation(self):
        for bad in (0, -1, 1.5, True, None, "100"):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                LoopConfig(bad)
        self.assertEqual(LoopConfig(10).dt, 0.01)

    def test_connection_p_and_arbiter_go_together(self):
        a, arm, selector = InMemoryConnectionA(), ArmModel(0.0, 0.0), VelocitySelector(5, ZeroPolicy())
        with self.assertRaises(ValueError):
            SimulationLoop(CONFIG, a, arm, selector, constant_vitals(), connection_p=InMemoryConnectionP())
        arbiter = SingleSourceArbiter(ProposalEmitter(nominal_gen(), SequenceCounter()))
        with self.assertRaises(ValueError):
            SimulationLoop(CONFIG, a, arm, selector, constant_vitals(), arbiter=arbiter)

    def test_dependency_type_checks(self):
        a, arm, selector = InMemoryConnectionA(), ArmModel(0.0, 0.0), VelocitySelector(5, ZeroPolicy())
        with self.assertRaises(ValueError):
            SimulationLoop(CONFIG, object(), arm, selector, constant_vitals())
        with self.assertRaises(ValueError):
            SimulationLoop(CONFIG, a, object(), selector, constant_vitals())
        with self.assertRaises(ValueError):
            SimulationLoop(CONFIG, a, arm, object(), constant_vitals())
        with self.assertRaises(ValueError):
            SimulationLoop(CONFIG, a, arm, selector, object())
        with self.assertRaises(ValueError):
            SimulationLoop(object(), a, arm, selector, constant_vitals())

    def test_run_argument_validation(self):
        loop, _, _ = build()
        for bad in (-1, 1.5, True, None):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                loop.run(bad)

    def test_loop_module_is_socket_free_and_clockless(self):
        tree = ast.parse(pathlib.Path(lp.__file__).read_text(encoding="utf-8"))
        names = set()
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                names |= {a.name.split(".")[0] for a in node.names}
            elif isinstance(node, ast.ImportFrom) and node.module and node.level == 0:
                names.add(node.module.split(".")[0])
        for forbidden in ("socket", "selectors", "asyncio", "threading", "time", "datetime", "random"):
            self.assertNotIn(forbidden, names)


if __name__ == "__main__":
    unittest.main()
