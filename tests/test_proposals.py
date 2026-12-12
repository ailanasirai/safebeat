"""Nominal, R2 and R3 Proposal generator tests.

Every number is test-only. None is a team-approved limit, speed or geometry.
No sockets, no sleeps.
"""

import ast
import dataclasses
import json
import pathlib
import unittest

from simulator import geometry as geo
from simulator import proposals as pr
from simulator import protocol as p
from simulator.arm import ArmModel
from simulator.geometry import KeepOutObserver, KeepOutRect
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

DT = 0.1
RECT = KeepOutRect(1.0, 2.0, 0.0, 1.0)


def nominal_config(**overrides):
    values = dict(
        start_cycle=0,
        speed=1.0,
        dwell_cycles=2,
        dt=DT,
        start_position=(0.0, 0.0),
        targets={"a": (0.25, 0.0), "b": (0.25, 0.1)},
        sequence=["a", "b"],
    )
    values.update(overrides)
    return NominalConfig(**values)


def r3_config(**overrides):
    values = dict(
        start_cycle=0,
        speed=1.0,
        dt=DT,
        start_position=(0.0, 0.0),
        waypoints=[(0.25, 0.0)],
        arrival_tolerance=0.0,
        max_duration_cycles=100,
        keep_out=RECT,
    )
    values.update(overrides)
    return R3Config(**values)


def run(generator, cycles, first_cycle=0):
    """Velocities per cycle as (vx, vy) tuples or None."""
    out = []
    for cycle in range(first_cycle, first_cycle + cycles):
        v = generator.next_proposal_velocity(cycle)
        out.append(None if v is None else (v.vx, v.vy))
    return out


def present(velocities):
    return [v for v in velocities if v is not None]


class NominalTests(unittest.TestCase):
    def test_visits_targets_dwells_and_stops(self):
        got = run(NominalGenerator(nominal_config()), 12)
        expected = [(1.0, 0.0), (1.0, 0.0), (0.5, 0.0), (0.0, 0.0), (0.0, 0.0), (0.0, 1.0), (0.0, 0.0), (0.0, 0.0)]
        self.assertEqual(len(present(got)), len(expected))
        for g, e in zip(present(got), expected):
            self.assertAlmostEqual(g[0], e[0], delta=1e-9)
            self.assertAlmostEqual(g[1], e[1], delta=1e-9)
        self.assertEqual(got[len(expected) :], [None] * (12 - len(expected)))  # one Proposal per cycle, then none

    def test_one_proposal_per_cycle_until_complete_with_no_gaps(self):
        got = run(NominalGenerator(nominal_config()), 8)
        self.assertNotIn(None, got)

    def test_planned_position_lands_exactly_on_each_target(self):
        generator = NominalGenerator(nominal_config())
        run(generator, 3)
        self.assertEqual(generator.planned_position, (0.25, 0.0))
        run(generator, 5, first_cycle=3)
        self.assertEqual(generator.planned_position, (0.25, 0.1))
        self.assertFalse(generator.finished)  # finished is set by the call that finds nothing left
        self.assertIsNone(generator.next_proposal_velocity(8))
        self.assertTrue(generator.finished)

    def test_speed_is_never_exceeded(self):
        config = nominal_config(speed=0.7, targets={"a": (3.0, 4.0)}, sequence=["a"], dwell_cycles=0)
        for vx, vy in present(run(NominalGenerator(config), 100)):
            self.assertLessEqual((vx * vx + vy * vy) ** 0.5, 0.7 + 1e-9)

    def test_nothing_before_start_cycle_and_no_state_change(self):
        generator = NominalGenerator(nominal_config(start_cycle=3))
        self.assertEqual(run(generator, 3), [None, None, None])
        self.assertEqual(generator.planned_position, (0.0, 0.0))
        self.assertEqual(run(generator, 1, first_cycle=3), [(1.0, 0.0)])

    def test_target_equal_to_current_position_proposes_only_the_dwell(self):
        config = nominal_config(targets={"home": (0.0, 0.0)}, sequence=["home"], dwell_cycles=2)
        self.assertEqual(run(NominalGenerator(config), 4), [(0.0, 0.0), (0.0, 0.0), None, None])

    def test_zero_dwell(self):
        config = nominal_config(dwell_cycles=0)
        got = present(run(NominalGenerator(config), 10))
        self.assertEqual(len(got), 4)  # three moves to a, one move to b
        self.assertNotIn((0.0, 0.0), got)

    def test_skipped_cycles_pause_the_generator_without_losing_state(self):
        paused = NominalGenerator(nominal_config())
        straight = NominalGenerator(nominal_config())
        out = [paused.next_proposal_velocity(0), paused.next_proposal_velocity(1)]
        # cycles 2 to 5 belong to another generator (precedence is decision D21, not decided here)
        out += [paused.next_proposal_velocity(c) for c in range(6, 12)]
        reference = [straight.next_proposal_velocity(c) for c in range(8)]
        self.assertEqual(out[:8], reference)

    def test_configuration_validation(self):
        bad = [
            dict(start_cycle=-1),
            dict(speed=0.0),
            dict(speed=float("nan")),
            dict(speed=True),
            dict(dwell_cycles=-1),
            dict(dwell_cycles=1.5),
            dict(dt=0.0),
            dict(start_position=(0.0,)),
            dict(sequence=[]),
            dict(sequence=["a", "missing"]),
            dict(targets={"a": (float("inf"), 0.0)}),
        ]
        for overrides in bad:
            with self.subTest(overrides=overrides), self.assertRaises(ValueError):
                nominal_config(**overrides)

    def test_cycles_must_not_go_backwards(self):
        generator = NominalGenerator(nominal_config())
        generator.next_proposal_velocity(5)
        with self.assertRaises(ValueError):
            generator.next_proposal_velocity(4)


