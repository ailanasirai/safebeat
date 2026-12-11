"""Vitals generator and R4 fault tests.

Every number here is test-only. None is a clinical value or a team-approved
band or threshold. No wall-clock sleeps.
"""

import ast
import pathlib
import unittest

from simulator import protocol as p
from simulator import vitals as v
from simulator.arm import ArmModel
from simulator.velocity import FreshnessPolicy, Velocity, VelocitySelector
from simulator.vitals import (
    NormalBand,
    R4Config,
    R4Fault,
    R4Mode,
    ScriptedVitals,
    ScriptExhaustedError,
    SeededVitals,
    VitalsGenerator,
    VitalsSample,
)

BAND = NormalBand(hr_min=60, hr_max=80, spo2_min=95, spo2_max=99)  # test-only


def collect(generator, cycles):
    return [generator.next_sample() for _ in range(cycles)]


def pairs(samples):
    return [(s.hr, s.spo2) for s in samples]


def scripted(hr_values, spo2_values=None):
    spo2_values = spo2_values or [98] * len(hr_values)
    return ScriptedVitals(list(zip(hr_values, spo2_values)))


class NormalGenerationTests(unittest.TestCase):
    def test_every_reading_is_inside_the_supplied_band(self):
        samples = collect(VitalsGenerator(SeededVitals(BAND, 1)), 1000)
        for s in samples:
            self.assertTrue(BAND.hr_min <= s.hr <= BAND.hr_max, s)
            self.assertTrue(BAND.spo2_min <= s.spo2 <= BAND.spo2_max, s)

    def test_both_band_edges_are_reachable(self):
        samples = collect(VitalsGenerator(SeededVitals(BAND, 7)), 2000)
        self.assertEqual(min(s.hr for s in samples), BAND.hr_min)
        self.assertEqual(max(s.hr for s in samples), BAND.hr_max)
        self.assertEqual(min(s.spo2 for s in samples), BAND.spo2_min)
        self.assertEqual(max(s.spo2 for s in samples), BAND.spo2_max)

    def test_single_value_band(self):
        samples = collect(VitalsGenerator(SeededVitals(NormalBand(70, 70, 97, 97), 3)), 20)
        self.assertEqual(set(pairs(samples)), {(70, 97)})

    def test_output_types_are_plain_integers(self):
        generators = [
            VitalsGenerator(SeededVitals(BAND, 1)),
            VitalsGenerator(scripted([70, 71, 72])),
            VitalsGenerator(
                SeededVitals(BAND, 1), R4Fault(R4Config(0, 3, R4Mode.RAMP, hr=130, spo2=88, ramp_cycles=3))
            ),
            VitalsGenerator(SeededVitals(BAND, 1), R4Fault(R4Config(0, 3, R4Mode.STEP, hr=130))),
        ]
        for generator in generators:
            for s in collect(generator, 3):
                self.assertIs(type(s.hr), int)
                self.assertIs(type(s.spo2), int)

    def test_generator_cycle_counter(self):
        generator = VitalsGenerator(SeededVitals(BAND, 1))
        self.assertEqual(generator.cycle, 0)
        collect(generator, 4)
        self.assertEqual(generator.cycle, 4)


class SeededDeterminismTests(unittest.TestCase):
    def test_same_seed_gives_identical_sequences(self):
        a = pairs(collect(VitalsGenerator(SeededVitals(BAND, 99)), 300))
        b = pairs(collect(VitalsGenerator(SeededVitals(BAND, 99)), 300))
        self.assertEqual(a, b)

    def test_different_seeds_differ_within_100_cycles(self):
        a = pairs(collect(VitalsGenerator(SeededVitals(BAND, 1)), 100))
        b = pairs(collect(VitalsGenerator(SeededVitals(BAND, 2)), 100))
        self.assertNotEqual(a, b)

    def test_interleaved_instances_do_not_share_state(self):
        one, two = SeededVitals(BAND, 5), SeededVitals(BAND, 5)
        interleaved = []
        for _ in range(50):
            interleaved.append(one.next_sample())
            two.next_sample()
        self.assertEqual(interleaved, [s for s in collect(VitalsGenerator(SeededVitals(BAND, 5)), 50)])

    def test_pinned_sequence_for_a_known_seed(self):
        # Guards against accidental changes to the draw algorithm.
        source = SeededVitals(BAND, 12345)
        got = [(s.hr, s.spo2) for s in (source.next_sample() for _ in range(6))]
        self.assertEqual(got, [(68, 95), (77, 96), (67, 95), (71, 95), (62, 97), (71, 95)])


