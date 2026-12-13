"""Application layer tests: overrides, startup warnings, stops and exit statuses.

Every value is test-only. Sockets are real but bound to 127.0.0.1 only, and
waits are event driven (select on the adapter's sockets), never pacing sleeps.
"""

import copy
import select
import socket
import unittest
from unittest import mock

from simulator import app
from simulator import protocol as p
from simulator.app import EXIT_FAILURE, EXIT_OK, apply_overrides, run_from_config
from simulator.config import ConfigError
from simulator.loop import ArbitrationPendingError
from simulator.transport import Role
from simulator.velocity import (
    FreshnessPolicy,
    HoldStillPolicy,
    PolicyPendingError,
    UnresolvedFreshnessPolicy,
    Velocity,
)
from tests.test_config import base_config, external_config, r2_section

LOCAL = "127.0.0.1"
GUARD = 5.0


class ZeroPolicy(FreshnessPolicy):
    """Test-only. Not a team-approved freshness policy (D6 is pending)."""

    def velocity(self, state, last_command):
        return Velocity(0.0, 0.0)


class CallbackPolicy(FreshnessPolicy):
    """Test-only: zero velocity, plus a hook called on every quiet cycle."""

    def __init__(self, hook):
        self.hook = hook
        self.calls = 0

    def velocity(self, state, last_command):
        self.calls += 1
        self.hook(self.calls)
        return Velocity(0.0, 0.0)


class Capture:
    """Wraps app.build_simulation so a test can inspect the Simulation afterwards."""

    def __init__(self, testcase):
        self.sim = None
        original = app.build_simulation

        def wrapper(*args, **kwargs):
            self.sim = original(*args, **kwargs)
            return self.sim

        patcher = mock.patch.object(app, "build_simulation", wrapper)
        patcher.start()
        testcase.addCleanup(patcher.stop)

    def assert_closed(self, testcase):
        testcase.assertIsNotNone(self.sim)
        testcase.assertEqual(self.sim.connection_a.watch_sockets(), [])
        if self.sim.connection_p is not None:
            testcase.assertEqual(self.sim.connection_p.watch_sockets(), [])


def external_connect_to(port, on_disconnect="reconnect"):
    data = external_config()
    data["connection_a"].update(role="connect", port=port, on_disconnect=on_disconnect)
    return data


def listening_server(testcase):
    server = socket.create_server((LOCAL, 0))
    server.settimeout(GUARD)
    testcase.addCleanup(server.close)
    return server, server.getsockname()[1]


def startup_messages(captured):
    return [m for m in captured.output if "requirement 5.8" in m or "requirement 6A.11" in m or "override for" in m]


# ------------------------------------------------------------- statuses


class SuccessStatusTests(unittest.TestCase):
    def test_cycle_limit_returns_zero_and_closes(self):
        capture = Capture(self)
        self.assertEqual(run_from_config(base_config(), max_cycles=3, freshness_policy=ZeroPolicy()), EXIT_OK)
        self.assertEqual(capture.sim.loop.cycle, 3)
        capture.assert_closed(self)

    def test_zero_cycles_returns_zero(self):
        capture = Capture(self)
        self.assertEqual(run_from_config(external_config(), max_cycles=0), EXIT_OK)
        self.assertEqual(capture.sim.loop.cycle, 0)
        capture.assert_closed(self)

    def test_duration_stop_with_a_fake_clock(self):
        capture = Capture(self)
        ticks = iter([100.0, 100.2, 100.4, 100.6, 100.9, 101.0, 101.2, 101.4])
        status = run_from_config(
            external_config(), duration_s=1.0, freshness_policy=ZeroPolicy(), clock=lambda: next(ticks)
        )
        self.assertEqual(status, EXIT_OK)
        # start 100.0; checked after each cycle: 0.2, 0.4, 0.6, 0.9, 1.0 -> stops after the fifth cycle
        self.assertEqual(capture.sim.loop.cycle, 5)
        capture.assert_closed(self)

    def test_cycle_limit_wins_over_a_longer_duration(self):
        capture = Capture(self)
        status = run_from_config(
            external_config(), max_cycles=2, duration_s=60.0, freshness_policy=ZeroPolicy(), clock=lambda: 0.0
        )
        self.assertEqual(status, EXIT_OK)
        self.assertEqual(capture.sim.loop.cycle, 2)

    def test_duration_does_not_change_cycle_timestamps(self):
        capture = Capture(self)
        ticks = iter([0.0, 5.0, 10.0, 15.0])
        run_from_config(external_config(), duration_s=12.0, freshness_policy=ZeroPolicy(), clock=lambda: next(ticks))
        self.assertEqual(capture.sim.loop.cycle, 3)
        self.assertEqual(capture.sim.loop.counters.telemetry_dropped, 3)  # no peer on A; still one line per cycle

    def test_interrupt_returns_zero_and_closes(self):
        capture = Capture(self)

        def hook(calls):
            if calls == 2:
                raise KeyboardInterrupt

        status = run_from_config(external_config(), freshness_policy=CallbackPolicy(hook))
        self.assertEqual(status, EXIT_OK)
        capture.assert_closed(self)

    def test_argument_validation_happens_before_anything_opens(self):
        capture = Capture(self)
        for kwargs in (
            dict(max_cycles=-1),
            dict(max_cycles=1.5),
            dict(max_cycles=True),
            dict(duration_s=0),
            dict(duration_s=-1.0),
            dict(duration_s=float("inf")),
            dict(duration_s="5"),
            dict(duration_s=True),
            dict(clock=5),
        ):
            with self.subTest(kwargs=kwargs), self.assertRaises(ValueError):
                run_from_config(external_config(), **kwargs)
        self.assertIsNone(capture.sim)


