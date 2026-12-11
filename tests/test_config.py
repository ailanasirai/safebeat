"""Config loader tests. Every value is test-only, not a deployment or team value."""

import copy
import json
import unittest

from simulator.config import ConfigError, SimulatorConfig, load_config
from simulator.transport import OnDisconnect, Role
from simulator.vitals import R4Mode


def base_config():
    """A complete stand-in config with test-only values. Port 0 means OS-assigned (tests only)."""
    return {
        "proposal_source": "stand_in",
        "loop": {"cycle_interval_ms": 100},
        "velocity": {"command_stale_timeout_cycles": 5},
        "arm": {"initial_position": [0.0, 0.0], "targets": {"a": [0.2, 0.0]}, "arrival_tolerance": 0.01},
        "vitals": {"seed": 7, "band": {"hr_min": 60, "hr_max": 80, "spo2_min": 95, "spo2_max": 99}},
        "connection_a": {
            "role": "listen",
            "host": "127.0.0.1",
            "port": 0,
            "send_timeout_s": 2.0,
            "retry_interval_cycles": 1,
            "max_line_bytes": 1000,
            "on_disconnect": "reconnect",
        },
        "connection_p": {
            "role": "listen",
            "host": "127.0.0.1",
            "port": 0,
            "send_timeout_s": 2.0,
            "retry_interval_cycles": 1,
            "on_disconnect": "reconnect",
        },
        "nominal": {"enabled": True, "targets": ["a"], "speed": 1.0, "dwell_cycles": 0, "start_cycle": 0},
    }


def external_config():
    config = base_config()
    for key in ("connection_p", "nominal"):
        del config[key]
    config["proposal_source"] = "external"
    return config


def r2_section():
    return {"start_cycle": 1, "duration_cycles": 2, "vx": 5.0, "vy": 0.0}


def r3_section():
    return {
        "start_cycle": 0,
        "speed": 1.0,
        "start_position": [0.0, 0.5],
        "waypoints": [[3.0, 0.5]],
        "max_duration_cycles": 50,
        "keep_out": {"x_min": 1.0, "x_max": 2.0, "y_min": 0.0, "y_max": 1.0},
    }


def r4_section():
    return {"start_cycle": 2, "duration_cycles": 3, "mode": "ramp", "hr": 130, "ramp_cycles": 2}


class ValidConfigTests(unittest.TestCase):
    def test_stand_in_config_builds_component_configs(self):
        config = load_config(base_config())
        self.assertIsInstance(config, SimulatorConfig)
        self.assertEqual(config.proposal_source, "stand_in")
        self.assertEqual(config.loop.cycle_interval_ms, 100)
        self.assertEqual(config.command_stale_timeout_cycles, 5)
        self.assertIs(config.connection_a.role, Role.LISTEN)
        self.assertIs(config.connection_a.on_disconnect, OnDisconnect.RECONNECT)
        self.assertEqual(config.connection_a.send_timeout, 2.0)
        self.assertIs(config.connection_p.on_disconnect, OnDisconnect.RECONNECT)
        self.assertEqual(config.generator_names, ("nominal",))

    def test_generator_dt_and_positions_come_from_shared_sections(self):
        data = base_config()
        data["r3"] = r3_section()
        config = load_config(data)
        self.assertEqual(config.nominal.dt, 0.1)
        self.assertEqual(config.r3.dt, 0.1)
        self.assertEqual(config.nominal.start_position, (0.0, 0.0))
        self.assertEqual(config.nominal.targets, {"a": (0.2, 0.0)})
        self.assertEqual(config.r3.arrival_tolerance, 0.01)

    def test_all_optional_sections(self):
        data = base_config()
        data.update(r2=r2_section(), r3=r3_section(), r4=r4_section(), disclaimer="placeholder values")
        config = load_config(data)
        self.assertEqual(config.generator_names, ("nominal", "r2", "r3"))
        self.assertEqual((config.r2.vx, config.r2.vy), (5.0, 0.0))
        self.assertIs(config.r4.mode, R4Mode.RAMP)
        self.assertEqual(config.disclaimer, "placeholder values")

    def test_external_mode(self):
        config = load_config(external_config())
        self.assertIsNone(config.connection_p)
        self.assertEqual(config.generator_names, ())

    def test_script_vitals(self):
        data = base_config()
        data["vitals"] = {"script": [[70, 98], [250, 40]]}
        self.assertEqual(load_config(data).vitals.script, ((70, 98), (250, 40)))

    def test_large_finite_r2_values_are_not_clamped(self):
        data = base_config()
        data["r2"] = {"start_cycle": 0, "duration_cycles": 1, "vx": 1e300, "vy": -1000.0}
        self.assertEqual(load_config(data).r2.vx, 1e300)

    def test_abnormal_r4_values_are_not_range_checked(self):
        data = base_config()
        data["r4"] = {"start_cycle": 0, "duration_cycles": 1, "mode": "step", "hr": 400, "spo2": -3}
        config = load_config(data)
        self.assertEqual((config.r4.hr, config.r4.spo2), (400, -3))

    def test_json_round_trip(self):
        self.assertEqual(load_config(json.loads(json.dumps(base_config()))), load_config(base_config()))

    def test_input_mapping_is_not_modified(self):
        data = base_config()
        before = copy.deepcopy(data)
        load_config(data)
        self.assertEqual(data, before)

    def test_metadata_markers_are_accepted_and_reported(self):
        data = base_config()
        data["connection_a"]["approval_status"] = "UNAPPROVED_PLACEHOLDER"
        data["connection_a"]["decision_status"] = "PENDING_TEAM_CONFIRMATION"
        data["connection_a"]["decision_ids"] = ["D1", "D2"]
        data["nominal"]["approval_status"] = "UNAPPROVED_PLACEHOLDER"
        config = load_config(data)
        self.assertEqual(config.flagged_sections, ("connection_a", "nominal"))
        self.assertEqual(config.connection_a.port, 0)  # markers do not change values

    def test_bad_metadata_is_rejected(self):
        for key, value in (("approval_status", 1), ("decision_status", None), ("decision_ids", "D1"), ("decision_ids", [""])):
            data = base_config()
            data["loop"][key] = value
            with self.subTest(key=key, value=value), self.assertRaises(ConfigError):
                load_config(data)


