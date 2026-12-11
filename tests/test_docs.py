"""Content checks for the integration note and the README Simulator section.

These guard against the handoff documents drifting from the code: the JSON
examples are compared with the real encoders and the documented arguments with
the real ``run_from_config`` signature.
"""

import inspect
import json
import pathlib
import re
import unittest

from simulator import protocol as p
from simulator.app import run_from_config

ROOT = pathlib.Path(__file__).resolve().parent.parent
NOTE = ROOT / "docs" / "simulator-integration.md"
README = ROOT / "README.md"


def read(path):
    return path.read_text(encoding="utf-8")


def section(text, heading):
    """Body of a level-2 Markdown section, up to the next level-2 heading."""
    match = re.search(rf"^## {re.escape(heading)}[^\n]*\n(.*?)(?=^## |\Z)", text, re.M | re.S)
    if match is None:
        raise AssertionError(f"section not found: {heading}")
    return match.group(1)


class IntegrationNoteTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.note = read(NOTE)

    def test_connections_and_message_types_are_described(self):
        topology = section(self.note, "Connection topology")
        for text in ("Connection A", "Connection P", "`telemetry`", "`approved_command`", "`proposal`"):
            self.assertIn(text, self.note)
        self.assertRegex(topology, r"A \(arm link\) \| `telemetry` \| Simulator to Supervisor")
        self.assertRegex(topology, r"A \(arm link\) \| `approved_command` \| Supervisor to Simulator")
        self.assertRegex(topology, r"P \(proposal link\) \| `proposal` \| AI command source to Supervisor")
        self.assertIn("Every message has a `type` field", topology)
        self.assertIn("never an actuator Command", topology)
        self.assertIn("Only a valid one moves the arm", topology)

    def test_json_examples_match_the_real_encoders(self):
        expected = [
            p.encode_telemetry(1234, 0.12, 0.4, 72, 98),
            p.encode_approved_command(0.1, 0.0),
            p.encode_proposal(7, 5.0, 0.0),
        ]
        for line in expected:
            self.assertIn(line.decode("utf-8").rstrip("\n"), self.note)

    def test_every_json_example_in_the_note_has_a_type_field(self):
        blocks = re.findall(r"```json\n(.*?)\n```", self.note, re.S)
        self.assertEqual(len(blocks), 3)
        types = {json.loads(block)["type"] for block in blocks}
        self.assertEqual(types, {"telemetry", "approved_command", "proposal"})

    def test_protocol_version_and_framing(self):
        self.assertIn(f"PROTOCOL_VERSION = {p.PROTOCOL_VERSION}", self.note)
        self.assertIn("JSON Lines", self.note)
        self.assertIn("single `\\n`", self.note)

    def test_operating_modes_share_one_schema(self):
        modes = section(self.note, "Operating modes")
        self.assertIn("`stand_in`", modes)
        self.assertIn("`external`", modes)
        self.assertIn("same `proposal` schema", modes)

    def test_scenarios_and_out_of_scope_items(self):
        scenarios = section(self.note, "Scenario behaviour")
        for name in ("S1 normal operation", "R2 out-of-range", "R3 keep-out path", "R4 abnormal vitals"):
            self.assertIn(name, scenarios)
        self.assertIn("S2 (CPU flood), S3 (AI delay) and S4 (AI killed)", scenarios)
        self.assertIn("Outside this Simulator's responsibility", scenarios)

    def test_d20_initial_values_are_documented_as_initial_and_tunable(self):
        timing = section(self.note, "Timing values")
        for row in (
            r"\| Control period \| 10 ms \|",
            r"\| Telemetry freshness limit \| 50 ms \|",
            r"\| `command_stale_timeout_cycles` \| 5 \|",
            r"\| Trajectory validation horizon \| 6 cycles \|",
        ):
            self.assertRegex(timing, row)
        self.assertIn("initial values, tunable", timing)
        self.assertIn("team-confirmed", self.note[self.note.index("## Timing values") :][:120])

    def test_supervisor_responsibilities_are_separate_and_not_claimed_verified(self):
        contract = section(self.note, "Supervisor contract")
        self.assertIn("no Supervisor code", contract)
        self.assertIn("none of these has been verified here", contract)
        for duty in ("latest actual position", "whole swept trajectory", "Telemetry freshness", "command staleness"):
            self.assertIn(duty, contract)
        timing = section(self.note, "Timing values")
        self.assertIn("| Simulator side | Supervisor side |", timing)
        self.assertEqual(timing.count("Not used by the Simulator"), 2)

    def test_run_from_config_arguments_match_the_signature(self):
        running = section(self.note, "Running the Simulator")
        for name in inspect.signature(run_from_config).parameters:
            self.assertRegex(running, rf"\b{name}\b")
        self.assertIn("There is no command-line interface", running)
        self.assertNotIn("python -m simulator", self.note)

    def test_pending_decisions_are_listed(self):
        pending = section(self.note, "Pending decisions")
        for decision in ("D5", "D7", "D8", "D21", "D25"):
            self.assertRegex(pending, rf"(?m)^\| {decision} \|", msg=decision)
        for confirmed in ("D1", "D2", "D6"):  # team-confirmed and documented in their own sections
            self.assertNotRegex(pending, rf"(?m)^\| {confirmed} \|", msg=confirmed)
        self.assertIn("not approved", self.note)
        self.assertIn("acknowledgement of Requirements 12.5 and 12.6 is **outstanding**", self.note)

    def test_d6_hold_still_policy_is_documented(self):
        d6 = section(self.note, "Missing or stale Commands")
        self.assertIn("`simulator/velocity.py::HoldStillPolicy`", d6)
        self.assertIn("`vx = 0`, `vy = 0`", d6)
        self.assertIn("never repeated or reused", d6)
        self.assertIn("`command_stale_timeout_cycles` (5, configurable)", d6)
        self.assertIn("`simulator.velocity` logger", d6)
        self.assertIn("`VelocitySelector.event_counts`", d6)
        contract = section(self.note, "Supervisor contract")
        self.assertIn("applies each approved Command for one cycle only", contract)
        self.assertNotIn("stays applied", self.note)

    def test_six_cycle_horizon_is_never_described_as_a_command_lifetime(self):
        for wording in ("stay applied", "stays applied", "may stay", "remain applied", "remains applied", "active period"):
            self.assertNotIn(wording, self.note)
        # Every mention of a Command lifetime is a denial.
        for match in re.finditer(r"Command lifetime", self.note):
            preceding = self.note[max(0, match.start() - 40) : match.start()]
            self.assertRegex(preceding, r"(not|\*\*not\*\*) a $", msg=preceding)
        timing = section(self.note, "Timing values")
        self.assertRegex(timing, r"\| Trajectory validation horizon \| 6 cycles \|[^\n]*Supervisor-side validation horizon")
        self.assertRegex(timing, r"\| Trajectory validation horizon \| 6 cycles \|[^\n]*\*\*not\*\* a Command lifetime")
        self.assertRegex(timing, r"\| `command_stale_timeout_cycles` \| 5 \|[^\n]*not a Command lifetime")

    def test_one_fresh_command_per_cycle_and_safe_stop_are_documented(self):
        contract = section(self.note, "Supervisor contract")
        self.assertIn("one fresh approved Command every 10 ms cycle", contract)
        self.assertIn("over the 6-cycle trajectory validation horizon", contract)
        self.assertIn("applies each approved Command for one cycle only", contract)
        safe_stop = p.encode_approved_command(0.0, 0.0).decode("utf-8").rstrip("\n")
        self.assertIn(safe_stop, contract)
        timing = section(self.note, "Timing values")
        self.assertRegex(timing, r"\| Control period \| 10 ms \|[^\n]*one fresh approved Command every 10 ms cycle")
        d6 = section(self.note, "Missing or stale Commands")
        self.assertIn("safe-stop Command (`vx = 0`, `vy = 0`) is a fresh Command, not a missing one", d6)

    def test_missing_command_counter_is_documented_with_its_access_path(self):
        d6 = section(self.note, "Missing or stale Commands")
        self.assertIn("**Missing-Command event counter.**", d6)
        for key in ("CommandState.NO_NEW_COMMAND", "CommandState.STALE", "CommandState.CONNECTION_LOST"):
            self.assertIn(f"| `{key}` |", d6)
        self.assertIn("`simulation.selector.event_counts`", d6)
        self.assertIn("`run_from_config` returns only the exit status and does not expose the counter", d6)

    def test_documented_counter_access_matches_the_code(self):
        from simulator.config import load_config
        from simulator.driver import build_simulation
        from simulator.velocity import CommandState
        from tests.test_config import external_config

        simulation = build_simulation(load_config(external_config()))
        counts = simulation.selector.event_counts
        self.assertEqual(set(counts), {CommandState.NO_NEW_COMMAND, CommandState.STALE, CommandState.CONNECTION_LOST})
        self.assertIs(type(inspect.signature(run_from_config).return_annotation), str)  # "int": status only
        self.assertEqual(inspect.signature(run_from_config).return_annotation, "int")

    def test_unresolved_policies_are_not_presented_as_implemented(self):
        self.assertIn("Raises `MultipleCommandsError`", self.note)
        self.assertIn("raise `ArbitrationPendingError` unless the caller injects a rule", self.note)
        self.assertNotRegex(self.note, r"(?i)stale (command|commands) (are|is) (held|zeroed)")

    def test_confirmed_network_configuration_is_documented(self):
        network = section(self.note, "Network configuration")
        self.assertRegex(network, r"\| A \(arm link\) \| `listen` \| `0\.0\.0\.0` \| 5000 \|")
        self.assertRegex(network, r"\| P \(proposal link\) \| `listen` \| `0\.0\.0\.0` \| 5001 \|")
        self.assertIn("the QNX Supervisor connects to the Simulator", network)
        self.assertIn("both ports stay configurable", network)
        self.assertIn("no built-in default", network)
        self.assertIn("D1, D2, D6, D15, D18, D19", self.note)

    def test_only_the_confirmed_port_numbers_are_documented(self):
        numbers = set(re.findall(r"\bport\s*[:=]?\s*(\d{2,5})\b", self.note, re.I))
        numbers |= set(re.findall(r"\| (\d{4,5}) \|", section(self.note, "Network configuration")))
        self.assertEqual(numbers, {"5000", "5001"})
        self.assertNotIn("9000", self.note)

    def test_trusted_network_and_disclaimer(self):
        self.assertIn("Trusted network, single peer", self.note)
        self.assertIn("placeholder values, not team-approved, not clinical or safety limits", self.note.lower())


class ReadmeSimulatorSectionTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.readme = read(README)
        cls.simulator = section(cls.readme, "Simulator")

    def test_unrelated_content_is_preserved(self):
        # The committed README is the single line "# safebeat". It must stay the first line.
        self.assertEqual(self.readme.splitlines()[0], "# safebeat")
        self.assertEqual(re.findall(r"^## .*$", self.readme, re.M), ["## Simulator"])

    def test_confirmed_network_setup_replaces_the_undecided_statement(self):
        self.assertNotIn("none is decided yet", self.readme)
        for text in ("`0.0.0.0`", "Connection A on port 5000", "Connection P on port 5001",
                     "the QNX Supervisor connects to it", "Both ports remain configurable"):
            self.assertIn(text, self.simulator)

    def test_nonexistent_cli_and_port_defaults_are_gone(self):
        for stale in ("python -m simulator", "--host", "--port", "--interval", "--target-x", "--speed", "9000"):
            self.assertNotIn(stale, self.readme)

    def test_telemetry_example_matches_the_encoder(self):
        line = p.encode_telemetry(1234, 0.12, 0.4, 72, 98).decode("utf-8").rstrip("\n")
        self.assertIn(line, self.simulator)
        example = json.loads(re.search(r"`(\{.*?\})`", self.simulator).group(1))
        self.assertEqual(example["type"], "telemetry")
        self.assertIs(type(example["hr"]), int)
        self.assertIs(type(example["spo2"]), int)

    def test_links_to_the_integration_note_and_describes_the_entry_point(self):
        self.assertIn("(docs/simulator-integration.md)", self.simulator)
        self.assertTrue(NOTE.exists())
        self.assertIn("`run_from_config()`", self.simulator)
        self.assertIn("`simulator/app.py`", self.simulator)
        self.assertIn("no command-line interface", self.simulator)


if __name__ == "__main__":
    unittest.main()