class FailureStatusTests(unittest.TestCase):
    def test_config_error_returns_non_zero_without_building(self):
        capture = Capture(self)
        data = base_config()
        del data["connection_a"]["port"]
        with self.assertLogs("simulator.app", level="ERROR") as captured:
            self.assertEqual(run_from_config(data, max_cycles=1), EXIT_FAILURE)
        self.assertNotEqual(EXIT_FAILURE, 0)
        self.assertIn("port", captured.output[0])
        self.assertIsNone(capture.sim)

    def test_non_mapping_config_returns_non_zero(self):
        self.assertEqual(run_from_config(None, max_cycles=1), EXIT_FAILURE)

    def test_non_finite_outgoing_value_returns_non_zero_and_closes(self):
        class HugePolicy(FreshnessPolicy):
            """Test-only: drives the arm toward float overflow."""

            def velocity(self, state, last_command):
                return Velocity(1e308, 0.0)

        capture = Capture(self)
        with self.assertLogs("simulator.app", level="ERROR") as captured:
            status = run_from_config(external_config(), max_cycles=100, freshness_policy=HugePolicy())
        self.assertEqual(status, EXIT_FAILURE)
        self.assertIn("non-finite", captured.output[-1])
        self.assertLess(capture.sim.loop.cycle, 100)
        capture.assert_closed(self)

    def test_connection_a_exit_policy_returns_non_zero_and_closes(self):
        server, port = listening_server(self)
        capture = Capture(self)
        peers = []

        def hook(calls):
            if calls == 1:  # connected during cycle 0: accept, then hang up
                peer, _ = server.accept()
                peers.append(peer)
                peer.close()
                select.select(capture.sim.connection_a.watch_sockets(), [], [], GUARD)

        with self.assertLogs("simulator.app", level="ERROR") as captured:
            status = run_from_config(
                external_connect_to(port, on_disconnect="exit"), max_cycles=50, freshness_policy=CallbackPolicy(hook)
            )
        self.assertEqual(status, EXIT_FAILURE)
        self.assertIn("4.9.a", captured.output[-1])
        capture.assert_closed(self)

    def test_connection_a_loss_under_reconnect_does_not_end_the_run(self):
        server, port = listening_server(self)
        capture = Capture(self)

        def hook(calls):
            if calls == 1:
                peer, _ = server.accept()
                peer.close()
                select.select(capture.sim.connection_a.watch_sockets(), [], [], GUARD)

        status = run_from_config(external_connect_to(port), max_cycles=5, freshness_policy=CallbackPolicy(hook))
        self.assertEqual(status, EXIT_OK)
        self.assertEqual(capture.sim.loop.cycle, 5)


