"""Robot arm model tests.

Every value is test-only. No wall-clock sleeps.
"""

import unittest

from simulator import protocol as p
from simulator.arm import ArmModel, Position
from simulator.velocity import (
    CommandState,
    FreshnessPolicy,
    SelectedVelocity,
    Velocity,
    VelocitySelector,
)

DT = 0.1  # test-only cycle duration in seconds


class ZeroPolicy(FreshnessPolicy):
    """Test-only. Not a team-approved freshness policy (decision D6 pending)."""

    def velocity(self, state, last_command):
        return Velocity(0.0, 0.0)


def make(initial=(0.0, 0.0), **kwargs):
    return ArmModel(initial[0], initial[1], **kwargs), VelocitySelector(5, ZeroPolicy())


def drive(arm, selector, vx, vy, dt=DT):
    """Offer an approved command through the real decoding path and run one cycle."""
    line = p.encode_approved_command(vx, vy).rstrip(b"\n")
    assert selector.accept(p.classify_line_on_connection_a(line))
    return arm.step(selector.select(True), dt)


class InitialStateTests(unittest.TestCase):
    def test_initial_position_and_zero_velocity(self):
        arm = ArmModel(2.0, -1.5)
        self.assertEqual(arm.position, Position(2.0, -1.5))
        self.assertEqual(arm.velocity, (0.0, 0.0))

    def test_bad_initial_values_are_refused(self):
        for args in ((float("nan"), 0.0), (0.0, float("inf")), (True, 0.0), ("1", 0.0)):
            with self.subTest(args=args), self.assertRaises(ValueError):
                ArmModel(*args)


class MovementTests(unittest.TestCase):
    def test_approved_command_updates_velocity(self):
        arm, selector = make()
        drive(arm, selector, 0.1, -0.2)
        self.assertEqual(arm.velocity, (0.1, -0.2))

    def test_position_is_velocity_times_dt(self):
        arm, selector = make()
        pos = drive(arm, selector, 0.1, -0.2)
        self.assertAlmostEqual(pos.x, 0.01, delta=1e-9)
        self.assertAlmostEqual(pos.y, -0.02, delta=1e-9)

    def test_independent_x_and_y_movement(self):
        arm, selector = make((1.0, 2.0))
        self.assertEqual(drive(arm, selector, 3.0, 0.0), Position(1.0 + 3.0 * DT, 2.0))
        arm, selector = make((1.0, 2.0))
        self.assertEqual(drive(arm, selector, 0.0, -4.0), Position(1.0, 2.0 + -4.0 * DT))

    def test_zero_velocity_does_not_move(self):
        arm, selector = make((1.0, 2.0))
        self.assertEqual(drive(arm, selector, 0.0, 0.0), Position(1.0, 2.0))
        self.assertEqual(arm.velocity, (0.0, 0.0))

    def test_zero_command_stops_a_moving_arm(self):
        arm, selector = make()
        drive(arm, selector, 1.0, 1.0)
        moved = arm.position
        drive(arm, selector, 0.0, 0.0)
        self.assertEqual(arm.position, moved)
        self.assertEqual(arm.velocity, (0.0, 0.0))

    def test_negative_velocity_moves_backwards(self):
        arm, selector = make((1.0, 1.0))
        self.assertEqual(drive(arm, selector, -2.0, -2.0), Position(1.0 - 2.0 * DT, 1.0 - 2.0 * DT))

    def test_large_finite_velocity_is_not_clamped(self):
        arm, selector = make()
        drive(arm, selector, 1000.0, 0.0)
        self.assertEqual(arm.position.x, 0.0 + 1000.0 * DT)
        arm, selector = make()
        drive(arm, selector, 1e300, -1e300)
        self.assertEqual(arm.position, Position(1e300 * DT, -1e300 * DT))

    def test_no_clamp_to_any_workspace_or_region(self):
        arm, selector = make()
        for _ in range(100):
            drive(arm, selector, 50.0, 50.0)
        self.assertAlmostEqual(arm.position.x, 100 * 50.0 * DT, delta=1e-6)

    def test_dt_must_be_finite_and_positive_and_failure_changes_nothing(self):
        arm, selector = make()
        selector.submit(p.ApprovedCommand(1.0, 1.0))
        selected = selector.select(True)
        for bad in (0.0, -0.1, float("nan"), float("inf"), True, "0.1"):
            with self.subTest(dt=bad), self.assertRaises(ValueError):
                arm.step(selected, bad)
        self.assertEqual(arm.position, Position(0.0, 0.0))
        self.assertEqual(arm.velocity, (0.0, 0.0))


class DeterminismTests(unittest.TestCase):
    SEQUENCE = [(0.1, 0.0), (0.0, 0.2), (-0.3, 0.1), (0.0, 0.0), (5.0, -5.0)]

    def run_once(self):
        arm, selector = make((0.5, 0.5))
        trace = []
        for vx, vy in self.SEQUENCE * 20:
            pos = drive(arm, selector, vx, vy)
            trace.append((pos.x, pos.y, arm.velocity))
        return trace

    def test_repeated_runs_are_identical(self):
        self.assertEqual(self.run_once(), self.run_once())

    def test_result_is_independent_of_how_the_line_was_framed(self):
        from simulator.framing import FramedLine, LineFramer

        stream = b"".join(p.encode_approved_command(vx, vy) for vx, vy in self.SEQUENCE)
        framer_one = LineFramer(200)
        framer_bytes = LineFramer(200)
        whole = [e.data for e in framer_one.feed(stream)]
        pieces = []
        for byte in stream:
            pieces += [e.data for e in framer_bytes.feed(bytes([byte])) if isinstance(e, FramedLine)]
        self.assertEqual(whole, pieces)

        def run(lines):
            arm, selector = make()
            for line in lines:
                selector.accept(p.classify_line_on_connection_a(line))
                arm.step(selector.select(True), DT)
            return arm.position

        self.assertEqual(run(whole), run(pieces))