class ScriptedTests(unittest.TestCase):
    def test_replays_entries_in_order(self):
        generator = VitalsGenerator(ScriptedVitals([(70, 98), (71, 97), VitalsSample(72, 96)]))
        self.assertEqual(pairs(collect(generator, 3)), [(70, 98), (71, 97), (72, 96)])

    def test_exhausted_script_is_an_error_not_a_guess(self):
        source = ScriptedVitals([(70, 98)])
        source.next_sample()
        self.assertEqual(source.remaining, 0)
        with self.assertRaises(ScriptExhaustedError):
            source.next_sample()

    def test_script_is_copied(self):
        entries = [(70, 98), (71, 97)]
        source = ScriptedVitals(entries)
        entries.clear()
        self.assertEqual(source.remaining, 2)

    def test_script_values_are_not_range_checked(self):
        source = ScriptedVitals([(250, 40), (0, 0), (-5, 101)])
        self.assertEqual([(s.hr, s.spo2) for s in (source.next_sample() for _ in range(3))], [(250, 40), (0, 0), (-5, 101)])

    def test_script_is_repeatable(self):
        def run():
            return pairs(collect(VitalsGenerator(ScriptedVitals([(70, 98), (71, 97)])), 2))

        self.assertEqual(run(), run())


class R4StepTests(unittest.TestCase):
    def run_step(self, **overrides):
        config = R4Config(start_cycle=3, duration_cycles=4, mode=R4Mode.STEP, **overrides)
        generator = VitalsGenerator(scripted([70] * 10, [98] * 10), R4Fault(config))
        return pairs(collect(generator, 10))

    def test_step_overrides_both_values_only_inside_the_window(self):
        got = self.run_step(hr=140, spo2=85)
        expected = [(70, 98)] * 3 + [(140, 85)] * 4 + [(70, 98)] * 3
        self.assertEqual(got, expected)

    def test_step_can_override_hr_alone(self):
        got = self.run_step(hr=40)
        self.assertEqual(got, [(70, 98)] * 3 + [(40, 98)] * 4 + [(70, 98)] * 3)

    def test_step_can_override_spo2_alone(self):
        got = self.run_step(spo2=80)
        self.assertEqual(got, [(70, 98)] * 3 + [(70, 80)] * 4 + [(70, 98)] * 3)

    def test_window_boundaries(self):
        fault = R4Fault(R4Config(3, 4, R4Mode.STEP, hr=140))
        self.assertEqual([c for c in range(10) if fault.is_active(c)], [3, 4, 5, 6])

    def test_single_cycle_window(self):
        fault = R4Fault(R4Config(2, 1, R4Mode.STEP, hr=140))
        generator = VitalsGenerator(scripted([70] * 5), fault)
        self.assertEqual([s.hr for s in collect(generator, 5)], [70, 70, 140, 70, 70])

    def test_window_may_start_at_cycle_zero(self):
        generator = VitalsGenerator(scripted([70] * 3), R4Fault(R4Config(0, 2, R4Mode.STEP, hr=140)))
        self.assertEqual([s.hr for s in collect(generator, 3)], [140, 140, 70])

    def test_step_string_mode_is_accepted(self):
        self.assertIs(R4Config(0, 1, "step", hr=1).mode, R4Mode.STEP)