class MissingKeyTests(unittest.TestCase):
    def assert_rejected(self, data, message):
        with self.assertRaises(ConfigError) as caught:
            load_config(data)
        self.assertIn(message, str(caught.exception))

    def test_missing_top_level_sections(self):
        for key in ("proposal_source", "loop", "velocity", "arm", "vitals", "connection_a"):
            data = base_config()
            del data[key]
            with self.subTest(key=key):
                self.assert_rejected(data, key)

    def test_missing_ports_and_roles_are_rejected_on_both_connections(self):
        for section in ("connection_a", "connection_p"):
            for key in ("port", "role", "host", "on_disconnect", "send_timeout_s", "retry_interval_cycles"):
                data = base_config()
                del data[section][key]
                with self.subTest(section=section, key=key):
                    self.assert_rejected(data, key)

    def test_missing_keys_in_every_other_section(self):
        cases = {
            "loop": "cycle_interval_ms",
            "velocity": "command_stale_timeout_cycles",
            "arm": "initial_position",
            "nominal": "speed",
        }
        for section, key in cases.items():
            data = base_config()
            del data[section][key]
            with self.subTest(section=section):
                self.assert_rejected(data, key)

    def test_missing_fault_keys_name_the_key(self):
        for section, factory in (("r2", r2_section), ("r3", r3_section), ("r4", r4_section)):
            for key in factory():
                if section == "r4" and key in ("hr", "ramp_cycles"):
                    continue  # covered by the R4 rules below
                data = base_config()
                data[section] = factory()
                del data[section][key]
                with self.subTest(section=section, key=key):
                    self.assert_rejected(data, key)

    def test_r4_needs_an_abnormal_value_and_ramp_needs_ramp_cycles(self):
        data = base_config()
        data["r4"] = {"start_cycle": 0, "duration_cycles": 1, "mode": "step"}
        self.assert_rejected(data, "r4")
        data["r4"] = {"start_cycle": 0, "duration_cycles": 1, "mode": "ramp", "hr": 120}
        self.assert_rejected(data, "ramp_cycles")

    def test_missing_keep_out_bound(self):
        data = base_config()
        data["r3"] = r3_section()
        del data["r3"]["keep_out"]["y_max"]
        self.assert_rejected(data, "y_max")

    def test_vitals_needs_seed_and_band_or_a_script(self):
        for vitals in ({}, {"seed": 1}, {"band": base_config()["vitals"]["band"]}):
            data = base_config()
            data["vitals"] = vitals
            with self.subTest(vitals=vitals):
                self.assert_rejected(data, "vitals")

    def test_arrival_tolerance_required_with_targets_or_r3(self):
        data = base_config()
        del data["arm"]["arrival_tolerance"]
        self.assert_rejected(data, "arrival_tolerance")
        data = external_config()
        data["arm"] = {"initial_position": [0.0, 0.0]}
        load_config(data)  # no targets and no r3: not needed

    def test_nominal_requires_targets(self):
        data = base_config()
        del data["arm"]["targets"]
        self.assert_rejected(data, "targets")