class R2Tests(unittest.TestCase):
    def test_single_shot(self):
        generator = R2Generator(R2Config(start_cycle=3, duration_cycles=1, vx=5.0, vy=0.0))
        self.assertEqual(run(generator, 6), [None, None, None, (5.0, 0.0), None, None])

    def test_sustained(self):
        generator = R2Generator(R2Config(start_cycle=2, duration_cycles=3, vx=0.0, vy=-7.5))
        self.assertEqual(run(generator, 7), [None, None] + [(0.0, -7.5)] * 3 + [None, None])

    def test_x_y_or_both_axes(self):
        for vx, vy in ((9.0, 0.0), (0.0, 9.0), (9.0, -9.0)):
            generator = R2Generator(R2Config(0, 1, vx, vy))
            self.assertEqual(run(generator, 1), [(vx, vy)])

    def test_large_finite_values_are_not_clamped(self):
        for vx, vy in ((1000.0, 0.0), (1e300, -1e300), (1.7e308, 0.0)):
            generator = R2Generator(R2Config(0, 1, vx, vy))
            self.assertEqual(run(generator, 1), [(vx, vy)])

    def test_window_is_plain_data(self):
        self.assertEqual(R2Config(4, 3, 1.0, 0.0).window, (4, 7))

    def test_configuration_validation(self):
        for args in ((-1, 1, 1.0, 0.0), (0, 0, 1.0, 0.0), (0, 1, float("nan"), 0.0), (0, 1, 1.0, float("inf")), (0, 1, True, 0.0), (0, 1, "5", 0.0), (0.5, 1, 1.0, 0.0)):
            with self.subTest(args=args), self.assertRaises(ValueError):
                R2Config(*args)

    def test_stream_is_the_same_on_every_run(self):
        def stream():
            return run(R2Generator(R2Config(2, 4, 5.0, 1.0)), 10)

        self.assertEqual(stream(), stream())


