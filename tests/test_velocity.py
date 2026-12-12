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


class D5LatestCommandWinsTests(unittest.TestCase):
    """D5 (latest Command wins, confirmed by Aila): several Commands in one cycle."""

    def test_d5_latest_command_in_one_cycle_wins_and_earlier_ones_are_counted(self):
        selector = VelocitySelector(5, ZeroAlwaysPolicy())
        selector.submit(cmd(1.0, 0.0))
        selector.submit(cmd(2.0, 0.0))
        selector.submit(cmd(3.0, -1.0))
        selected = selector.select(True)
        self.assertEqual((selected.vx, selected.vy, selected.state), (3.0, -1.0, S.FRESH))
        self.assertEqual(selector.commands_superseded, 2)
        self.assertEqual(selector.select(True).state, S.NO_NEW_COMMAND)  # nothing carried over
        self.assertEqual(selector.commands_superseded, 2)

    def test_d5_a_rejected_command_does_not_replace_the_pending_one(self):
        selector = VelocitySelector(5, ZeroAlwaysPolicy())
        selector.submit(cmd(1.0, 0.0))
        with self.assertRaises(ValueError):
            selector.submit(p.ApprovedCommand(float("nan"), 0.0))
        self.assertEqual(selector.select(True).vx, 1.0)
        self.assertEqual(selector.commands_superseded, 0)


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


