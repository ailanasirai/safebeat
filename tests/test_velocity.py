"""Velocity selection tests (requirement 4A).

The policies defined here are TEST-ONLY. They are not team-approved freshness
policies: decision D6 (hold or zero per state) is still pending.
"""

import unittest

from simulator import protocol as p
from simulator.velocity import (
    INITIAL_COMMAND_STALE_TIMEOUT_CYCLES,
    CommandState,
    ConnectionStateError,
    FreshnessPolicy,
    MultipleCommandsError,
    PolicyPendingError,
    SelectedVelocity,
    Velocity,
    VelocitySelector,
)

S = CommandState


class HoldAlwaysPolicy(FreshnessPolicy):
    """Test-only: keeps the last Command in every non-fresh state."""

    def velocity(self, state, last_command):
        return Velocity(last_command.vx, last_command.vy)


class ZeroAlwaysPolicy(FreshnessPolicy):
    """Test-only: zero velocity in every non-fresh state."""

    def velocity(self, state, last_command):
        return Velocity(0.0, 0.0)


class RecordingPolicy(FreshnessPolicy):
    """Test-only: records the states it is asked about and returns zero."""

    def __init__(self):
        self.states = []

    def velocity(self, state, last_command):
        self.states.append(state)
        return Velocity(0.0, 0.0)


def cmd(vx, vy):
    return p.ApprovedCommand(vx, vy)


class ConfirmedBehaviourTests(unittest.TestCase):
    def test_initial_timeout_constant_is_the_confirmed_value(self):
        self.assertEqual(INITIAL_COMMAND_STALE_TIMEOUT_CYCLES, 5)

    def test_fresh_command_is_applied_as_received_without_a_policy(self):
        selector = VelocitySelector(5)  # default policy refuses to guess
        selector.submit(cmd(0.1, -0.2))
        selected = selector.select(connected=True)
        self.assertEqual((selected.vx, selected.vy, selected.state), (0.1, -0.2, S.FRESH))
        self.assertEqual(selector.command_age, 0)
        self.assertEqual(selector.state, S.FRESH)

    def test_zero_velocity_command_is_a_normal_fresh_command(self):
        selector = VelocitySelector(5, ZeroAlwaysPolicy())
        selector.submit(cmd(1.0, 1.0))
        selector.select(True)
        selector.submit(cmd(0.0, 0.0))
        selected = selector.select(True)
        self.assertEqual((selected.vx, selected.vy, selected.state), (0.0, 0.0, S.FRESH))
        self.assertEqual(selector.last_command, cmd(0.0, 0.0))

    def test_large_finite_command_is_not_clamped(self):
        selector = VelocitySelector(5)
        selector.submit(cmd(1000.0, -1e300))
        selected = selector.select(True)
        self.assertEqual((selected.vx, selected.vy), (1000.0, -1e300))

    def test_initial_last_command_is_zero_with_age_zero(self):
        selector = VelocitySelector(5, HoldAlwaysPolicy())
        self.assertEqual(selector.last_command, cmd(0.0, 0.0))
        self.assertEqual(selector.command_age, 0)
        self.assertIsNone(selector.state)
        # Before any Command, a hold-type test policy yields zero velocity.
        selected = selector.select(True)
        self.assertEqual((selected.vx, selected.vy), (0.0, 0.0))

    def test_new_command_resets_age_after_stale_period(self):
        selector = VelocitySelector(2, ZeroAlwaysPolicy())
        selector.submit(cmd(1.0, 0.0))
        selector.select(True)
        for _ in range(4):
            selector.select(True)
        self.assertEqual(selector.state, S.STALE)
        selector.submit(cmd(2.0, 0.0))
        selected = selector.select(True)
        self.assertEqual((selected.vx, selected.state, selector.command_age), (2.0, S.FRESH, 0))


class StateClassificationTests(unittest.TestCase):
    def test_states_follow_the_timeout_of_five_cycles(self):
        recorder = RecordingPolicy()
        selector = VelocitySelector(INITIAL_COMMAND_STALE_TIMEOUT_CYCLES, recorder)
        selector.submit(cmd(0.1, 0.0))
        self.assertEqual(selector.select(True).state, S.FRESH)  # cycle 0, age 0
        for _ in range(8):
            selector.select(True)  # cycles 1 to 8, ages 1 to 8
        self.assertEqual(
            recorder.states,
            [S.NO_NEW_COMMAND] * 5 + [S.STALE] * 3,  # ages 1..5 then 6..8
        )

    def test_timeout_is_distinct_from_the_six_cycle_horizon(self):
        # The timeout is 5 and age 5 is still NO_NEW_COMMAND. Age 6 is stale.
        # Six is not a Command lifetime constant anywhere in the selector.
        recorder = RecordingPolicy()
        selector = VelocitySelector(5, recorder)
        selector.submit(cmd(0.1, 0.0))
        selector.select(True)
        for _ in range(6):
            selector.select(True)
        self.assertEqual(recorder.states[4], S.NO_NEW_COMMAND)  # age 5
        self.assertEqual(recorder.states[5], S.STALE)  # age 6

    def test_zero_timeout(self):
        recorder = RecordingPolicy()
        selector = VelocitySelector(0, recorder)
        selector.submit(cmd(0.1, 0.0))
        selector.select(True)
        selector.select(True)
        self.assertEqual(recorder.states, [S.STALE])

    def test_connection_loss_takes_priority_and_age_keeps_counting(self):
        recorder = RecordingPolicy()
        selector = VelocitySelector(2, recorder)
        selector.submit(cmd(1.0, 0.0))
        selector.select(True)
        selector.select(False)
        selector.select(False)
        selector.select(False)
        selector.select(True)  # reconnected, no new Command, age 4 > 2
        self.assertEqual(recorder.states, [S.CONNECTION_LOST] * 3 + [S.STALE])

    def test_fresh_command_after_connection_loss_applies_immediately(self):
        selector = VelocitySelector(5, ZeroAlwaysPolicy())
        selector.select(False)
        selector.submit(cmd(0.3, 0.4))
        selected = selector.select(True)
        self.assertEqual((selected.vx, selected.vy, selected.state), (0.3, 0.4, S.FRESH))

    def test_command_pending_while_connection_is_down_is_an_error(self):
        selector = VelocitySelector(5, ZeroAlwaysPolicy())
        selector.submit(cmd(1.0, 0.0))
        with self.assertRaises(ConnectionStateError):
            selector.select(False)

    def test_hold_and_zero_test_policies_plug_in(self):
        for policy, expected in ((HoldAlwaysPolicy(), (0.5, 0.0)), (ZeroAlwaysPolicy(), (0.0, 0.0))):
            with self.subTest(policy=type(policy).__name__):
                selector = VelocitySelector(5, policy)
                selector.submit(cmd(0.5, 0.0))
                selector.select(True)
                selected = selector.select(True)
                self.assertEqual((selected.vx, selected.vy), expected)