class UnknownKeyTests(unittest.TestCase):
    def test_unknown_keys_are_rejected_at_every_level(self):
        paths = [
            (),
            ("loop",),
            ("velocity",),
            ("arm",),
            ("vitals",),
            ("vitals", "band"),
            ("connection_a",),
            ("connection_p",),
            ("nominal",),
        ]
        for path in paths:
            data = base_config()
            target = data
            for key in path:
                target = target[key]
            target["unexpected"] = 1
            with self.subTest(path=path), self.assertRaisesRegex(ConfigError, "unknown keys: unexpected"):
                load_config(data)

    def test_unknown_keys_in_fault_sections(self):
        for section, factory in (("r2", r2_section), ("r3", r3_section), ("r4", r4_section)):
            data = base_config()
            data[section] = factory()
            data[section]["fault_marker"] = True
            with self.subTest(section=section), self.assertRaisesRegex(ConfigError, "unknown"):
                load_config(data)
        data = base_config()
        data["r3"] = r3_section()
        data["r3"]["keep_out"]["z_min"] = 0.0
        with self.assertRaisesRegex(ConfigError, "unknown"):
            load_config(data)

    def test_policy_and_priority_cannot_be_set_in_config(self):
        for key in ("freshness_policy", "stale_command_policy", "connection_loss_policy", "arbiter", "priority"):
            data = base_config()
            data["velocity"][key] = "zero"
            with self.subTest(key=key), self.assertRaises(ConfigError):
                load_config(data)
        data = base_config()
        data["generator_priority"] = ["r2", "nominal"]
        with self.assertRaises(ConfigError):
            load_config(data)