class PendingDecisionPropagationTests(unittest.TestCase):
    def test_d6_policy_pending_error_from_an_injected_policy_propagates_and_closes(self):
        capture = Capture(self)
        with self.assertRaises(PolicyPendingError):
            run_from_config(base_config(), max_cycles=3, freshness_policy=UnresolvedFreshnessPolicy())
        capture.assert_closed(self)

    def test_d6_default_policy_lets_a_run_without_commands_finish(self):
        capture = Capture(self)
        self.assertEqual(run_from_config(external_config(), max_cycles=4), EXIT_OK)  # no policy injected
        self.assertIsInstance(capture.sim.selector._policy, HoldStillPolicy)
        self.assertEqual(capture.sim.arm.position.x, 0.0)
        capture.assert_closed(self)

    def test_d21_arbitration_pending_error_propagates_and_closes(self):
        capture = Capture(self)
        data = base_config()
        data["r2"] = r2_section()
        with self.assertRaises(ArbitrationPendingError):
            run_from_config(data, max_cycles=3, freshness_policy=ZeroPolicy())
        capture.assert_closed(self)
        self.assertEqual(capture.sim.counter.generated, 0)

    def test_pending_errors_are_not_converted_to_an_exit_status(self):
        with self.assertRaises(PolicyPendingError):
            run_from_config(external_config(), max_cycles=1, freshness_policy=UnresolvedFreshnessPolicy())


class D5LatestCommandWinsTests(unittest.TestCase):
    """D5 (latest Command wins, confirmed by Aila): several Commands in one cycle."""

    def test_d5_several_commands_in_one_cycle_do_not_end_the_run(self):
        server, port = listening_server(self)
        capture = Capture(self)
        peers = []

        def hook(calls):
            if calls == 1:  # two Commands arrive before the next cycle reads them
                peer, _ = server.accept()
                peers.append(peer)
                peer.sendall(p.encode_approved_command(1.0, 0.0) + p.encode_approved_command(2.0, 0.0))
                select.select(capture.sim.connection_a.watch_sockets(), [], [], GUARD)

        self.addCleanup(lambda: [s.close() for s in peers])
        status = run_from_config(
            external_connect_to(port), max_cycles=5, freshness_policy=CallbackPolicy(hook)
        )
        self.assertEqual(status, EXIT_OK)
        self.assertEqual(capture.sim.selector.commands_superseded, 1)
        capture.assert_closed(self)


# ------------------------------------------------------------ overrides


class OverrideTests(unittest.TestCase):
    def test_host_port_and_role_overrides_for_a_and_p(self):
        capture = Capture(self)
        overrides = {
            "connection_a": {"host": "localhost", "port": 50001, "role": "connect"},
            "connection_p": {"host": "localhost", "port": 50002, "role": "connect"},
        }
        self.assertEqual(run_from_config(base_config(), max_cycles=0, overrides=overrides), EXIT_OK)
        a, pc = capture.sim.config.connection_a, capture.sim.config.connection_p
        self.assertEqual((a.host, a.port, a.role), ("localhost", 50001, Role.CONNECT))
        self.assertEqual((pc.host, pc.port, pc.role), ("localhost", 50002, Role.CONNECT))
        self.assertEqual(a.send_timeout, 2.0)  # untouched keys keep their configured values
        self.assertEqual(a.max_line_bytes, 1000)

    def test_a_single_override_changes_only_that_key(self):
        capture = Capture(self)
        run_from_config(base_config(), max_cycles=0, overrides={"connection_p": {"host": "localhost"}})
        a, pc = capture.sim.config.connection_a, capture.sim.config.connection_p
        self.assertEqual((pc.host, pc.port, pc.role), ("localhost", 0, Role.LISTEN))
        self.assertEqual((a.host, a.port, a.role), (LOCAL, 0, Role.LISTEN))

    def test_no_overrides_leave_the_configuration_unchanged(self):
        for overrides in (None, {}, {"connection_a": {}}, {"connection_a": {}, "connection_p": {}}):
            capture = Capture(self)
            run_from_config(base_config(), max_cycles=0, overrides=overrides)
            a = capture.sim.config.connection_a
            with self.subTest(overrides=overrides):
                self.assertEqual((a.host, a.port, a.role), (LOCAL, 0, Role.LISTEN))

    def test_the_input_mapping_is_not_modified(self):
        data = base_config()
        before = copy.deepcopy(data)
        run_from_config(data, max_cycles=0, overrides={"connection_a": {"port": 50001, "role": "connect"}})
        self.assertEqual(data, before)

    def test_apply_overrides_never_creates_a_section(self):
        data = external_config()
        self.assertNotIn("connection_p", apply_overrides(data, {"connection_p": {"port": 50002}}))

    def test_external_mode_p_override_cannot_enable_connection_p(self):
        capture = Capture(self)
        with self.assertLogs("simulator.app", level="WARNING") as captured:
            status = run_from_config(
                external_config(),
                max_cycles=0,
                overrides={"connection_p": {"host": LOCAL, "port": 50002, "role": "listen"}},
            )
        self.assertEqual(status, EXIT_OK)
        self.assertIsNone(capture.sim.config.connection_p)
        self.assertIsNone(capture.sim.connection_p)
        self.assertEqual(sum("override for connection_p ignored" in m for m in captured.output), 1)

    def test_external_mode_p_override_on_an_ignored_section_stays_ignored(self):
        capture = Capture(self)
        data = external_config()
        data["connection_p"] = base_config()["connection_p"]
        with self.assertLogs("simulator.config", level="WARNING"):
            run_from_config(data, max_cycles=0, overrides={"connection_p": {"port": 50002}})
        self.assertIsNone(capture.sim.connection_p)

    def test_invalid_override_values_fail_safely(self):
        cases = [
            {"connection_a": {"port": -1}},
            {"connection_a": {"port": "5000"}},
            {"connection_a": {"port": True}},
            {"connection_a": {"role": "server"}},
            {"connection_a": {"host": ""}},
            {"connection_a": {"role": "connect"}},  # port is 0: connect needs a real port
            {"connection_p": {"port": 70000}},
            {"connection_a": {"max_line_bytes": 5}},  # not an overridable key
            {"connection_a": {"on_disconnect": "exit"}},
            {"connection_b": {"port": 1}},
            {"connection_a": 5001},
            ["connection_a"],
        ]
        for overrides in cases:
            capture = Capture(self)
            with self.subTest(overrides=overrides), self.assertLogs("simulator", level="WARNING") as captured:
                self.assertEqual(run_from_config(base_config(), max_cycles=1, overrides=overrides), EXIT_FAILURE)
                self.assertIsNone(capture.sim)
                self.assertEqual(startup_messages(captured), [])

    def test_apply_overrides_rejects_bad_shapes_directly(self):
        for overrides in ([], {"x": {}}, {"connection_a": []}, {"connection_a": {"timeout": 1}}):
            with self.subTest(overrides=overrides), self.assertRaises(ConfigError):
                apply_overrides(base_config(), overrides)


