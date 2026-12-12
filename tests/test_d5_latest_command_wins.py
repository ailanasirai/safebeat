"""D5 (latest Command wins, confirmed by Aila): several approved Commands in one cycle.

Socket-free and deterministic: Connection A is scripted per cycle, so "several
Commands in one cycle" means several lines in one receive() call. The production
D6 HoldStillPolicy is used throughout. Test-only values: 125 ms cycle, so
dt = 0.125 and every expected position is exact in binary floating point.
"""

import logging
import unittest

from simulator import protocol as p
from simulator import velocity as velocity_module
from simulator.arm import ArmModel, Position
from simulator.loop import LoopConfig, SimulationLoop, SingleSourceArbiter
from simulator.proposals import ProposalEmitter, R2Config, R2Generator, SequenceCounter
from simulator.velocity import CommandState, HoldStillPolicy, VelocitySelector
from simulator.vitals import ScriptedVitals, VitalsGenerator
from tests.doubles import InMemoryConnectionA, InMemoryConnectionP

INTERVAL_MS = 125  # test-only
DT = INTERVAL_MS / 1000
TIMEOUT = 5  # the team's command_stale_timeout_cycles (D20)


def cmd(vx, vy=0.0):
    return p.encode_approved_command(vx, vy)


def build(receive_script, *, proposals=False):
    a = InMemoryConnectionA(receive_script=receive_script)
    selector = VelocitySelector(TIMEOUT, HoldStillPolicy())
    arm = ArmModel(0.0, 0.0)
    p_conn = arbiter = None
    if proposals:
        p_conn = InMemoryConnectionP()
        r2 = R2Generator(R2Config(0, 6, 9.0, -9.0))
        arbiter = SingleSourceArbiter(ProposalEmitter(r2, SequenceCounter()))
    loop = SimulationLoop(
        LoopConfig(INTERVAL_MS),
        a,
        arm,
        selector,
        VitalsGenerator(ScriptedVitals([(70, 98)] * 50), None),
        connection_p=p_conn,
        arbiter=arbiter,
    )
    return loop, selector, arm, p_conn


def run_cycles(loop, n):
    """Run n cycles and return (state, x) per cycle, with the D6 warnings captured."""
    out = []
    with LogCapture() as logs:
        for _ in range(n):
            result = loop.run_cycle()
            out.append((result.state, result.telemetry.arm_x))
    return out, logs.records


class LogCapture:
    """Captures simulator.velocity records without failing when there are none."""

    def __enter__(self):
        self.records = []
        self._logger = logging.getLogger("simulator.velocity")
        self._handler = logging.Handler(level=logging.DEBUG)
        self._handler.emit = self.records.append
        self._logger.addHandler(self._handler)
        self._propagate, self._logger.propagate = self._logger.propagate, False
        return self

    def __exit__(self, *exc):
        self._logger.removeHandler(self._handler)
        self._logger.propagate = self._propagate


class SingleCommandTests(unittest.TestCase):
    def test_one_command_is_applied_exactly_as_before(self):
        loop, selector, arm, _ = build([[cmd(1.0, -2.0)]])
        steps, _ = run_cycles(loop, 1)
        self.assertEqual(steps, [(CommandState.FRESH, 0.125)])
        self.assertEqual(arm.position, Position(0.125, -0.25))
        self.assertEqual(selector.last_command, p.ApprovedCommand(1.0, -2.0))
        self.assertEqual(selector.commands_superseded, 0)
        self.assertEqual(loop.counters.commands_accepted, 1)


class LatestCommandWinsTests(unittest.TestCase):
    def test_two_commands_in_one_cycle_apply_the_later_one(self):
        loop, selector, arm, _ = build([[cmd(1.0) + cmd(2.0)]])
        steps, _ = run_cycles(loop, 1)
        self.assertEqual(steps, [(CommandState.FRESH, 0.25)])  # 2.0 * dt, not 1.0 * dt
        self.assertEqual(selector.commands_superseded, 1)
        self.assertEqual(loop.counters.commands_accepted, 2)

    def test_three_commands_in_one_write_apply_the_third(self):
        # Requirement 4A.6: "send three Commands in one write and assert the third is applied".
        loop, selector, arm, _ = build([[cmd(1.0) + cmd(2.0) + cmd(4.0, 8.0)]])
        run_cycles(loop, 1)
        self.assertEqual(arm.position, Position(0.5, 1.0))
        self.assertEqual(selector.last_command, p.ApprovedCommand(4.0, 8.0))
        self.assertEqual(selector.commands_superseded, 2)

    def test_many_commands_split_across_chunks_apply_the_last_in_arrival_order(self):
        stream = b"".join(cmd(float(v)) for v in (8, 1, 6, 2, 4))  # latest is 4.0, not the largest
        chunks = [stream[:7], stream[7:50], stream[50:51], stream[51:]]  # lines split mid-way, TCP style
        loop, selector, arm, _ = build([chunks])
        run_cycles(loop, 1)
        self.assertEqual(arm.position, Position(0.5, 0.0))
        self.assertEqual(selector.commands_superseded, 4)
        self.assertEqual(loop.counters.commands_accepted, 5)

    def test_several_commands_no_longer_raise(self):
        self.assertFalse(hasattr(velocity_module, "MultipleCommandsError"))
        loop, _, _, _ = build([[cmd(1.0) + cmd(2.0) + cmd(3.0) + cmd(4.0)]])
        loop.run_cycle()  # must not raise
        self.assertEqual(loop.cycle, 1)

    def test_invalid_and_misdirected_lines_never_replace_the_valid_command(self):
        lines = (
            cmd(2.0)
            + b'{"type":"approved_command","vx":NaN,"vy":0.0}\n'  # invalid
            + b'{"type":"approved_command","vx":"9","vy":0.0}\n'  # invalid
            + p.encode_proposal(0, 9.0, 9.0)  # misdirected on A
            + b"not json\n"
        )
        loop, selector, arm, _ = build([[lines]])
        run_cycles(loop, 1)
        self.assertEqual(arm.position, Position(0.25, 0.0))
        self.assertEqual(selector.commands_superseded, 0)
        counters = loop.counters
        self.assertEqual((counters.commands_accepted, counters.invalid, counters.misdirected), (1, 3, 1))