class ValueValidationTests(unittest.TestCase):
    def assert_bad(self, section, key, value, *path):
        data = base_config()
        target = data[section]
        for step in path:
            target = target[step]
        target[key] = value
        with self.subTest(section=section, key=key, value=value), self.assertRaises(ConfigError):
            load_config(data)

    def test_connection_values(self):
        for section in ("connection_a", "connection_p"):
            for key, value in (
                ("role", "server"),
                ("role", None),
                ("host", ""),
                ("host", 127),
                ("port", -1),
                ("port", 65536),
                ("port", "80"),
                ("port", 1.0),
                ("port", True),
                ("send_timeout_s", 0),
                ("send_timeout_s", float("inf")),
                ("send_timeout_s", "1"),
                ("retry_interval_cycles", 0),
                ("retry_interval_cycles", 1.5),
            ):
                self.assert_bad(section, key, value)
        self.assert_bad("connection_a", "max_line_bytes", 0)

    def test_connect_role_requires_a_real_port(self):
        self.assert_bad("connection_a", "role", "connect")  # port is 0
        data = base_config()
        data["connection_a"].update(role="connect", port=50000)
        self.assertIs(load_config(data).connection_a.role, Role.CONNECT)

    def test_connection_policies(self):
        self.assert_bad("connection_a", "on_disconnect", "none")
        self.assert_bad("connection_p", "on_disconnect", "exit")  # P must never end the run
        self.assert_bad("connection_a", "on_disconnect", "Reconnect")

    def test_timing_and_velocity_values(self):
        for value in (0, -1, 1.5, True, "100", None):
            self.assert_bad("loop", "cycle_interval_ms", value)
        for value in (-1, 1.5, True, "5"):
            self.assert_bad("velocity", "command_stale_timeout_cycles", value)

    def test_arm_values(self):
        for value in ([0.0], [0.0, "1"], "0,0", [float("nan"), 0.0], [True, 0.0]):
            self.assert_bad("arm", "initial_position", value)
        self.assert_bad("arm", "arrival_tolerance", -0.1)
        self.assert_bad("arm", "targets", {})
        self.assert_bad("arm", "targets", {"a": [0.0]})

    def test_vitals_values(self):
        self.assert_bad("vitals", "hr_min", 90, "band")  # min above max
        self.assert_bad("vitals", "hr_min", 60.5, "band")
        self.assert_bad("vitals", "seed", "7")
        data = base_config()
        data["vitals"] = {"script": [[70, 98], [70]]}
        with self.assertRaises(ConfigError):
            load_config(data)
        data["vitals"] = {"script": [], "seed": 1}
        with self.assertRaises(ConfigError):
            load_config(data)
        data["vitals"] = {"script": [[70, 98]], "seed": 1}
        with self.assertRaisesRegex(ConfigError, "either"):
            load_config(data)

    def test_nominal_values(self):
        self.assert_bad("nominal", "targets", ["missing"])
        self.assert_bad("nominal", "targets", [])
        self.assert_bad("nominal", "targets", "a")
        self.assert_bad("nominal", "targets", {"a": [0.2, 0.0]})  # names only; positions live in arm.targets
        for bad in (1, "true", None, 0):
            self.assert_bad("nominal", "enabled", bad)
        self.assert_bad("nominal", "speed", 0)
        self.assert_bad("nominal", "dwell_cycles", -1)

    def test_fault_values(self):
        for key, value in (("vx", float("nan")), ("duration_cycles", 0), ("start_cycle", -1)):
            data = base_config()
            data["r2"] = r2_section()
            data["r2"][key] = value
            with self.subTest(r2=key), self.assertRaises(ConfigError):
                load_config(data)
        for key, value in (("waypoints", []), ("speed", -1.0), ("max_duration_cycles", 0), ("start_position", [1])):
            data = base_config()
            data["r3"] = r3_section()
            data["r3"][key] = value
            with self.subTest(r3=key), self.assertRaises(ConfigError):
                load_config(data)
        data = base_config()
        data["r3"] = r3_section()
        data["r3"]["keep_out"]["x_min"] = 5.0  # above x_max
        with self.assertRaises(ConfigError):
            load_config(data)
        for key, value in (("mode", "spike"), ("hr", 1.5), ("ramp_cycles", 0)):
            data = base_config()
            data["r4"] = r4_section()
            data["r4"][key] = value
            with self.subTest(r4=key), self.assertRaises(ConfigError):
                load_config(data)

    def test_non_mapping_inputs(self):
        for bad in (None, [], "config", 1):
            with self.subTest(bad=bad), self.assertRaises(ConfigError):
                load_config(bad)
        data = base_config()
        data["loop"] = [100]
        with self.assertRaises(ConfigError):
            load_config(data)
        data = base_config()
        data[1] = "x"
        with self.assertRaises(ConfigError):
            load_config(data)


