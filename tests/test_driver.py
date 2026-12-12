"""Driver and build tests, including real TCP loopback runs on 127.0.0.1.

No threads. The stub Supervisor acts between cycles from inside the driver's
stop condition, so every exchange is deterministic. Test-only values throughout.
"""

import select
import socket
import time
import unittest

from simulator import protocol as p
from simulator.arm import Position
from simulator.config import load_config
from simulator.driver import (
    RealTimePacer,
    RunResult,
    Simulation,
    SimulationDriver,
    build_simulation,
)
from simulator.geometry import segment_intersects_rect
from simulator.loop import ArbitrationPendingError, PendingPriorityArbiter, ProposalArbiter, SingleSourceArbiter
from simulator.proposals import R3Generator
from simulator.transport import ConnectionAExitRequested
from simulator.velocity import (
    FreshnessPolicy,
    HoldStillPolicy,
    PolicyPendingError,
    UnresolvedFreshnessPolicy,
    Velocity,
)
from tests.test_config import base_config, external_config, r2_section, r3_section

LOCAL = "127.0.0.1"
GUARD = 5.0


class ZeroPolicy(FreshnessPolicy):
    """Test-only. Not a team-approved freshness policy (D6 is pending)."""

    def velocity(self, state, last_command):
        return Velocity(0.0, 0.0)


class FirstActiveWins(ProposalArbiter):
    """Test-only priority rule. It is NOT the decision D21."""

    def __init__(self, emitters):
        self._emitters = list(emitters)

    def emit(self, cycle):
        for emitter in self._emitters:
            proposal = emitter.emit(cycle)
            if proposal is not None:
                return proposal
        return None


class Peer:
    def __init__(self, sock):
        self.sock = sock
        self.buf = b""

    def lines_available(self):
        while select.select([self.sock], [], [], 0)[0]:
            data = self.sock.recv(65536)
            if not data:
                break
            self.buf += data
        lines = self.buf.split(b"\n")
        self.buf = lines.pop()
        return lines

    def read_line(self):
        while b"\n" not in self.buf:
            if not select.select([self.sock], [], [], GUARD)[0]:
                raise AssertionError("timed out waiting for a line")
            data = self.sock.recv(65536)
            if not data:
                raise AssertionError("end of stream")
            self.buf += data
        line, _, self.buf = self.buf.partition(b"\n")
        return line

    def send(self, data):
        self.sock.sendall(data)

    def close(self):
        self.sock.close()


class TcpRig:
    """Real Connection A (listen) and Connection P (listen) with stub peers."""

    def __init__(self, testcase, data=None, policy="zero", arbiter_factory=None):
        self.test = testcase
        config = load_config(data or base_config())
        self.sim = build_simulation(
            config, freshness_policy=ZeroPolicy() if policy == "zero" else policy, arbiter_factory=arbiter_factory
        )
        self.driver = SimulationDriver.from_simulation(self.sim)
        testcase.addCleanup(self.driver.close)
        self.driver.open()
        self.supervisor_a = self._connect(self.sim.connection_a.bound_port)
        self.supervisor_p = self._connect(self.sim.connection_p.bound_port) if self.sim.connection_p else None
        # A client-side connect can complete before the listener has the connection
        # queued, so cycle 0 could still see Connection A as down. Wait until each
        # adapter has accepted its peer before any cycle runs.
        self._wait_until_accepted(self.sim.connection_a)
        if self.sim.connection_p is not None:
            self._wait_until_accepted(self.sim.connection_p)
        self.telemetry = []
        self.proposals = []

    def _connect(self, port):
        peer = Peer(socket.create_connection((LOCAL, port), timeout=GUARD))
        self.test.addCleanup(peer.close)
        return peer

    @staticmethod
    def _wait_until_accepted(adapter):
        """Event-driven: block on the listener until it is readable, then let the adapter accept.

        Uses the adapter's own accept path (``_poll``), which neither reads data
        nor advances its cycle counter, so the first simulated cycle is unchanged.
        GUARD only fails a hung test; it never paces the run.
        """
        deadline = time.monotonic() + GUARD
        while not adapter.is_connected():
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise AssertionError(f"{adapter._label} did not accept its peer within {GUARD} s")
            select.select(adapter.watch_sockets(), [], [], remaining)
            adapter._poll()

    def approve_all(self, result):
        """Stop condition used as the stub Supervisor's turn between cycles. Never stops."""
        if result.telemetry_sent:
            self.telemetry.append(p.decode_telemetry(self.supervisor_a.read_line()))
        if result.proposal_sent:
            proposal = p.decode_proposal(self.supervisor_p.read_line())
            self.proposals.append(proposal)
            self.supervisor_a.send(p.encode_approved_command(proposal.vx, proposal.vy))
            select.select(self.sim.connection_a.watch_sockets(), [], [], GUARD)
        return False

    def silent(self, result):
        if result.telemetry_sent:
            self.telemetry.append(p.decode_telemetry(self.supervisor_a.read_line()))
        if result.proposal_sent:
            self.proposals.append(p.decode_proposal(self.supervisor_p.read_line()))
        return False