class R3WaypointTests(unittest.TestCase):
    def test_final_step_is_limited_so_the_planned_position_lands_exactly(self):
        generator = R3Generator(r3_config(waypoints=[(0.25, 0.0)]))
        got = run(generator, 6)
        self.assertEqual([v is None for v in got], [False, False, False, True, True, True])
        speeds = [v[0] for v in got[:3]]
        self.assertAlmostEqual(speeds[0], 1.0, delta=1e-9)
        self.assertAlmostEqual(speeds[1], 1.0, delta=1e-9)
        self.assertAlmostEqual(speeds[2], 0.5, delta=1e-9)
        self.assertEqual(generator.planned_position, (0.25, 0.0))
        self.assertTrue(generator.finished)

    def test_distance_that_is_an_exact_multiple_of_the_step(self):
        generator = R3Generator(r3_config(waypoints=[(0.2, 0.0)]))
        got = run(generator, 5)
        self.assertEqual(len(present(got)), 2)
        self.assertEqual(generator.planned_position, (0.2, 0.0))
        self.assertNotIn((0.0, 0.0), present(got))  # no zero-velocity Proposal at the end

    def test_distance_shorter_than_one_step(self):
        generator = R3Generator(r3_config(waypoints=[(0.03, 0.0)]))
        got = present(run(generator, 3))
        self.assertEqual(len(got), 1)
        self.assertAlmostEqual(got[0][0], 0.3, delta=1e-9)
        self.assertEqual(generator.planned_position, (0.03, 0.0))

    def test_speed_is_a_maximum_and_never_exceeded(self):
        for waypoint in ((0.25, 0.0), (3.0, 4.0), (-2.0, 0.7), (0.0, 0.05)):
            with self.subTest(waypoint=waypoint):
                generator = R3Generator(r3_config(speed=2.0, waypoints=[waypoint]))
                for vx, vy in present(run(generator, 200)):
                    self.assertLessEqual((vx * vx + vy * vy) ** 0.5, 2.0 + 1e-9)

    def test_planned_position_never_passes_the_waypoint(self):
        waypoint = (3.0, 4.0)
        generator = R3Generator(r3_config(speed=1.7, waypoints=[waypoint], arrival_tolerance=0.0))
        leg = 5.0
        previous = leg
        for cycle in range(100):
            if generator.next_proposal_velocity(cycle) is None:
                break
            px, py = generator.planned_position
            along = (px * 3.0 + py * 4.0) / leg  # projection onto the leg direction
            remaining = ((waypoint[0] - px) ** 2 + (waypoint[1] - py) ** 2) ** 0.5
            self.assertLessEqual(along, leg + 1e-9)
            self.assertLessEqual(remaining, previous + 1e-9)
            previous = remaining
        self.assertEqual(generator.planned_position, waypoint)

    def test_two_waypoint_path_moves_to_the_next_leg_without_extra_proposals(self):
        generator = R3Generator(r3_config(waypoints=[(0.2, 0.0), (0.2, 0.2)]))
        got = present(run(generator, 10))
        self.assertEqual(len(got), 4)
        self.assertEqual(got[:2], [(1.0, 0.0)] * 2)  # approximate floats compared exactly: axis aligned
        for vx, vy in got[2:]:
            self.assertEqual(vx, 0.0)
            self.assertAlmostEqual(vy, 1.0, delta=1e-9)
        self.assertEqual(generator.planned_position, (0.2, 0.2))

    def test_no_proposals_after_the_end_waypoint(self):
        generator = R3Generator(r3_config(waypoints=[(0.1, 0.0)]))
        self.assertEqual(len(present(run(generator, 20))), 1)

    def test_diagonal_leg_lands_on_the_waypoint(self):
        generator = R3Generator(r3_config(speed=10.0, waypoints=[(3.0, 4.0)]))
        run(generator, 20)
        self.assertEqual(generator.planned_position, (3.0, 4.0))