class ProposalSourceTests(unittest.TestCase):
    def test_proposal_source_is_required_and_has_no_default(self):
        data = base_config()
        del data["proposal_source"]
        with self.assertRaises(ConfigError):
            load_config(data)
        for bad in ("", "direct", "STAND_IN", None):
            data = base_config()
            data["proposal_source"] = bad
            with self.subTest(bad=bad), self.assertRaises(ConfigError):
                load_config(data)

    def test_stand_in_requires_connection_p(self):
        data = base_config()
        del data["connection_p"]
        with self.assertRaisesRegex(ConfigError, "connection_p"):
            load_config(data)

    def test_stand_in_requires_a_generator(self):
        data = base_config()
        del data["nominal"]
        with self.assertRaisesRegex(ConfigError, "nominal, r2 or r3"):
            load_config(data)

    def test_external_mode_rejects_r2_and_r3_naming_the_key(self):
        for section, value in (("r2", r2_section()), ("r3", r3_section())):
            data = external_config()
            data[section] = value
            with self.subTest(section=section), self.assertRaisesRegex(ConfigError, f"external does not allow: {section}"):
                load_config(data)
        data = external_config()
        data.update(r2=r2_section(), r3=r3_section(), connection_p=base_config()["connection_p"])
        with self.assertRaisesRegex(ConfigError, "r2, r3"):
            load_config(data)  # the ignored connection_p does not hide the R2/R3 error

    def test_external_mode_ignores_connection_p_with_a_warning(self):
        data = external_config()
        data["connection_p"] = base_config()["connection_p"]
        with self.assertLogs("simulator.config", level="WARNING") as captured:
            config = load_config(data)
        self.assertIsNone(config.connection_p)
        self.assertEqual(len(captured.output), 1)
        self.assertIn("connection_p section is ignored", captured.output[0])
        self.assertIn("3A.12.b", captured.output[0])

    def test_ignored_connection_p_is_still_validated(self):
        data = external_config()
        data["connection_p"] = dict(base_config()["connection_p"], unexpected=1)
        with self.assertRaisesRegex(ConfigError, "connection_p has unknown keys: unexpected"):
            load_config(data)
        data["connection_p"] = dict(base_config()["connection_p"], on_disconnect="exit")
        with self.assertRaises(ConfigError):
            load_config(data)

    def test_external_mode_forces_an_enabled_nominal_off_with_a_warning(self):
        data = external_config()
        data["nominal"] = base_config()["nominal"]
        with self.assertLogs("simulator.config", level="WARNING") as captured:
            config = load_config(data)
        self.assertIsNone(config.nominal)
        self.assertEqual(config.generator_names, ())
        self.assertEqual(len(captured.output), 1)
        self.assertIn("nominal generator is forced off", captured.output[0])
        self.assertIn("6.9.b", captured.output[0])

    def test_external_mode_with_both_sections_logs_both_warnings(self):
        data = external_config()
        data.update(connection_p=base_config()["connection_p"], nominal=base_config()["nominal"])
        with self.assertLogs("simulator.config", level="WARNING") as captured:
            config = load_config(data)
        self.assertEqual((config.connection_p, config.nominal), (None, None))
        self.assertEqual(len(captured.output), 2)

    def test_external_mode_with_a_disabled_nominal_needs_no_forcing(self):
        data = external_config()
        data["nominal"] = dict(base_config()["nominal"], enabled=False)
        with self.assertNoLogs("simulator.config", level="WARNING"):
            config = load_config(data)
        self.assertIsNone(config.nominal)

    def test_external_mode_still_validates_the_nominal_section(self):
        data = external_config()
        data["nominal"] = dict(base_config()["nominal"], targets=["missing"])
        with self.assertRaises(ConfigError):
            load_config(data)
        data["nominal"] = dict(base_config()["nominal"], sequence=["a"])
        with self.assertRaisesRegex(ConfigError, "unknown keys: sequence"):
            load_config(data)

    def test_external_mode_without_optional_sections_logs_nothing(self):
        with self.assertNoLogs("simulator.config", level="WARNING"):
            load_config(external_config())

    def test_external_mode_still_allows_r4(self):
        data = external_config()
        data["r4"] = r4_section()
        self.assertIsNotNone(load_config(data).r4)

    def test_no_external_mode_warning_when_a_later_section_is_invalid(self):
        def external_with_ignored_sections():
            data = external_config()
            data.update(connection_p=base_config()["connection_p"], nominal=base_config()["nominal"])
            return data

        broken = {
            "r4 mode": lambda d: d.update(r4=dict(r4_section(), mode="spike")),
            "r4 unknown key": lambda d: d.update(r4=dict(r4_section(), extra=1)),
            "nominal target": lambda d: d["nominal"].update(targets=["missing"]),
            "nominal enabled": lambda d: d["nominal"].update(enabled="yes"),
            "connection_p port": lambda d: d["connection_p"].update(port=-1),
            "r2 present": lambda d: d.update(r2=r2_section()),
        }
        for name, breaker in broken.items():
            data = external_with_ignored_sections()
            breaker(data)
            with self.subTest(name), self.assertNoLogs("simulator.config", level="WARNING"):
                with self.assertRaises(ConfigError):
                    load_config(data)

    def test_each_external_mode_warning_is_logged_once_per_load(self):
        data = external_config()
        data.update(connection_p=base_config()["connection_p"], nominal=base_config()["nominal"])
        for _ in range(2):
            with self.assertLogs("simulator.config", level="WARNING") as captured:
                load_config(data)
            self.assertEqual(sum("connection_p section is ignored" in m for m in captured.output), 1)
            self.assertEqual(sum("nominal generator is forced off" in m for m in captured.output), 1)