# ---------------------------------------------------------- spies


class SpyP:
    """Wraps a real TcpConnectionP to record calls, keeping its type for the driver."""


def spy_driver(testcase, data=None, policy="zero"):
    log = []
    sim = build_simulation(load_config(data or base_config()), freshness_policy=ZeroPolicy() if policy == "zero" else policy)
    a, pc, loop = sim.connection_a, sim.connection_p, sim.loop
    original = {"service": pc.service if pc else None, "run_cycle": loop.run_cycle, "a_close": a.close}

    def service():
        log.append("p.service")
        original["service"]()

    def run_cycle():
        log.append("loop.run_cycle")
        return original["run_cycle"]()

    if pc is not None:
        pc.service = service
        p_close = pc.close

        def close_p():
            log.append("p.close")
            p_close()

        pc.close = close_p

    def close_a():
        log.append("a.close")
        original["a_close"]()

    loop.run_cycle = run_cycle
    a.close = close_a
    driver = SimulationDriver.from_simulation(sim)
    testcase.addCleanup(driver.close)
    return driver, sim, log


class DriverSequencingTests(unittest.TestCase):
    def test_p_is_serviced_before_each_cycle(self):
        driver, sim, log = spy_driver(self)
        result = driver.run(max_cycles=3)
        self.assertEqual(result, RunResult(3, "cycle_limit"))
        self.assertEqual(log[:6], ["p.service", "loop.run_cycle"] * 3)
        self.assertEqual(sim.loop.cycle, 3)

    def test_external_mode_has_no_p_to_service(self):
        driver, sim, log = spy_driver(self, data=external_config())
        driver.run(max_cycles=2)
        self.assertEqual(log[:2], ["loop.run_cycle"] * 2)
        self.assertIsNone(sim.connection_p)

    def test_cycle_order_inside_the_loop_is_untouched(self):
        driver, sim, _ = spy_driver(self)
        results = []
        driver.run(max_cycles=4, stop=lambda r: results.append(r) or False)
        self.assertEqual([r.cycle for r in results], [0, 1, 2, 3])
        self.assertEqual([r.t_ms for r in results], [0, 100, 200, 300])  # fixed-step, cycle based