class R4RampTests(unittest.TestCase):
    def test_upward_ramp_reaches_the_abnormal_value_exactly_and_holds(self):
        config = R4Config(2, 6, R4Mode.RAMP, hr=130, ramp_cycles=3)
        generator = VitalsGenerator(scripted([70] * 10), R4Fault(config))
        self.assertEqual([s.hr for s in collect(generator, 10)], [70, 70, 90, 110, 130, 130, 130, 130, 70, 70])

    def test_downward_ramp_rounds_half_away_from_zero_and_ends_exact(self):
        config = R4Config(1, 6, R4Mode.RAMP, spo2=88, ramp_cycles=4)
        generator = VitalsGenerator(scripted([70] * 7, [98] * 7), R4Fault(config))
        self.assertEqual([s.spo2 for s in collect(generator, 7)], [98, 95, 93, 90, 88, 88, 88])

    def test_ramp_of_one_cycle_equals_a_step(self):
        ramp = R4Fault(R4Config(1, 3, R4Mode.RAMP, hr=130, ramp_cycles=1))
        step = R4Fault(R4Config(1, 3, R4Mode.STEP, hr=130))
        a = collect(VitalsGenerator(scripted([70] * 5), ramp), 5)
        b = collect(VitalsGenerator(scripted([70] * 5), step), 5)
        self.assertEqual(a, b)

    def test_ramp_starts_from_the_normal_value_of_the_first_active_cycle(self):
        config = R4Config(1, 4, R4Mode.RAMP, hr=100, ramp_cycles=2)
        generator = VitalsGenerator(scripted([60, 80, 90, 91, 92, 93]), R4Fault(config))
        # first active cycle normal hr is 80, so the ramp is 80 -> 90 -> 100
        self.assertEqual([s.hr for s in collect(generator, 6)], [60, 90, 100, 100, 100, 93])

    def test_hr_and_spo2_ramp_independently(self):
        config = R4Config(0, 3, R4Mode.RAMP, hr=100, spo2=90, ramp_cycles=2)
        generator = VitalsGenerator(scripted([60] * 4, [96] * 4), R4Fault(config))
        self.assertEqual(pairs(collect(generator, 4)), [(80, 93), (100, 90), (100, 90), (60, 96)])

    def test_window_ending_mid_ramp_returns_to_normal_immediately(self):
        config = R4Config(1, 2, R4Mode.RAMP, hr=130, ramp_cycles=4)
        generator = VitalsGenerator(scripted([70] * 5), R4Fault(config))
        self.assertEqual([s.hr for s in collect(generator, 5)], [70, 85, 100, 70, 70])

    def test_ramp_is_monotonic_and_never_overshoots(self):
        for start, target, steps in ((70, 130, 7), (98, 60, 5), (70, 71, 9), (70, 70, 3)):
            with self.subTest(start=start, target=target, steps=steps):
                config = R4Config(0, steps + 2, R4Mode.RAMP, hr=target, ramp_cycles=steps)
                generator = VitalsGenerator(scripted([start] * (steps + 2)), R4Fault(config))
                values = [s.hr for s in collect(generator, steps + 2)]
                low, high = sorted((start, target))
                self.assertTrue(all(low <= x <= high for x in values), values)
                self.assertEqual(values[steps - 1], target)
                direction = 1 if target >= start else -1
                self.assertEqual(values, sorted(values, reverse=direction < 0))


class R4ActivationTests(unittest.TestCase):
    def test_same_config_gives_the_same_sequence_every_run(self):
        def run():
            fault = R4Fault(R4Config(5, 10, R4Mode.RAMP, hr=140, spo2=85, ramp_cycles=4))
            return pairs(collect(VitalsGenerator(SeededVitals(BAND, 42), fault), 40))

        self.assertEqual(run(), run())

    def test_normal_sequence_after_the_fault_matches_a_run_without_it(self):
        clean = pairs(collect(VitalsGenerator(SeededVitals(BAND, 42)), 30))
        faulted = pairs(
            collect(VitalsGenerator(SeededVitals(BAND, 42), R4Fault(R4Config(5, 10, R4Mode.STEP, hr=140, spo2=85))), 30)
        )
        self.assertEqual(faulted[:5], clean[:5])
        self.assertEqual(faulted[15:], clean[15:])
        self.assertTrue(all(sample == (140, 85) for sample in faulted[5:15]))

    def test_inactive_fault_returns_the_normal_sample_object(self):
        fault = R4Fault(R4Config(10, 2, R4Mode.STEP, hr=140))
        normal = VitalsSample(70, 98)
        self.assertIs(fault.apply(0, normal), normal)
        self.assertIs(fault.apply(12, normal), normal)

    def test_ramp_state_resets_after_the_window(self):
        fault = R4Fault(R4Config(0, 2, R4Mode.RAMP, hr=100, ramp_cycles=2))
        self.assertEqual(fault.apply(0, VitalsSample(60, 98)).hr, 80)
        self.assertEqual(fault.apply(1, VitalsSample(60, 98)).hr, 100)
        fault.apply(2, VitalsSample(60, 98))  # window over: state cleared
        self.assertEqual(fault.apply(0, VitalsSample(40, 98)).hr, 70)  # new start value 40

    def test_no_fault_leaves_generation_unmodified(self):
        a = pairs(collect(VitalsGenerator(SeededVitals(BAND, 9)), 50))
        b = pairs(collect(VitalsGenerator(SeededVitals(BAND, 9), None), 50))
        self.assertEqual(a, b)