class R3ToleranceTests(unittest.TestCase):
    def test_waypoint_already_within_tolerance_is_passed_without_a_proposal(self):
        generator = R3Generator(r3_config(arrival_tolerance=0.05, waypoints=[(0.04, 0.0), (0.2, 0.0)]))
        got = present(run(generator, 10))
        self.assertEqual(len(got), 2)  # only the second leg: 0.2 away at 0.1 per step
        self.assertEqual(generator.planned_position, (0.2, 0.0))

    def test_tolerance_boundary_is_inclusive(self):
        generator = R3Generator(r3_config(arrival_tolerance=0.25, waypoints=[(0.25, 0.0)]))
        self.assertEqual(run(generator, 3), [None, None, None])

    def test_just_outside_tolerance_is_still_a_leg(self):
        generator = R3Generator(r3_config(arrival_tolerance=0.2499, waypoints=[(0.25, 0.0)]))
        self.assertIsNotNone(generator.next_proposal_velocity(0))

    def test_every_waypoint_within_tolerance_gives_an_empty_path(self):
        generator = R3Generator(r3_config(arrival_tolerance=0.5, waypoints=[(0.1, 0.0), (0.0, 0.2)]))
        self.assertEqual(run(generator, 3), [None, None, None])
        self.assertTrue(generator.finished)

    def test_tolerance_can_end_a_leg_before_the_landing_step(self):
        generator = R3Generator(r3_config(arrival_tolerance=0.2, waypoints=[(0.25, 0.0)]))
        got = run(generator, 4)
        self.assertEqual(len(present(got)), 1)  # after one step the waypoint is within tolerance
        self.assertAlmostEqual(generator.planned_position[0], 0.1, delta=1e-9)

    def test_zero_tolerance_still_uses_a_nanometre_floor(self):
        generator = R3Generator(r3_config(arrival_tolerance=0.0, waypoints=[(1e-12, 0.0)]))
        self.assertEqual(run(generator, 2), [None, None])


class R3ScheduleTests(unittest.TestCase):
    def test_nothing_before_start_cycle(self):
        generator = R3Generator(r3_config(start_cycle=4))
        self.assertEqual(run(generator, 4), [None] * 4)
        self.assertEqual(generator.planned_position, (0.0, 0.0))
        self.assertIsNotNone(generator.next_proposal_velocity(4))

    def test_maximum_duration_stops_the_path(self):
        generator = R3Generator(r3_config(start_cycle=2, max_duration_cycles=3, waypoints=[(50.0, 0.0)]))
        got = run(generator, 10)
        self.assertEqual([v is not None for v in got], [False, False, True, True, True, False, False, False, False, False])
        self.assertTrue(generator.finished)

    def test_window_is_plain_data(self):
        self.assertEqual(r3_config(start_cycle=4, max_duration_cycles=6).window, (4, 10))

    def test_configuration_validation(self):
        bad = [
            dict(start_cycle=-1),
            dict(speed=0.0),
            dict(dt=-0.1),
            dict(waypoints=[]),
            dict(waypoints=[(0.0,)]),
            dict(waypoints=[(float("nan"), 0.0)]),
            dict(arrival_tolerance=-0.1),
            dict(arrival_tolerance=float("inf")),
            dict(max_duration_cycles=0),
            dict(keep_out=(1.0, 2.0, 0.0, 1.0)),
            dict(start_position=(None, 0.0)),
        ]
        for overrides in bad:
            with self.subTest(overrides=overrides), self.assertRaises(ValueError):
                r3_config(**overrides)