class StoppingTests(unittest.TestCase):
    def test_cycle_limit(self):
        driver, sim, _ = spy_driver(self)
        self.assertEqual(driver.run(max_cycles=5), RunResult(5, "cycle_limit"))

    def test_zero_cycles(self):
        driver, sim, log = spy_driver(self)
        self.assertEqual(driver.run(max_cycles=0), RunResult(0, "cycle_limit"))
        self.assertNotIn("loop.run_cycle", log)

    def test_stop_condition_is_checked_after_each_cycle(self):
        driver, sim, _ = spy_driver(self)
        result = driver.run(stop=lambda r: r.cycle == 2)
        self.assertEqual(result, RunResult(3, "stop_condition"))

    def test_stop_condition_and_limit_together(self):
        driver, sim, _ = spy_driver(self)
        self.assertEqual(driver.run(max_cycles=2, stop=lambda r: r.cycle == 5), RunResult(2, "cycle_limit"))

    def test_interrupt_stops_cleanly(self):
        driver, sim, log = spy_driver(self)

        def stop(result):
            if result.cycle == 1:
                raise KeyboardInterrupt
            return False

        # the interrupt arrives after cycle 1 has completed, so two cycles ran
        self.assertEqual(driver.run(stop=stop), RunResult(2, "interrupted"))
        self.assertIn("a.close", log)
        self.assertIn("p.close", log)

    def test_argument_validation(self):
        driver, sim, _ = spy_driver(self)
        for bad in (-1, 1.5, True, "3"):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                driver.run(max_cycles=bad)
        with self.assertRaises(ValueError):
            driver.run(max_cycles=1, stop="yes")


class ShutdownTests(unittest.TestCase):
    def test_normal_exit_closes_both_connections(self):
        driver, sim, log = spy_driver(self)
        driver.run(max_cycles=2)
        self.assertEqual(log[-2:], ["a.close", "p.close"])
        self.assertEqual(sim.connection_a.watch_sockets(), [])
        self.assertEqual(sim.connection_p.watch_sockets(), [])

    def test_exception_closes_both_connections_and_propagates(self):
        driver, sim, log = spy_driver(self)

        def stop(result):
            raise RuntimeError("boom")

        with self.assertRaisesRegex(RuntimeError, "boom"):
            driver.run(stop=stop)
        self.assertEqual(log[-2:], ["a.close", "p.close"])

    def test_listeners_are_released(self):
        sim = build_simulation(load_config(base_config()), freshness_policy=ZeroPolicy())
        driver = SimulationDriver.from_simulation(sim)
        driver.open()
        ports = [sim.connection_a.bound_port, sim.connection_p.bound_port]
        driver.run(max_cycles=1)
        for port in ports:
            with self.assertRaises(OSError):
                socket.create_connection((LOCAL, port), timeout=0.2).close()

    def test_closed_driver_cannot_be_reused(self):
        driver, sim, _ = spy_driver(self)
        driver.run(max_cycles=1)
        with self.assertRaises(RuntimeError):
            driver.run(max_cycles=1)
        driver.close()  # idempotent

    def test_open_failure_closes_everything(self):
        blocker = socket.create_server((LOCAL, 0))
        self.addCleanup(blocker.close)
        data = base_config()
        data["connection_p"]["port"] = blocker.getsockname()[1]  # already in use
        sim = build_simulation(load_config(data), freshness_policy=ZeroPolicy())
        driver = SimulationDriver.from_simulation(sim)
        with self.assertRaises(OSError):
            driver.open()
        self.assertEqual(sim.connection_a.watch_sockets(), [])

    def test_constructor_type_checks(self):
        sim = build_simulation(load_config(base_config()), freshness_policy=ZeroPolicy())
        with self.assertRaises(ValueError):
            SimulationDriver(object(), sim.connection_a)
        with self.assertRaises(ValueError):
            SimulationDriver(sim.loop, object())
        with self.assertRaises(ValueError):
            SimulationDriver(sim.loop, sim.connection_a, object())
        with self.assertRaises(ValueError):
            SimulationDriver(sim.loop, sim.connection_a, sim.connection_p, pacer=object())