class HoldStillPolicyTests(unittest.TestCase):
    """Decision D6: missing or stale approved Command -> hold still, never reuse an old Command."""

    LOGGER = "simulator.velocity"

    def selector(self, timeout=INITIAL_COMMAND_STALE_TIMEOUT_CYCLES):
        from simulator.velocity import HoldStillPolicy

        return VelocitySelector(timeout, HoldStillPolicy())

    def test_missing_command_before_any_command_holds_still(self):
        selector = self.selector()
        with self.assertLogs(self.LOGGER, level="WARNING") as captured:
            selected = selector.select(True)
        self.assertEqual((selected.vx, selected.vy, selected.state), (0.0, 0.0, S.NO_NEW_COMMAND))
        self.assertEqual(len(captured.output), 1)
        self.assertIn("approved Command missing: state=no_new_command age=1 timeout=5", captured.output[0])

    def test_missing_command_after_a_fresh_one_holds_still_and_does_not_reuse_it(self):
        selector = self.selector()
        selector.submit(cmd(0.5, -0.25))
        self.assertEqual(selector.select(True).vx, 0.5)
        for _ in range(3):
            selected = selector.select(True)
            self.assertEqual((selected.vx, selected.vy), (0.0, 0.0))
            self.assertIs(selected.state, S.NO_NEW_COMMAND)

    def test_stale_command_holds_still(self):
        selector = self.selector()
        selector.submit(cmd(1.0, 1.0))
        selector.select(True)
        for _ in range(5):
            selector.select(True)  # ages 1..5: missing
        with self.assertLogs(self.LOGGER, level="WARNING") as captured:
            selected = selector.select(True)  # age 6 > 5: stale
        self.assertEqual((selected.vx, selected.vy, selected.state), (0.0, 0.0, S.STALE))
        self.assertIn("approved Command stale: state=stale age=6 timeout=5", captured.output[0])

    def test_connection_lost_holds_still(self):
        selector = self.selector()
        selector.submit(cmd(1.0, 0.0))
        selector.select(True)
        selected = selector.select(False)
        self.assertEqual((selected.vx, selected.vy, selected.state), (0.0, 0.0, S.CONNECTION_LOST))

    def test_previous_command_is_never_reused_in_any_non_fresh_state(self):
        selector = self.selector(timeout=2)
        selector.submit(cmd(3.0, -4.0))
        selector.select(True)
        states = []
        for connected in (True, True, True, False, False, True, True):
            selected = selector.select(connected)
            states.append(selected.state)
            self.assertEqual((selected.vx, selected.vy), (0.0, 0.0))
        self.assertEqual(set(states), {S.NO_NEW_COMMAND, S.STALE, S.CONNECTION_LOST})
        self.assertEqual(selector.last_command, cmd(3.0, -4.0))  # kept for inspection, never applied again

    def test_policy_ignores_last_command_entirely(self):
        from simulator.velocity import HoldStillPolicy

        policy = HoldStillPolicy()
        for state in (S.NO_NEW_COMMAND, S.STALE, S.CONNECTION_LOST):
            self.assertEqual(policy.velocity(state, cmd(9.0, 9.0)), Velocity(0.0, 0.0))

    def test_new_fresh_command_is_applied_after_holding_still(self):
        selector = self.selector(timeout=1)
        selector.submit(cmd(1.0, 0.0))
        selector.select(True)
        for _ in range(4):
            selector.select(True)
        selector.submit(cmd(-2.0, 0.5))
        selected = selector.select(True)
        self.assertEqual((selected.vx, selected.vy, selected.state), (-2.0, 0.5, S.FRESH))

    def test_timeout_boundary_follows_the_configured_value(self):
        for timeout in (0, 1, 5, 9):
            with self.subTest(timeout=timeout):
                selector = self.selector(timeout=timeout)
                selector.submit(cmd(1.0, 0.0))
                selector.select(True)
                states = [selector.select(True).state for _ in range(timeout + 2)]
                self.assertEqual(states, [S.NO_NEW_COMMAND] * timeout + [S.STALE] * 2)

    def test_default_timeout_boundary_is_age_five_versus_six(self):
        selector = self.selector()
        selector.submit(cmd(1.0, 0.0))
        selector.select(True)
        ages_and_states = []
        for _ in range(6):
            selected = selector.select(True)
            ages_and_states.append((selector.command_age, selected.state))
        self.assertEqual(ages_and_states[4], (5, S.NO_NEW_COMMAND))
        self.assertEqual(ages_and_states[5], (6, S.STALE))

    def test_one_log_event_and_one_count_per_occurrence(self):
        selector = self.selector(timeout=2)
        selector.submit(cmd(1.0, 0.0))
        with self.assertLogs(self.LOGGER, level="WARNING") as captured:
            selector.select(True)  # fresh: no event
            selector.select(True)  # age 1 missing
            selector.select(True)  # age 2 missing
            selector.select(True)  # age 3 stale
            selector.select(False)  # connection lost (missing)
            selector.submit(cmd(0.5, 0.0))
            selector.select(True)  # fresh: no event
            selector.select(True)  # age 1 missing
        self.assertEqual(len(captured.output), 5)
        self.assertEqual(sum("approved Command missing" in m for m in captured.output), 4)
        self.assertEqual(sum("approved Command stale" in m for m in captured.output), 1)
        self.assertEqual(
            selector.event_counts,
            {S.NO_NEW_COMMAND: 3, S.STALE: 1, S.CONNECTION_LOST: 1},
        )

    def test_fresh_commands_log_nothing(self):
        selector = self.selector()
        with self.assertNoLogs(self.LOGGER, level="WARNING"):
            for value in (0.1, 0.2, 0.0):
                selector.submit(cmd(value, 0.0))
                selector.select(True)
        self.assertEqual(sum(selector.event_counts.values()), 0)

    def test_event_counts_cannot_be_changed_from_outside(self):
        selector = self.selector()
        selector.select(True)
        counts = selector.event_counts
        counts[S.STALE] = 99
        self.assertEqual(selector.event_counts[S.STALE], 0)

    def test_held_arm_stays_still_in_the_loop_until_a_fresh_command(self):
        from simulator.arm import ArmModel, Position
        from simulator.loop import LoopConfig, SimulationLoop
        from simulator.vitals import ScriptedVitals, VitalsGenerator
        from tests.doubles import InMemoryConnectionA

        line = p.encode_approved_command(1.0, 0.0)
        a = InMemoryConnectionA(receive_script=[[line], [], [], [], [], [], [], [], [line]])
        arm = ArmModel(0.0, 0.0)
        loop = SimulationLoop(LoopConfig(10), a, arm, self.selector(), VitalsGenerator(ScriptedVitals([(70, 98)] * 20)))
        xs = []
        for _ in range(10):
            loop.run_cycle()
            xs.append(round(arm.position.x, 9))
        # moves once (1.0 * 0.01), holds still for 7 cycles, moves once more, then holds again
        self.assertEqual(xs, [0.01] * 8 + [0.02, 0.02])
        # cycles 1-7 after the first Command: ages 1-5 missing, 6-7 stale; cycle 9: age 1 missing
        self.assertEqual(loop._selector.event_counts[S.NO_NEW_COMMAND], 6)
        self.assertEqual(loop._selector.event_counts[S.STALE], 2)
        self.assertEqual(arm.velocity, (0.0, 0.0))
        self.assertNotEqual(arm.position, Position(0.0, 0.0))


if __name__ == "__main__":
    unittest.main()