# ----------------------------------------------------- startup warnings


class StartupWarningTests(unittest.TestCase):
    def test_5_8_lists_flagged_sections_once(self):
        data = base_config()
        data["connection_a"]["approval_status"] = "UNAPPROVED_PLACEHOLDER"
        data["nominal"]["decision_status"] = "PENDING_TEAM_CONFIRMATION"
        with self.assertLogs("simulator.app", level="WARNING") as captured:
            run_from_config(data, max_cycles=0)
        flagged = [m for m in captured.output if "requirement 5.8" in m]
        self.assertEqual(len(flagged), 1)
        self.assertIn("connection_a, nominal", flagged[0])

    def test_no_5_8_warning_when_nothing_is_flagged(self):
        with self.assertNoLogs("simulator.app", level="WARNING"):
            run_from_config(base_config(), max_cycles=0)

    def test_6a_11_warns_when_nominal_is_disabled_in_stand_in(self):
        data = base_config()
        data["nominal"]["enabled"] = False
        data["r2"] = r2_section()
        with self.assertLogs("simulator.app", level="WARNING") as captured:
            run_from_config(data, max_cycles=0)
        self.assertEqual(sum("requirement 6A.11" in m for m in captured.output), 1)

    def test_6a_11_warns_when_nominal_is_absent_in_stand_in(self):
        data = base_config()
        del data["nominal"]
        data["r2"] = r2_section()
        with self.assertLogs("simulator.app", level="WARNING") as captured:
            run_from_config(data, max_cycles=0)
        self.assertEqual(sum("requirement 6A.11" in m for m in captured.output), 1)

    def test_no_6a_11_warning_in_external_mode(self):
        data = external_config()
        data["nominal"] = dict(base_config()["nominal"], enabled=False)
        with self.assertNoLogs("simulator.app", level="WARNING"):
            run_from_config(data, max_cycles=0)

    def test_no_startup_warnings_when_validation_fails(self):
        data = base_config()
        data["connection_a"]["approval_status"] = "UNAPPROVED_PLACEHOLDER"  # would trigger 5.8
        data["nominal"]["enabled"] = False  # would trigger 6A.11
        data["r2"] = dict(r2_section(), vx=float("nan"))  # but the config is invalid
        with self.assertLogs("simulator", level="WARNING") as captured:
            self.assertEqual(run_from_config(data, max_cycles=0), EXIT_FAILURE)
        self.assertEqual(startup_messages(captured), [])
        self.assertTrue(any("configuration rejected" in m for m in captured.output))


if __name__ == "__main__":
    unittest.main()