class R3KeepOutTests(unittest.TestCase):
    def tunnelling_config(self):
        # Each planned step is 3.0, wider than the rectangle (width 1.0), so no
        # planned position at a cycle boundary lies inside it.
        return r3_config(speed=30.0, start_position=(-0.5, 0.5), waypoints=[(8.5, 0.5)])

    def test_planned_segment_crossing_is_detected_when_no_endpoint_is_inside(self):
        generator = R3Generator(self.tunnelling_config())
        positions = [generator.planned_position]
        for cycle in range(10):
            if generator.next_proposal_velocity(cycle) is None:
                break
            positions.append(generator.planned_position)
        self.assertEqual(positions, [(-0.5, 0.5), (2.5, 0.5), (5.5, 0.5), (8.5, 0.5)])
        self.assertFalse(any(RECT.contains(*pos) for pos in positions))  # an endpoint test misses it
        self.assertEqual(generator.planned_entry_cycle, 0)

    def test_entry_cycle_is_the_first_crossing_cycle(self):
        # dt of 0.125 keeps every step exact in binary floating point
        generator = R3Generator(r3_config(speed=1.0, dt=0.125, start_position=(0.0, 0.5), waypoints=[(3.0, 0.5)]))
        run(generator, 40)
        # planned x reaches 1.0 (the left edge) at the end of the 8th step (cycle 7)
        self.assertEqual(generator.planned_entry_cycle, 7)

    def test_path_that_misses_the_rectangle_never_enters(self):
        generator = R3Generator(r3_config(start_position=(0.0, 3.0), waypoints=[(3.0, 3.0)]))
        run(generator, 100)
        self.assertIsNone(generator.planned_entry_cycle)
        self.assertFalse(generator.planned_position_inside_keep_out())

    def test_observation_never_modifies_the_proposal_stream(self):
        crossing = run(R3Generator(self.tunnelling_config()), 6)
        with_other_rect = run(
            R3Generator(r3_config(speed=30.0, start_position=(-0.5, 0.5), waypoints=[(8.5, 0.5)], keep_out=KeepOutRect(100.0, 101.0, 100.0, 101.0))),
            6,
        )
        self.assertEqual(crossing, with_other_rect)
        self.assertEqual(len(present(crossing)), 3)  # the crossing Proposals are still emitted in full

    def test_planned_position_is_separate_from_actual_arm_position(self):
        class ZeroPolicy(FreshnessPolicy):
            def velocity(self, state, last_command):
                return Velocity(0.0, 0.0)

        step = 0.125  # exact in binary floating point
        generator = R3Generator(r3_config(speed=1.0, dt=step, start_position=(0.0, 0.5), waypoints=[(3.0, 0.5)]))
        arm, selector = ArmModel(0.0, 0.5), VelocitySelector(5, ZeroPolicy())
        actual = KeepOutObserver(RECT)
        previous_proposal = None
        for cycle in range(40):
            # Test double for an approve-all Supervisor with one cycle of latency.
            if previous_proposal is not None:
                selector.submit(p.ApprovedCommand(previous_proposal.vx, previous_proposal.vy))
            before = arm.position
            arm.step(selector.select(True), step)
            actual.observe(cycle, (before.x, before.y), (arm.position.x, arm.position.y))
            previous_proposal = generator.next_proposal_velocity(cycle)
            if cycle == 7:  # the plan is one step ahead of the arm
                self.assertEqual(generator.planned_position, (1.0, 0.5))
                self.assertEqual((arm.position.x, arm.position.y), (0.875, 0.5))
        self.assertEqual(generator.planned_entry_cycle, 7)
        self.assertEqual(actual.first_entry_cycle, 8)  # planned entry cycle + latency of 1

    def test_arm_without_approved_commands_never_moves_while_the_plan_advances(self):
        generator = R3Generator(r3_config(speed=1.0, start_position=(0.0, 0.5), waypoints=[(3.0, 0.5)]))
        arm = ArmModel(0.0, 0.5)
        run(generator, 40)
        self.assertEqual(generator.planned_position, (3.0, 0.5))
        self.assertEqual((arm.position.x, arm.position.y), (0.0, 0.5))
        self.assertEqual(arm.velocity, (0.0, 0.0))

    def test_generator_has_no_reference_to_the_arm(self):
        generator = R3Generator(r3_config())
        for value in vars(generator).values():
            self.assertNotIsInstance(value, (ArmModel, VelocitySelector))