class PendingDecisionTests(unittest.TestCase):
    def test_d6_default_policy_holds_still_and_runs(self):
        driver, sim, log = spy_driver(self, policy=None)  # no policy injected: D6 hold-still applies
        self.assertIsInstance(sim.selector._policy, HoldStillPolicy)
        self.assertEqual(driver.run(max_cycles=3), RunResult(3, "cycle_limit"))
        self.assertEqual(sim.arm.position, Position(0.0, 0.0))
        self.assertEqual(log[-2:], ["a.close", "p.close"])

    def test_an_injected_unresolved_policy_still_raises_and_closes(self):
        driver, sim, log = spy_driver(self, policy=UnresolvedFreshnessPolicy())
        with self.assertRaises(PolicyPendingError):
            driver.run(max_cycles=3)
        self.assertEqual(log[-2:], ["a.close", "p.close"])

    def test_d21_several_generators_without_a_priority_rule(self):
        data = base_config()
        data["r2"] = r2_section()
        sim = build_simulation(load_config(data), freshness_policy=ZeroPolicy())
        self.assertIsInstance(sim.loop._arbiter, PendingPriorityArbiter)
        driver = SimulationDriver.from_simulation(sim)
        with self.assertRaises(ArbitrationPendingError):
            driver.run(max_cycles=2)
        self.assertEqual(sim.counter.generated, 0)

    def test_d21_overlapping_r2_r3_windows_are_not_rejected_by_config_or_build(self):
        data = base_config()
        del data["nominal"]
        data["r2"] = {"start_cycle": 0, "duration_cycles": 10, "vx": 5.0, "vy": 0.0}
        data["r3"] = r3_section()
        sim = build_simulation(load_config(data), freshness_policy=ZeroPolicy())
        with self.assertRaises(ArbitrationPendingError):
            SimulationDriver.from_simulation(sim).run(max_cycles=1)

    def test_a_single_generator_needs_no_priority_rule(self):
        sim = build_simulation(load_config(base_config()), freshness_policy=ZeroPolicy())
        self.assertIsInstance(sim.loop._arbiter, SingleSourceArbiter)

    def test_injected_arbiter_factory_receives_named_emitters(self):
        data = base_config()
        data["r2"] = r2_section()
        seen = {}

        def factory(emitters):
            seen.update(emitters)
            return FirstActiveWins([emitters["r2"], emitters["nominal"]])

        sim = build_simulation(load_config(data), freshness_policy=ZeroPolicy(), arbiter_factory=factory)
        self.assertEqual(sorted(seen), ["nominal", "r2"])
        self.assertIsInstance(sim.loop._arbiter, FirstActiveWins)

    def test_arbiter_factory_must_return_an_arbiter_and_needs_stand_in(self):
        data = base_config()
        data["r2"] = r2_section()
        with self.assertRaises(ValueError):
            build_simulation(load_config(data), arbiter_factory=lambda e: "r2 first")
        with self.assertRaises(ValueError):
            build_simulation(load_config(external_config()), arbiter_factory=lambda e: None)

    def test_exit_policy_on_a_propagates(self):
        data = external_config()
        data["connection_a"]["on_disconnect"] = "exit"
        rig = TcpRig(self, data=data)
        rig.supervisor_a.close()
        with self.assertRaises(ConnectionAExitRequested):
            rig.driver.run(max_cycles=200, stop=lambda r: bool(select.select(rig.sim.connection_a.watch_sockets(), [], [], 0.02)) and False)

    def test_build_type_checks(self):
        with self.assertRaises(ValueError):
            build_simulation({"proposal_source": "stand_in"})
        with self.assertRaises(ValueError):
            build_simulation(load_config(base_config()), freshness_policy="zero")


class D5LatestCommandWinsTests(unittest.TestCase):
    """D5 (latest Command wins, confirmed by Aila): several Commands in one cycle."""

    def test_d5_several_commands_in_one_cycle_over_tcp_apply_the_latest(self):
        rig = TcpRig(self, data=external_config(), policy=HoldStillPolicy())
        rig.supervisor_a.send(b"".join(p.encode_approved_command(vx, 0.0) for vx in (1.0, 2.0, 3.0)))
        select.select(rig.sim.connection_a.watch_sockets(), [], [], GUARD)
        with self.assertLogs("simulator.velocity", level="WARNING") as captured:
            result = rig.driver.run(max_cycles=2, stop=rig.silent)
        self.assertEqual(result, RunResult(2, "cycle_limit"))
        xs = [t.arm_x for t in rig.telemetry]
        self.assertAlmostEqual(xs[0], 3.0 * 0.1, delta=1e-12)  # dt = 0.1 in base_config
        self.assertEqual(xs[1], xs[0])  # one-cycle lifetime, then D6 holds still
        self.assertEqual(len(captured.records), 1)
        self.assertEqual(rig.sim.selector.commands_superseded, 2)
        self.assertEqual(rig.sim.loop.counters.commands_accepted, 3)