class PendingDecisionBoundaryTests(unittest.TestCase):
    def test_default_policy_refuses_to_guess_for_every_non_fresh_state(self):
        for connected, label in ((True, "no_new_command"), (False, "connection_lost")):
            with self.subTest(label), self.assertRaises(PolicyPendingError):
                VelocitySelector(5).select(connected)

    def test_default_policy_refuses_for_stale_state(self):
        selector = VelocitySelector(0)
        selector.submit(cmd(1.0, 0.0))
        selector.select(True)
        with self.assertRaises(PolicyPendingError):
            selector.select(True)

    def test_second_command_in_one_cycle_is_refused_until_d5_is_decided(self):
        selector = VelocitySelector(5)
        selector.submit(cmd(1.0, 0.0))
        with self.assertRaises(MultipleCommandsError):
            selector.submit(cmd(2.0, 0.0))

    def test_policy_must_return_a_finite_velocity(self):
        class NanPolicy(FreshnessPolicy):
            def velocity(self, state, last_command):
                return Velocity(float("nan"), 0.0)

        class WrongTypePolicy(FreshnessPolicy):
            def velocity(self, state, last_command):
                return cmd(1.0, 0.0)

        with self.assertRaises(ValueError):
            VelocitySelector(5, NanPolicy()).select(True)
        with self.assertRaises(TypeError):
            VelocitySelector(5, WrongTypePolicy()).select(True)


class BoundaryTests(unittest.TestCase):
    def test_submit_accepts_only_an_approved_command(self):
        selector = VelocitySelector(5, ZeroAlwaysPolicy())
        for bad in (
            p.Proposal(0, 5.0, 0.0),
            p.Telemetry(0, 0.0, 0.0, 72, 98),
            Velocity(1.0, 0.0),
            (1.0, 0.0),
            {"vx": 1.0, "vy": 0.0},
            None,
        ):
            with self.subTest(type=type(bad).__name__), self.assertRaises(TypeError):
                selector.submit(bad)
        self.assertEqual(selector.select(True).state, S.NO_NEW_COMMAND)

    def test_non_finite_or_non_numeric_command_values_are_refused(self):
        selector = VelocitySelector(5)
        for bad in (cmd(float("nan"), 0.0), cmd(0.0, float("inf")), cmd(True, 0.0), cmd("1", 0.0)):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                selector.submit(bad)

    def test_selected_velocity_cannot_be_created_outside_the_selector(self):
        with self.assertRaises(TypeError):
            SelectedVelocity(1.0, 0.0, S.FRESH)

    def test_accept_ignores_everything_except_a_valid_command(self):
        lines = {
            "proposal": p.encode_proposal(0, 5.0, 0.0),
            "telemetry": p.encode_telemetry(0, 0.0, 0.0, 72, 98),
            "unknown type": b'{"type":"x","vx":1.0,"vy":0.0}\n',
            "missing type": b'{"vx":1.0,"vy":0.0}\n',
            "bad value": b'{"type":"approved_command","vx":"1","vy":0.0}\n',
            "nan": b'{"type":"approved_command","vx":NaN,"vy":0.0}\n',
            "not json": b"hello\n",
            "empty": b"\n",
        }
        for name, line in lines.items():
            with self.subTest(name):
                selector = VelocitySelector(5, ZeroAlwaysPolicy())
                classified = p.classify_line_on_connection_a(line.rstrip(b"\n"))
                self.assertFalse(selector.accept(classified))
                self.assertEqual(selector.last_command, cmd(0.0, 0.0))
                selected = selector.select(True)
                self.assertEqual((selected.vx, selected.vy), (0.0, 0.0))
                self.assertNotEqual(selected.state, S.FRESH)

    def test_accept_submits_a_valid_command_line(self):
        selector = VelocitySelector(5)
        classified = p.classify_line_on_connection_a(b'{"type":"approved_command","vx":0.1,"vy":0.0}')
        self.assertTrue(selector.accept(classified))
        self.assertEqual(selector.select(True).vx, 0.1)


if __name__ == "__main__":
    unittest.main()