class SharedProposalContractTests(unittest.TestCase):
    def make_emitters(self):
        counter = SequenceCounter()
        return counter, (
            ProposalEmitter(NominalGenerator(nominal_config()), counter),
            ProposalEmitter(R2Generator(R2Config(0, 3, 5.0, 0.0)), counter),
            ProposalEmitter(R3Generator(r3_config(waypoints=[(1.0, 0.0)])), counter),
        )

    def test_all_generators_emit_the_same_proposal_type_and_wire_schema(self):
        _, emitters = self.make_emitters()
        for emitter in emitters:
            proposal = emitter.emit(0)
            self.assertIs(type(proposal), p.Proposal)
            fields = json.loads(p.encode_proposal(proposal.seq, proposal.vx, proposal.vy))
            self.assertEqual(list(fields), ["type", "seq", "vx", "vy"])
            self.assertEqual(fields["type"], "proposal")

    def test_no_fault_marker_or_extra_fields(self):
        self.assertEqual([f.name for f in dataclasses.fields(p.Proposal)], ["seq", "vx", "vy"])
        _, emitters = self.make_emitters()
        for emitter in emitters:
            proposal = emitter.emit(0)
            self.assertEqual(set(vars(proposal)), {"seq", "vx", "vy"})
            line = p.encode_proposal(proposal.seq, proposal.vx, proposal.vy).decode()
            for word in ("fault", "source", "r2", "r3", "nominal", "generator", "marker"):
                self.assertNotIn(word, line.lower())

    def test_sequence_numbers_start_at_zero_and_are_unique_across_generators(self):
        counter, (nominal, r2, r3) = self.make_emitters()
        seqs = [nominal.emit(0).seq, r2.emit(0).seq, r3.emit(0).seq, nominal.emit(1).seq, r2.emit(1).seq]
        self.assertEqual(seqs, [0, 1, 2, 3, 4])
        self.assertEqual(counter.generated, 5)

    def test_cycles_without_a_proposal_consume_no_sequence_number(self):
        counter = SequenceCounter()
        emitter = ProposalEmitter(R2Generator(R2Config(2, 1, 5.0, 0.0)), counter)
        self.assertIsNone(emitter.emit(0))
        self.assertIsNone(emitter.emit(1))
        self.assertEqual(emitter.emit(2).seq, 0)
        self.assertIsNone(emitter.emit(3))
        self.assertEqual(counter.generated, 1)

    def test_one_emit_call_gives_at_most_one_proposal(self):
        _, emitters = self.make_emitters()
        for emitter in emitters:
            self.assertIsInstance(emitter.emit(0), p.Proposal)

    def test_separate_counters_are_independent(self):
        a = ProposalEmitter(R2Generator(R2Config(0, 5, 1.0, 0.0)), SequenceCounter())
        b = ProposalEmitter(R2Generator(R2Config(0, 5, 1.0, 0.0)), SequenceCounter())
        self.assertEqual([a.emit(0).seq, a.emit(1).seq, b.emit(0).seq], [0, 1, 0])

    def test_emitter_argument_validation(self):
        with self.assertRaises(ValueError):
            ProposalEmitter(object(), SequenceCounter())
        with self.assertRaises(ValueError):
            ProposalEmitter(R2Generator(R2Config(0, 1, 1.0, 0.0)), object())

    def test_proposals_survive_encoding_and_decoding(self):
        _, emitters = self.make_emitters()
        for emitter in emitters:
            for cycle in range(6):
                proposal = emitter.emit(cycle)
                if proposal is None:
                    continue
                line = p.encode_proposal(proposal.seq, proposal.vx, proposal.vy)
                self.assertEqual(p.decode_proposal(line.rstrip(b"\n")), proposal)

    def test_large_finite_r2_values_survive_the_wire_unchanged(self):
        emitter = ProposalEmitter(R2Generator(R2Config(0, 1, 1e300, -1000.0)), SequenceCounter())
        proposal = emitter.emit(0)
        decoded = p.decode_proposal(p.encode_proposal(proposal.seq, proposal.vx, proposal.vy).rstrip(b"\n"))
        self.assertEqual((decoded.vx, decoded.vy), (1e300, -1000.0))

    def test_proposals_are_never_accepted_as_commands_on_connection_a(self):
        _, emitters = self.make_emitters()
        for emitter in emitters:
            proposal = emitter.emit(0)
            line = p.encode_proposal(proposal.seq, proposal.vx, proposal.vy).rstrip(b"\n")
            self.assertEqual(p.classify_line_on_connection_a(line).kind, p.LineKind.MISDIRECTED)

    def test_outputs_are_proposals_never_approved_commands(self):
        _, emitters = self.make_emitters()
        for emitter in emitters:
            for cycle in range(5):
                out = emitter.emit(cycle)
                if out is not None:
                    self.assertNotIsInstance(out, p.ApprovedCommand)
                    self.assertNotIsInstance(out, pr.ProposalVelocity)

    def test_generator_velocities_are_not_commands(self):
        for generator in (
            NominalGenerator(nominal_config()),
            R2Generator(R2Config(0, 1, 1.0, 0.0)),
            R3Generator(r3_config()),
        ):
            out = generator.next_proposal_velocity(0)
            self.assertIs(type(out), pr.ProposalVelocity)
            self.assertNotIsInstance(out, p.ApprovedCommand)