class RealTimePacerTests(unittest.TestCase):
    def test_pacer_sleeps_to_hold_the_interval(self):
        now = [10.0]
        sleeps = []

        def sleep(seconds):
            sleeps.append(round(seconds, 6))
            now[0] += seconds

        pacer = RealTimePacer(100, clock=lambda: now[0], sleep=sleep)
        pacer.wait_for_cycle(0)
        now[0] += 0.03  # cycle 0 took 30 ms
        pacer.wait_for_cycle(1)
        now[0] += 0.25  # cycle 1 overran: now 10.35, cycles 2 (due 10.2) and 3 (due 10.3) are late
        pacer.wait_for_cycle(2)
        pacer.wait_for_cycle(3)
        pacer.wait_for_cycle(4)  # due 10.4: back on schedule, no catch-up by skipping
        self.assertEqual(sleeps, [0.07, 0.05])
        self.assertEqual(pacer.overruns, 2)

    def test_pacer_validation(self):
        for bad in (0, -5, 1.5, True):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                RealTimePacer(bad)

    def test_driver_uses_the_pacer_and_t_ms_stays_cycle_based(self):
        now = [0.0]
        waits = []

        def sleep(seconds):
            waits.append(seconds)
            now[0] += seconds

        sim = build_simulation(load_config(external_config()), freshness_policy=ZeroPolicy())
        driver = SimulationDriver.from_simulation(sim, pacer=RealTimePacer(100, clock=lambda: now[0], sleep=sleep))
        results = []
        driver.run(max_cycles=3, stop=lambda r: results.append(r.t_ms) or False)
        self.assertEqual(len(waits), 2)
        self.assertEqual(results, [0, 100, 200])