class R4IsTelemetryOnlyTests(unittest.TestCase):
    def test_vitals_module_does_not_import_arm_velocity_or_proposal_code(self):
        source = pathlib.Path(v.__file__).read_text(encoding="utf-8")
        imported = set()
        for node in ast.walk(ast.parse(source)):
            if isinstance(node, ast.ImportFrom):
                imported.add((node.module, tuple(sorted(a.name for a in node.names))))
            elif isinstance(node, ast.Import):
                imported.update((a.name, ()) for a in node.names)
        modules = {module for module, _ in imported}
        self.assertNotIn("arm", modules)
        self.assertNotIn("velocity", modules)
        self.assertNotIn("simulator.arm", modules)
        self.assertNotIn("simulator.velocity", modules)
        protocol_names = {name for module, names in imported if module == "protocol" for name in names}
        self.assertEqual(protocol_names, {"Telemetry"})

    def test_generator_output_is_only_a_vitals_sample(self):
        fault = R4Fault(R4Config(0, 3, R4Mode.STEP, hr=250, spo2=40))
        for sample in collect(VitalsGenerator(SeededVitals(BAND, 1), fault), 3):
            self.assertIs(type(sample), VitalsSample)
            self.assertNotIsInstance(sample, (p.Proposal, p.ApprovedCommand))

    def test_r4_does_not_change_arm_position_or_velocity(self):
        class ZeroPolicy(FreshnessPolicy):
            def velocity(self, state, last_command):
                return Velocity(0.0, 0.0)

        def run(with_r4):
            fault = R4Fault(R4Config(2, 6, R4Mode.RAMP, hr=250, spo2=40, ramp_cycles=3)) if with_r4 else None
            generator = VitalsGenerator(SeededVitals(BAND, 3), fault)
            arm, selector = ArmModel(0.0, 0.0), VelocitySelector(5, ZeroPolicy())
            trace = []
            for cycle in range(12):
                if cycle % 3 == 0:
                    selector.submit(p.ApprovedCommand(0.5, -0.25))
                arm.step(selector.select(True), 0.1)
                generator.next_sample()
                trace.append((arm.position, arm.velocity))
            return trace

        self.assertEqual(run(True), run(False))


class NoClampingTests(unittest.TestCase):
    def test_extreme_abnormal_values_pass_through_unchanged(self):
        for hr, spo2 in ((250, 40), (0, 0), (-5, 101), (10**6, -(10**6))):
            with self.subTest(hr=hr, spo2=spo2):
                fault = R4Fault(R4Config(0, 2, R4Mode.STEP, hr=hr, spo2=spo2))
                sample = VitalsGenerator(SeededVitals(BAND, 1), fault).next_sample()
                self.assertEqual((sample.hr, sample.spo2), (hr, spo2))

    def test_abnormal_values_reach_telemetry_and_the_wire_unchanged(self):
        fault = R4Fault(R4Config(0, 1, R4Mode.STEP, hr=250, spo2=40))
        sample = VitalsGenerator(SeededVitals(BAND, 1), fault).next_sample()
        telemetry = v.to_telemetry(sample, t_ms=30, arm_x=0.5, arm_y=-0.5)
        self.assertEqual((telemetry.hr, telemetry.spo2), (250, 40))
        line = p.encode_telemetry(telemetry.t_ms, telemetry.arm_x, telemetry.arm_y, telemetry.hr, telemetry.spo2)
        self.assertEqual(p.decode_telemetry(line.rstrip(b"\n")), telemetry)

    def test_normal_band_is_not_applied_to_abnormal_values(self):
        fault = R4Fault(R4Config(0, 1, R4Mode.STEP, hr=BAND.hr_max + 100))
        self.assertEqual(VitalsGenerator(SeededVitals(BAND, 1), fault).next_sample().hr, BAND.hr_max + 100)

    def test_ramp_target_beyond_any_band_is_reached_exactly(self):
        config = R4Config(0, 3, R4Mode.RAMP, hr=300, ramp_cycles=3)
        generator = VitalsGenerator(scripted([70, 70, 70]), R4Fault(config))
        self.assertEqual([s.hr for s in collect(generator, 3)], [147, 223, 300])  # 70 + 230/3 = 146.67, 70 + 460/3 = 223.33