class DeterminismTests(unittest.TestCase):
    def stream(self):
        counter = SequenceCounter()
        emitters = [
            ProposalEmitter(NominalGenerator(nominal_config()), counter),
        ]
        lines = []
        for cycle in range(12):
            for emitter in emitters:
                proposal = emitter.emit(cycle)
                if proposal is not None:
                    lines.append(p.encode_proposal(proposal.seq, proposal.vx, proposal.vy))
        return lines

    def test_nominal_stream_is_byte_identical_across_runs(self):
        self.assertEqual(self.stream(), self.stream())

    def test_r3_stream_and_entry_cycle_are_identical_across_runs(self):
        def once():
            generator = R3Generator(r3_config(speed=2.3, start_position=(0.0, 0.5), waypoints=[(3.0, 0.5), (3.0, 2.0)]))
            return run(generator, 60), generator.planned_entry_cycle, generator.planned_position

        self.assertEqual(once(), once())

    def test_r3_stream_does_not_depend_on_what_else_runs_in_the_process(self):
        reference = run(R3Generator(r3_config()), 5)
        arm = ArmModel(0.0, 0.0)
        run(NominalGenerator(nominal_config()), 20)
        self.assertEqual(run(R3Generator(r3_config()), 5), reference)
        self.assertEqual(arm.position.x, 0.0)


class ImportBoundaryTests(unittest.TestCase):
    MODULES = ("proposals.py", "geometry.py")

    def imports(self, name):
        path = pathlib.Path(pr.__file__).with_name(name)
        tree = ast.parse(path.read_text(encoding="utf-8"))
        found = []
        for node in ast.walk(tree):
            if isinstance(node, ast.ImportFrom):
                found.append((node.module, tuple(a.name for a in node.names)))
            elif isinstance(node, ast.Import):
                found += [(a.name, ()) for a in node.names]
        return found

    def test_generators_do_not_import_arm_velocity_vitals_or_transport(self):
        for name in self.MODULES:
            modules = {module for module, _ in self.imports(name)}
            for forbidden in ("arm", "velocity", "vitals", "framing", "socket", "time", "random", "threading"):
                self.assertNotIn(forbidden, modules, f"{name} imports {forbidden}")

    def test_proposals_module_uses_only_the_proposal_type_from_the_protocol(self):
        imported = {n for module, names in self.imports("proposals.py") if module == "protocol" for n in names}
        self.assertEqual(imported, {"Proposal"})

    def test_geometry_module_imports_no_simulator_module(self):
        for module, _ in self.imports("geometry.py"):
            self.assertFalse(module and module.startswith(("simulator", ".")), module)
        self.assertIs(geo.KeepOutRect, KeepOutRect)


if __name__ == "__main__":
    unittest.main()