class ApprovedCommandBoundaryTests(unittest.TestCase):
    def test_step_accepts_only_a_selected_velocity(self):
        arm, _ = make()
        for bad in (
            p.Proposal(0, 5.0, 0.0),
            p.Telemetry(0, 0.0, 0.0, 72, 98),
            p.ApprovedCommand(1.0, 0.0),
            Velocity(1.0, 0.0),
            (1.0, 0.0),
            None,
        ):
            with self.subTest(type=type(bad).__name__), self.assertRaises(TypeError):
                arm.step(bad, DT)
        self.assertEqual(arm.position, Position(0.0, 0.0))
        self.assertEqual(arm.velocity, (0.0, 0.0))

    def test_selected_velocity_cannot_be_forged(self):
        arm, _ = make()
        with self.assertRaises(TypeError):
            arm.step(SelectedVelocity(1000.0, 0.0, CommandState.FRESH), DT)
        self.assertEqual(arm.position, Position(0.0, 0.0))

    def test_proposal_line_cannot_move_the_arm(self):
        arm, selector = make()
        line = p.encode_proposal(1, 5.0, 5.0).rstrip(b"\n")
        for _ in range(10):
            selector.accept(p.classify_line_on_connection_a(line))
            arm.step(selector.select(True), DT)
        self.assertEqual(arm.position, Position(0.0, 0.0))
        self.assertEqual(arm.velocity, (0.0, 0.0))

    def test_telemetry_line_cannot_move_the_arm(self):
        arm, selector = make()
        line = p.encode_telemetry(0, 9.0, 9.0, 72, 98).rstrip(b"\n")
        for _ in range(10):
            selector.accept(p.classify_line_on_connection_a(line))
            arm.step(selector.select(True), DT)
        self.assertEqual(arm.position, Position(0.0, 0.0))

    def test_invalid_and_misdirected_lines_cannot_move_the_arm(self):
        lines = [
            b"",
            b"garbage",
            b"[1,2]",
            b'{"vx":1.0,"vy":1.0}',
            b'{"type":7,"vx":1.0,"vy":1.0}',
            b'{"type":"shutdown","vx":1.0,"vy":1.0}',
            b'{"type":"approved_command","vx":1.0}',
            b'{"type":"approved_command","vx":true,"vy":1.0}',
            b'{"type":"approved_command","vx":NaN,"vy":1.0}',
            b'{"type":"approved_command","vx":Infinity,"vy":1.0}',
            b'{"type":"approved_command","vx":1e999,"vy":1.0}',
            b'{"type":"approved_command","vx":1.0,"vy":1.0,"n":"\xff"}',
        ]
        arm, selector = make()
        for line in lines:
            selector.accept(p.classify_line_on_connection_a(line))
            arm.step(selector.select(True), DT)
        self.assertEqual(arm.position, Position(0.0, 0.0))
        self.assertEqual(arm.velocity, (0.0, 0.0))

    def test_valid_command_after_bad_lines_still_applies(self):
        arm, selector = make()
        selector.accept(p.classify_line_on_connection_a(b"garbage"))
        arm.step(selector.select(True), DT)
        drive(arm, selector, 1.0, 0.0)
        self.assertEqual(arm.position, Position(1.0 * DT, 0.0))


class TargetTests(unittest.TestCase):
    def test_targets_require_a_tolerance(self):
        with self.assertRaises(ValueError):
            ArmModel(0.0, 0.0, targets={"a": (1.0, 0.0)})
        with self.assertRaises(ValueError):
            ArmModel(0.0, 0.0, targets={"a": (1.0, 0.0)}, arrival_tolerance=-1.0)

    def test_tolerance_boundary_is_inclusive(self):
        # distance is exactly 0.25 (all values are exact binary fractions)
        arm = ArmModel(0.75, 0.0, targets={"a": (1.0, 0.0)}, arrival_tolerance=0.25)
        self.assertTrue(arm.is_at_target("a"))
    def test_inside_and_outside_tolerance(self):
        inside = ArmModel(0.76, 0.0, targets={"a": (1.0, 0.0)}, arrival_tolerance=0.25)
        outside = ArmModel(0.74, 0.0, targets={"a": (1.0, 0.0)}, arrival_tolerance=0.25)
        self.assertTrue(inside.is_at_target("a"))
        self.assertFalse(outside.is_at_target("a"))
        self.assertEqual(inside.targets_within_tolerance(), ("a",))
        self.assertEqual(outside.targets_within_tolerance(), ())

    def test_unknown_target_is_an_error(self):
        arm = ArmModel(0.0, 0.0, targets={"a": (1.0, 0.0)}, arrival_tolerance=0.1)
        with self.assertRaises(KeyError):
            arm.is_at_target("missing")

    def test_arm_reaches_a_target_only_through_approved_commands(self):
        arm, selector = make(targets={"goal": (0.5, 0.0)}, arrival_tolerance=0.01)
        self.assertFalse(arm.is_at_target("goal"))
        for _ in range(5):
            drive(arm, selector, 1.0, 0.0)
        self.assertTrue(arm.is_at_target("goal"))


if __name__ == "__main__":
    unittest.main()