class NominalSchemaTests(unittest.TestCase):
    """Requirement 6A.2: enabled, targets, speed, dwell_cycles, start_cycle."""

    def test_exact_spec_keys_are_accepted_and_map_to_the_generator_config(self):
        data = base_config()
        data["arm"]["targets"] = {"a": [0.2, 0.0], "b": [0.2, 0.3]}
        data["nominal"] = {"enabled": True, "targets": ["b", "a"], "speed": 0.5, "dwell_cycles": 3, "start_cycle": 4}
        nominal = load_config(data).nominal
        self.assertEqual(nominal.sequence, ("b", "a"))  # order preserved
        self.assertEqual(nominal.targets, {"a": (0.2, 0.0), "b": (0.2, 0.3)})
        self.assertEqual((nominal.speed, nominal.dwell_cycles, nominal.start_cycle), (0.5, 3, 4))
        self.assertEqual(nominal.start_position, (0.0, 0.0))

    def test_each_spec_key_is_required(self):
        for key in ("enabled", "targets", "speed", "dwell_cycles", "start_cycle"):
            data = base_config()
            del data["nominal"][key]
            with self.subTest(key=key), self.assertRaisesRegex(ConfigError, key):
                load_config(data)

    def test_the_old_sequence_key_is_rejected(self):
        data = base_config()
        data["nominal"] = {"sequence": ["a"], "speed": 1.0, "dwell_cycles": 0, "start_cycle": 0, "enabled": True}
        with self.assertRaisesRegex(ConfigError, "unknown keys: sequence"):
            load_config(data)

    def test_spec_markers_are_allowed_on_the_section(self):
        data = base_config()
        data["nominal"].update(approval_status="UNAPPROVED_PLACEHOLDER", decision_status="PENDING_TEAM_CONFIRMATION")
        self.assertIn("nominal", load_config(data).flagged_sections)

    def test_disabled_nominal_builds_no_generator(self):
        data = base_config()
        data["nominal"]["enabled"] = False
        data["r2"] = r2_section()
        config = load_config(data)
        self.assertIsNone(config.nominal)
        self.assertEqual(config.generator_names, ("r2",))

    def test_disabled_nominal_is_still_validated(self):
        data = base_config()
        data["nominal"] = dict(data["nominal"], enabled=False, targets=["missing"])
        data["r2"] = r2_section()
        with self.assertRaisesRegex(ConfigError, "missing"):
            load_config(data)

    def test_stand_in_with_only_a_disabled_nominal_has_no_generator(self):
        data = base_config()
        data["nominal"]["enabled"] = False
        with self.assertRaisesRegex(ConfigError, "nominal, r2 or r3"):
            load_config(data)

    def test_enabled_nominal_drives_the_generator_as_before(self):
        from simulator.proposals import NominalGenerator

        generator = NominalGenerator(load_config(base_config()).nominal)
        velocities = [generator.next_proposal_velocity(c) for c in range(4)]
        self.assertEqual([(v.vx, v.vy) for v in velocities[:2]], [(1.0, 0.0), (1.0, 0.0)])
        self.assertEqual(velocities[2:], [None, None])  # 0.2 at 0.1 per step, no dwell

    def test_stand_in_mode_logs_no_external_mode_warnings(self):
        data = base_config()
        data["r2"] = r2_section()
        with self.assertNoLogs("simulator.config", level="WARNING"):
            config = load_config(data)
        self.assertIsNotNone(config.connection_p)
        self.assertEqual(config.generator_names, ("nominal", "r2"))


class NoInventedDefaultsTests(unittest.TestCase):
    def test_the_spec_default_for_p_policy_is_not_applied_by_the_loader(self):
        data = base_config()
        del data["connection_p"]["on_disconnect"]
        with self.assertRaisesRegex(ConfigError, "on_disconnect"):
            load_config(data)

    def test_no_key_is_optional_that_names_a_deployment_value(self):
        # Removing any single required key from a full config must fail.
        full = base_config()
        full.update(r2=r2_section(), r3=r3_section(), r4=r4_section())
        optional = {("arm", "targets"), ("arm", "arrival_tolerance"), ("r4", "hr"), ("r4", "spo2"), ("r4", "ramp_cycles")}
        for section, body in full.items():
            if not isinstance(body, dict):
                continue
            for key in body:
                if (section, key) in optional or section == "vitals":
                    continue
                data = copy.deepcopy(full)
                del data[section][key]
                with self.subTest(section=section, key=key), self.assertRaises(ConfigError):
                    load_config(data)


if __name__ == "__main__":
    unittest.main()