class InvalidConfigurationTests(unittest.TestCase):
    def test_band_validation(self):
        bad_bands = [
            (80, 60, 95, 99),
            (60, 80, 99, 95),
            (60.5, 80, 95, 99),
            (60, True, 95, 99),
            ("60", 80, 95, 99),
            (None, 80, 95, 99),
        ]
        for args in bad_bands:
            with self.subTest(args=args), self.assertRaises(ValueError):
                NormalBand(*args)

    def test_seed_validation(self):
        for bad in (True, 1.5, "1", None):
            with self.subTest(seed=bad), self.assertRaises(ValueError):
                SeededVitals(BAND, bad)
        with self.assertRaises(ValueError):
            SeededVitals((60, 80, 95, 99), 1)

    def test_script_validation(self):
        for bad in ([], [(70,)], [(70, 98, 1)], [("70", 98)], [(70.0, 98)], [(True, 98)], [None], [(70, None)]):
            with self.subTest(script=bad), self.assertRaises(ValueError):
                ScriptedVitals(bad)

    def test_vitals_sample_validation(self):
        for args in ((70.0, 98), (70, "98"), (True, 98), (None, 98)):
            with self.subTest(args=args), self.assertRaises(ValueError):
                VitalsSample(*args)

    def test_r4_config_validation(self):
        bad = [
            dict(start_cycle=-1, duration_cycles=1, mode="step", hr=1),
            dict(start_cycle=0, duration_cycles=0, mode="step", hr=1),
            dict(start_cycle=0.5, duration_cycles=1, mode="step", hr=1),
            dict(start_cycle=True, duration_cycles=1, mode="step", hr=1),
            dict(start_cycle=0, duration_cycles=1, mode="spike", hr=1),
            dict(start_cycle=0, duration_cycles=1, mode="step"),  # nothing to override
            dict(start_cycle=0, duration_cycles=1, mode="step", hr=1.5),
            dict(start_cycle=0, duration_cycles=1, mode="step", spo2="88"),
            dict(start_cycle=0, duration_cycles=1, mode="step", hr=True),
            dict(start_cycle=0, duration_cycles=3, mode="ramp", hr=1),  # ramp_cycles missing
            dict(start_cycle=0, duration_cycles=3, mode="ramp", hr=1, ramp_cycles=0),
            dict(start_cycle=0, duration_cycles=3, mode="ramp", hr=1, ramp_cycles=1.5),
            dict(start_cycle=0, duration_cycles=3, mode="step", hr=1, ramp_cycles=2),
        ]
        for kwargs in bad:
            with self.subTest(kwargs=kwargs), self.assertRaises(ValueError):
                R4Config(**kwargs)

    def test_cycle_argument_validation(self):
        fault = R4Fault(R4Config(0, 1, R4Mode.STEP, hr=1))
        for bad in (-1, 1.5, True, None):
            with self.subTest(cycle=bad), self.assertRaises(ValueError):
                fault.is_active(bad)

    def test_wrong_object_types_are_refused(self):
        with self.assertRaises(ValueError):
            R4Fault("step")
        with self.assertRaises(ValueError):
            VitalsGenerator(object())
        with self.assertRaises(ValueError):
            VitalsGenerator(SeededVitals(BAND, 1), "r4")


if __name__ == "__main__":
    unittest.main()