class OneCycleLifetimeTests(unittest.TestCase):
    def test_the_selected_command_applies_for_one_cycle_then_d6_holds_still(self):
        loop, selector, arm, _ = build([[cmd(1.0) + cmd(2.0)]])  # nothing after cycle 0
        steps, records = run_cycles(loop, 1 + TIMEOUT + 2)
        self.assertEqual(steps[0], (CommandState.FRESH, 0.25))
        # cycles 1..5 missing, 6..7 stale: the arm never moves again, nothing is reused
        expected = [(CommandState.NO_NEW_COMMAND, 0.25)] * TIMEOUT + [(CommandState.STALE, 0.25)] * 2
        self.assertEqual(steps[1:], expected)
        self.assertEqual(arm.velocity, (0.0, 0.0))
        self.assertEqual(len(records), TIMEOUT + 2)  # one D6 warning per cycle without a fresh Command
        self.assertTrue(all("velocity=(0.0, 0.0)" in r.getMessage() for r in records))
        self.assertEqual(selector.event_counts[CommandState.NO_NEW_COMMAND], TIMEOUT)
        self.assertEqual(selector.event_counts[CommandState.STALE], 2)

    def test_a_superseded_command_is_never_applied_later(self):
        loop, selector, arm, _ = build([[cmd(1.0) + cmd(2.0)], [], [cmd(4.0)]])
        steps, _ = run_cycles(loop, 3)
        # cycle 0: 2.0; cycle 1: held still (1.0 does not come back); cycle 2: 4.0
        self.assertEqual([x for _, x in steps], [0.25, 0.25, 0.75])
        self.assertEqual(selector.commands_superseded, 1)


class CommandsAcrossCyclesTests(unittest.TestCase):
    def test_commands_in_different_cycles_each_apply_in_their_own_cycle(self):
        script = [[cmd(1.0)], [cmd(2.0) + cmd(-1.0)], [], [cmd(4.0)], [cmd(0.0)]]
        loop, selector, arm, _ = build(script)
        steps, records = run_cycles(loop, 5)
        self.assertEqual(
            steps,
            [
                (CommandState.FRESH, 0.125),  # 1.0
                (CommandState.FRESH, 0.0),  # -1.0 (latest of 2.0, -1.0)
                (CommandState.NO_NEW_COMMAND, 0.0),  # D6: held still
                (CommandState.FRESH, 0.5),  # 4.0
                (CommandState.FRESH, 0.5),  # explicit safe stop 0.0 is a fresh Command
            ],
        )
        self.assertEqual(len(records), 1)
        self.assertEqual(selector.commands_superseded, 1)
        self.assertEqual(loop.counters.commands_accepted, 5)


class ProposalHandlingUnchangedTests(unittest.TestCase):
    def run_proposals(self, script):
        loop, _, _, p_conn = build(script, proposals=True)
        run_cycles(loop, 8)
        return p_conn.sent, loop.counters

    def test_proposal_stream_is_identical_with_single_or_multiple_commands_per_cycle(self):
        single, single_counters = self.run_proposals([[cmd(1.0)]] * 8)
        multiple, multiple_counters = self.run_proposals([[cmd(5.0) + cmd(1.0)]] * 8)
        self.assertEqual(multiple, single)
        self.assertEqual(len(multiple), 6)
        self.assertEqual(p.decode_proposal(multiple[0].rstrip(b"\n")), p.Proposal(0, 9.0, -9.0))
        for name in ("proposals_generated", "proposals_sent", "proposals_dropped"):
            self.assertEqual(getattr(multiple_counters, name), getattr(single_counters, name), name)

    def test_proposals_on_a_stay_misdirected_and_never_count_as_commands(self):
        loop, selector, arm, _ = build([[p.encode_proposal(0, 9.0, 9.0) + p.encode_proposal(1, 9.0, 9.0)]])
        steps, _ = run_cycles(loop, 1)
        self.assertEqual(steps, [(CommandState.NO_NEW_COMMAND, 0.0)])
        self.assertEqual((loop.counters.misdirected, loop.counters.commands_accepted), (2, 0))
        self.assertEqual(selector.commands_superseded, 0)


if __name__ == "__main__":
    unittest.main()