class TcpLoopbackIntegrationTests(unittest.TestCase):
    def test_nominal_run_over_real_sockets(self):
        rig = TcpRig(self)
        result = rig.driver.run(max_cycles=5, stop=rig.approve_all)
        self.assertEqual(result, RunResult(5, "cycle_limit"))
        self.assertEqual([t.arm_x for t in rig.telemetry], [0.0, 0.1, 0.2, 0.2, 0.2])
        self.assertEqual([(q.seq, q.vx, q.vy) for q in rig.proposals], [(0, 1.0, 0.0), (1, 1.0, 0.0)])
        counters = rig.sim.loop.counters
        self.assertEqual((counters.telemetry_sent, counters.proposals_generated, counters.proposals_sent), (5, 2, 2))
        self.assertEqual(counters.proposals_generated, rig.sim.counter.generated)

    def test_seeded_vitals_reach_the_supervisor_inside_the_band(self):
        rig = TcpRig(self)
        rig.driver.run(max_cycles=20, stop=rig.silent)
        self.assertEqual(len(rig.telemetry), 20)
        self.assertTrue(all(60 <= t.hr <= 80 and 95 <= t.spo2 <= 99 for t in rig.telemetry))

    def test_external_mode_with_ignored_sections_builds_and_runs_without_p_or_generators(self):
        data = external_config()
        data["connection_p"] = base_config()["connection_p"]  # ignored (3A.12.b)
        data["nominal"] = base_config()["nominal"]  # enabled, forced off (6.9.b)
        self.assertNotIn("r2", data)
        self.assertNotIn("r3", data)
        with self.assertLogs("simulator.config", level="WARNING") as captured:
            rig = TcpRig(self, data=data)
        self.assertEqual(sum("connection_p section is ignored" in m for m in captured.output), 1)
        self.assertEqual(sum("nominal generator is forced off" in m for m in captured.output), 1)
        self.assertEqual(len(captured.output), 2)

        self.assertIsNone(rig.sim.config.connection_p)
        self.assertIsNone(rig.sim.config.nominal)
        self.assertIsNone(rig.sim.connection_p)
        self.assertIsNone(rig.supervisor_p)
        self.assertIsNone(rig.sim.counter)
        self.assertEqual(dict(rig.sim.emitters), {})
        self.assertIsNone(rig.sim.loop._arbiter)

        def turn(result):
            rig.silent(result)
            if result.cycle == 1:  # the Supervisor approves one Command, read in cycle 2
                rig.supervisor_a.send(p.encode_approved_command(0.5, 0.0))
                select.select(rig.sim.connection_a.watch_sockets(), [], [], GUARD)
            if result.cycle == 3:  # a Proposal line on A is misdirected, read in cycle 4
                rig.supervisor_a.send(p.encode_proposal(0, 9.0, 9.0))
                select.select(rig.sim.connection_a.watch_sockets(), [], [], GUARD)
            return False

        result = rig.driver.run(max_cycles=6, stop=turn)
        self.assertEqual(result, RunResult(6, "cycle_limit"))
        self.assertEqual(len(rig.telemetry), 6)
        self.assertEqual([t.t_ms for t in rig.telemetry], [0, 100, 200, 300, 400, 500])
        # Only the approved Command moved the arm. ZeroPolicy is test-only (D6 pending).
        self.assertEqual([t.arm_x for t in rig.telemetry], [0.0, 0.0, 0.05, 0.05, 0.05, 0.05])
        counters = rig.sim.loop.counters
        self.assertEqual((counters.commands_accepted, counters.misdirected), (1, 1))
        self.assertEqual((counters.proposals_generated, counters.proposals_sent, counters.proposals_dropped), (0, 0, 0))
        self.assertEqual(rig.proposals, [])
        self.assertEqual(rig.sim.connection_a.watch_sockets(), [])  # closed by the driver

    def test_r4_changes_telemetry_only(self):
        data = external_config()
        data["vitals"] = {"script": [[70, 98]] * 10}
        data["r4"] = {"start_cycle": 2, "duration_cycles": 2, "mode": "step", "hr": 250, "spo2": 40}
        rig = TcpRig(self, data=data)
        rig.driver.run(max_cycles=6, stop=rig.silent)
        self.assertEqual([(t.hr, t.spo2) for t in rig.telemetry], [(70, 98)] * 2 + [(250, 40)] * 2 + [(70, 98)] * 2)
        self.assertEqual(rig.sim.arm.position, Position(0.0, 0.0))

    def test_unanswered_r2_proposals_never_move_the_arm(self):
        data = base_config()
        del data["nominal"]
        data["r2"] = {"start_cycle": 0, "duration_cycles": 8, "vx": 1000.0, "vy": -1000.0}
        rig = TcpRig(self, data=data)
        rig.driver.run(max_cycles=8, stop=rig.silent)
        self.assertEqual(len(rig.proposals), 8)
        self.assertTrue(all((q.vx, q.vy) == (1000.0, -1000.0) for q in rig.proposals))  # unclamped on the wire
        self.assertEqual(rig.sim.arm.position, Position(0.0, 0.0))
        self.assertEqual(rig.sim.loop.counters.commands_accepted, 0)

    def test_proposal_lines_on_connection_a_never_move_the_arm(self):
        rig = TcpRig(self, data=external_config())

        def inject(result):
            rig.silent(result)
            rig.supervisor_a.send(p.encode_proposal(9, 50.0, 50.0))
            select.select(rig.sim.connection_a.watch_sockets(), [], [], GUARD)
            return False

        rig.driver.run(max_cycles=4, stop=inject)
        self.assertEqual(rig.sim.arm.position, Position(0.0, 0.0))
        self.assertEqual(rig.sim.loop.counters.misdirected, 3)
        self.assertEqual(rig.sim.loop.counters.commands_accepted, 0)

    def test_r3_proposals_move_the_arm_only_through_approved_commands(self):
        data = base_config()
        del data["nominal"]
        data["r3"] = r3_section()
        data["arm"]["initial_position"] = [0.0, 0.5]
        rig = TcpRig(self, data=data)
        rig.driver.run(max_cycles=12, stop=rig.approve_all)
        self.assertEqual(len(rig.proposals), 12)
        self.assertGreater(rig.sim.arm.position.x, 1.0)  # no Simulator-side keep-out clamping
        self.assertEqual(rig.sim.loop.counters.commands_accepted, 11)

    def test_r3_reject_all_keeps_the_arm_outside_the_keep_out_region(self):
        # Requirement 8.7: with a reject-all (silent) stub the arm stays outside the region.
        # R3 only, so a single emitter and no D21 precedence rule. Production D6 policy.
        data = base_config()
        del data["nominal"]
        data["r3"] = r3_section()  # (0.0, 0.5) -> (3.0, 0.5), straight through x 1.0..2.0
        data["arm"]["initial_position"] = [0.0, 0.5]
        cycles = data["r3"]["max_duration_cycles"] + 5  # the whole R3 window and beyond
        rig = TcpRig(self, data=data, policy=HoldStillPolicy())
        rect = rig.sim.config.r3.keep_out
        initial = Position(0.0, 0.5)
        self.assertFalse(rect.contains(initial.x, initial.y))

        # Reference stream from the same Config: the planned path must really cross the region.
        reference = R3Generator(rig.sim.config.r3)
        expected = [v for v in (reference.next_proposal_velocity(c) for c in range(cycles)) if v is not None]
        self.assertIsNotNone(reference.planned_entry_cycle)
        self.assertEqual(reference.planned_position, (3.0, 0.5))  # path complete inside the run

        with self.assertLogs("simulator.velocity", level="WARNING") as captured:
            result = rig.driver.run(max_cycles=cycles, stop=rig.silent)
        self.assertEqual(result, RunResult(cycles, "cycle_limit"))
        self.assertEqual(len(captured.records), cycles)  # D6: every cycle without a Command held still

        self.assertGreater(len(rig.proposals), 0)
        self.assertEqual([(q.vx, q.vy) for q in rig.proposals], [(v.vx, v.vy) for v in expected])
        self.assertEqual(rig.sim.loop.counters.commands_accepted, 0)

        positions = [(t.arm_x, t.arm_y) for t in rig.telemetry]
        self.assertEqual(len(positions), cycles)
        self.assertFalse(any(rect.contains(x, y) for x, y in positions))
        self.assertFalse(any(segment_intersects_rect(a, b, rect) for a, b in zip(positions, positions[1:])))
        self.assertTrue(all(pos == (initial.x, initial.y) for pos in positions))
        self.assertEqual(rig.sim.arm.position, initial)

    def test_inbound_bytes_on_p_are_drained_by_the_drivers_service_call(self):
        rig = TcpRig(self)
        rig.supervisor_p.send(b"unexpected inbound data\n")
        select.select(rig.sim.connection_p.watch_sockets(), [], [], GUARD)
        rig.driver.run(max_cycles=3, stop=rig.silent)
        self.assertEqual(rig.sim.connection_p.inbound_bytes_discarded, len(b"unexpected inbound data\n"))

    def test_p_peer_leaving_does_not_end_the_run(self):
        rig = TcpRig(self)
        rig.supervisor_p.close()
        result = rig.driver.run(max_cycles=6, stop=lambda r: bool(rig.supervisor_a.lines_available()) and False)
        self.assertEqual(result, RunResult(6, "cycle_limit"))
        counters = rig.sim.loop.counters
        self.assertEqual(counters.telemetry_sent, 6)
        self.assertEqual(counters.proposals_generated, counters.proposals_sent + counters.proposals_dropped)


if __name__ == "__main__":
    unittest.main()
