"""Tests for tools/plot_supervisor_log.py against the real QNX Supervisor logs in results/."""

import contextlib
import importlib.util
import io
import tempfile
import unittest
from pathlib import Path

from tools import plot_supervisor_log as tool
from tools.plot_supervisor_log import (
    COLUMNS,
    DEFAULT_NAIVE,
    DEFAULT_SAFE,
    KEEP_OUT,
    LogFormatError,
    keepout_count,
    parse_log,
    read_log,
)

HAS_MATPLOTLIB = importlib.util.find_spec("matplotlib") is not None
HEADER = ",".join(COLUMNS)
PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"


def csv_lines(*rows):
    return io.StringIO("\n".join((HEADER, *rows)) + "\n")


class RealLogTests(unittest.TestCase):
    def test_both_real_logs_parse_with_300_contiguous_cycles(self):
        for path in (DEFAULT_NAIVE, DEFAULT_SAFE):
            with self.subTest(path=path.name):
                rows = read_log(path)
                self.assertEqual(len(rows), 300)
                self.assertEqual([r.cycle for r in rows], list(range(300)))

    def test_naive_run_has_46_cycles_inside_the_keep_out_zone(self):
        self.assertEqual(keepout_count(read_log(DEFAULT_NAIVE)), 46)

    def test_safebeat_run_has_no_cycle_inside_the_keep_out_zone(self):
        self.assertEqual(keepout_count(read_log(DEFAULT_SAFE)), 0)

    def test_naive_boundary_row_keeps_its_recorded_value(self):
        # Cycle 118 prints arm_x = 0.5000 (the zone edge) but was recorded outside:
        # the C value was just above 0.50 before rounding to 4 decimals.
        row = read_log(DEFAULT_NAIVE)[118]
        x_min, x_max, y_min, y_max = KEEP_OUT
        self.assertEqual((row.arm_x, row.arm_y), (0.5, 0.3))
        self.assertTrue(x_min <= row.arm_x <= x_max and y_min <= row.arm_y <= y_max)
        self.assertEqual(row.in_keepout, 0)
        recomputed = sum(
            x_min <= r.arm_x <= x_max and y_min <= r.arm_y <= y_max for r in read_log(DEFAULT_NAIVE)
        )
        self.assertEqual(recomputed, 47)  # what recomputing from rounded positions would wrongly give

    def test_real_logs_are_not_modified_by_reading(self):
        before = {p: p.read_bytes() for p in (DEFAULT_NAIVE, DEFAULT_SAFE)}
        read_log(DEFAULT_NAIVE)
        read_log(DEFAULT_SAFE)
        self.assertEqual({p: p.read_bytes() for p in before}, before)


class ExtraColumnTests(unittest.TestCase):
    BASE = "0,100,0.1000,0.3000,1,2,0.250,0.050"  # cycle 0 values for the eight required columns

    def parse(self, header, *rows):
        return parse_log(io.StringIO("\n".join((header, *rows)) + "\n"), source="log.csv")

    def test_original_eight_column_log_still_parses(self):
        rows = self.parse(HEADER, self.BASE)
        self.assertEqual(
            rows[0],
            tool.LogRow(cycle=0, t_ms=100, arm_x=0.1, arm_y=0.3, in_keepout=1, verdict=2, vx_sent=0.25, vy_sent=0.05),
        )

    def test_latency_columns_decision_us_and_period_us_parse(self):
        rows = self.parse(HEADER + ",decision_us,period_us", self.BASE + ",87,10003")
        self.assertEqual(rows, self.parse(HEADER, self.BASE))

    def test_s3_s4_columns_prop_seq_and_prop_age_us_parse(self):
        rows = self.parse(HEADER + ",decision_us,period_us,prop_seq,prop_age_us", self.BASE + ",87,10003,41,2500")
        self.assertEqual(rows, self.parse(HEADER, self.BASE))

    def test_unknown_extra_columns_parse_and_are_not_validated(self):
        rows = self.parse(HEADER + ",future_metric,note", self.BASE + ",3.14,not a number")
        self.assertEqual(rows, self.parse(HEADER, self.BASE))
        self.assertEqual(self.parse(HEADER + ",future_metric", self.BASE + ",")[0].cycle, 0)  # empty extra value

    def test_extra_columns_between_and_around_required_columns_keep_the_field_mapping(self):
        header = "decision_us,cycle,t_ms,period_us,arm_x,arm_y,in_keepout,prop_seq,verdict,vx_sent,vy_sent,mystery"
        # Extra values are chosen to fail validation if they were ever read as a required field.
        rows = self.parse(
            header,
            "9,0,100,8,0.1000,0.3000,1,7,2,0.250,0.050,x",
            "9,1,110,8,0.1100,0.3000,0,7,0,0.250,0.050,x",
        )
        self.assertEqual(rows[0], self.parse(HEADER, self.BASE)[0])
        self.assertEqual((rows[1].cycle, rows[1].t_ms, rows[1].arm_x, rows[1].in_keepout), (1, 110, 0.11, 0))

    def test_required_columns_are_matched_by_name_not_position(self):
        reordered = "cycle,t_ms,arm_y,arm_x,in_keepout,verdict,vx_sent,vy_sent"
        row = self.parse(reordered, "0,100,0.3000,0.1000,0,0,0.250,0.050")[0]
        self.assertEqual((row.arm_x, row.arm_y), (0.1, 0.3))

    def test_row_field_count_is_checked_against_the_actual_header_length(self):
        header = HEADER + ",decision_us,period_us"  # 10 columns
        for row, got in (
            (self.BASE, 8),  # old 8-field row under a 10-column header
            (self.BASE + ",87", 9),
            (self.BASE + ",87,10003,1", 11),
        ):
            with self.subTest(fields=got):
                with self.assertRaises(LogFormatError) as ctx:
                    self.parse(header, row)
                self.assertIn(f"log.csv:2: expected 10 fields, got {got}", str(ctx.exception))

    def test_required_value_validation_still_applies_with_extra_columns(self):
        header = HEADER + ",decision_us"
        cases = {
            "0,0,abc,0.3,0,0,0.5,0.0,1": "arm_x must be a number",
            "0,0,0.0,0.3,2,0,0.5,0.0,1": "in_keepout must be one of [0, 1]",
            "0,0,0.0,0.3,0,3,0.5,0.0,1": "verdict must be one of [0, 1, 2]",
            "0,0,0.0,0.3,0,0,,0.0,1": "missing value for vx_sent",
            "1,0,0.0,0.3,0,0,0.5,0.0,1": "cycle 1 out of sequence (expected 0)",
        }
        for row, message in cases.items():
            with self.subTest(row=row):
                with self.assertRaises(LogFormatError) as ctx:
                    self.parse(header, row)
                self.assertIn(message, str(ctx.exception))

    def test_extra_columns_do_not_change_keep_out_count(self):
        plain = self.parse(HEADER, "0,0,0.4,0.3,0,0,0.5,0.0", "1,10,0.9,0.9,1,0,0.5,0.0")
        extra = self.parse(
            "decision_us," + HEADER + ",prop_age_us", "5,0,0,0.4,0.3,0,0,0.5,0.0,9", "5,1,10,0.9,0.9,1,0,0.5,0.0,9"
        )
        self.assertEqual(extra, plain)
        self.assertEqual(keepout_count(extra), 1)

    def test_cli_plots_logs_that_carry_extra_columns(self):
        if not HAS_MATPLOTLIB:
            self.skipTest("Matplotlib is not installed (pip install -r tools/requirements.txt)")
        with tempfile.TemporaryDirectory() as tmp:
            naive = Path(tmp) / "naive_extra.csv"
            safe = Path(tmp) / "safe_extra.csv"
            for path, run in ((naive, DEFAULT_NAIVE), (safe, DEFAULT_SAFE)):
                lines = run.read_text(encoding="utf-8").splitlines()
                extended = [lines[0] + ",decision_us,period_us"] + [line + ",50,10000" for line in lines[1:]]
                path.write_text("\n".join(extended) + "\n", encoding="utf-8")
            out = Path(tmp) / "graphs"
            stdout = io.StringIO()
            with contextlib.redirect_stdout(stdout):
                status = tool.main(["--naive", str(naive), "--safe", str(safe), "--output-dir", str(out)])
            self.assertEqual(status, 0)
            self.assertEqual(sorted(p.name for p in out.iterdir()), sorted([tool.TRAJECTORY_PNG, tool.KEEPOUT_PNG]))
            self.assertIn("300 cycles, 46 inside keep-out", stdout.getvalue())
            self.assertIn("300 cycles, 0 inside keep-out", stdout.getvalue())


class KeepOutCountTests(unittest.TestCase):
    def test_count_uses_the_recorded_column_not_the_position(self):
        rows = parse_log(
            csv_lines(
                "0,0,0.4000,0.3000,0,0,0.500,0.000",  # inside the rectangle, recorded 0
                "1,10,0.9000,0.9000,1,0,0.500,0.000",  # far outside, recorded 1
            )
        )
        self.assertEqual(keepout_count(rows), 1)


class ValidationTests(unittest.TestCase):
    def assert_rejected(self, text, message):
        with self.assertRaises(LogFormatError) as ctx:
            parse_log(io.StringIO(text), source="log.csv")
        self.assertIn(message, str(ctx.exception))

    def test_valid_minimal_log(self):
        rows = parse_log(csv_lines("0,100,0.0000,0.3000,0,1,0.200,0.000"))
        self.assertEqual(len(rows), 1)
        self.assertEqual((rows[0].t_ms, rows[0].verdict, rows[0].vx_sent), (100, 1, 0.2))

    def test_invalid_headers_are_rejected(self):
        for header in (
            "cycle,t_ms,arm_x,arm_y,in_keepout,verdict,vx_sent",  # missing column
            "cycle,t_ms,arm_x,arm_y,keepout,verdict,vx_sent,vy_sent",  # wrong name
            "not,a,log",  # nothing required present
        ):
            with self.subTest(header=header):
                self.assert_rejected(header + "\n0,0,0,0,0,0,0,0\n", "expected header")

    def test_every_required_column_is_mandatory(self):
        for missing in COLUMNS:
            kept = [c for c in COLUMNS if c != missing]
            with self.subTest(missing=missing):
                self.assert_rejected(",".join(kept) + "\n" + ",".join("0" for _ in kept) + "\n", f"missing {missing}")

    def test_missing_required_column_is_rejected_even_with_extra_columns(self):
        header = "cycle,t_ms,arm_x,arm_y,in_keepout,verdict,vx_sent,decision_us,period_us"  # vy_sent absent
        self.assert_rejected(header + "\n0,0,0,0,0,0,0,50,10000\n", "missing vy_sent")

    def test_duplicate_headers_are_rejected(self):
        for header, name in (
            (HEADER + ",arm_x", "arm_x"),  # duplicate required column
            (HEADER + ",decision_us,decision_us", "decision_us"),  # duplicate extra column
            (HEADER + ",extra, extra ", "extra"),  # duplicate after whitespace stripping
        ):
            with self.subTest(header=header):
                self.assert_rejected(header + "\n", f"duplicate column name(s): {name}")

    def test_empty_file_and_header_only_are_rejected(self):
        self.assert_rejected("", "file is empty")
        self.assert_rejected(HEADER + "\n", "no data rows")

    def test_malformed_rows_are_rejected_with_line_numbers(self):
        cases = {
            "0,0,0.0,0.3,0,0,0.5": "log.csv:2: expected 8 fields, got 7",
            "0,0,0.0,0.3,0,0,0.5,0.0,9": "log.csv:2: expected 8 fields, got 9",
            "0,0,,0.3,0,0,0.5,0.0": "missing value for arm_x",
            "0,0,abc,0.3,0,0,0.5,0.0": "arm_x must be a number",
            "0,0,nan,0.3,0,0,0.5,0.0": "arm_x must be finite",
            "0,0,inf,0.3,0,0,0.5,0.0": "arm_x must be finite",
            "0,1.5,0.0,0.3,0,0,0.5,0.0": "t_ms must be an integer",
            "0,0,0.0,0.3,2,0,0.5,0.0": "in_keepout must be one of [0, 1]",
            "0,0,0.0,0.3,0,3,0.5,0.0": "verdict must be one of [0, 1, 2]",
            "1,0,0.0,0.3,0,0,0.5,0.0": "cycle 1 out of sequence (expected 0)",
        }
        for row, message in cases.items():
            with self.subTest(row=row):
                self.assert_rejected(f"{HEADER}\n{row}\n", message)

    def test_blank_line_and_cycle_gap_are_rejected(self):
        self.assert_rejected(f"{HEADER}\n0,0,0,0,0,0,0,0\n\n1,0,0,0,0,0,0,0\n", "log.csv:3: blank line")
        self.assert_rejected(f"{HEADER}\n0,0,0,0,0,0,0,0\n2,0,0,0,0,0,0,0\n", "cycle 2 out of sequence (expected 1)")

    def test_missing_file_is_reported(self):
        with self.assertRaises(LogFormatError) as ctx:
            read_log(Path("does-not-exist.csv"))
        self.assertIn("file not found", str(ctx.exception))

    def test_cli_reports_invalid_input_with_exit_status_1(self):
        with tempfile.TemporaryDirectory() as tmp:
            bad = Path(tmp) / "bad.csv"
            bad.write_text("not,a,log\n", encoding="utf-8")
            stderr = io.StringIO()
            with contextlib.redirect_stderr(stderr), contextlib.redirect_stdout(io.StringIO()):
                status = tool.main(["--naive", str(bad), "--safe", str(DEFAULT_SAFE), "--output-dir", tmp])
            self.assertEqual(status, 1)
            self.assertIn("expected header", stderr.getvalue())
            self.assertEqual(list(Path(tmp).glob("*.png")), [])


@unittest.skipUnless(HAS_MATPLOTLIB, "Matplotlib is not installed (pip install -r tools/requirements.txt)")
class GraphTests(unittest.TestCase):
    def assert_png(self, path):
        self.assertTrue(path.is_file(), path)
        data = path.read_bytes()
        self.assertGreater(len(data), 1000)
        self.assertEqual(data[:8], PNG_SIGNATURE)

    def test_cli_writes_both_graphs_from_the_real_logs(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "graphs"  # created by the tool
            stdout = io.StringIO()
            with contextlib.redirect_stdout(stdout):
                status = tool.main(["--naive", str(DEFAULT_NAIVE), "--safe", str(DEFAULT_SAFE), "--output-dir", str(out)])
            self.assertEqual(status, 0)
            self.assert_png(out / tool.TRAJECTORY_PNG)
            self.assert_png(out / tool.KEEPOUT_PNG)
            self.assertEqual(sorted(p.name for p in out.iterdir()), sorted([tool.TRAJECTORY_PNG, tool.KEEPOUT_PNG]))
            self.assertIn("300 cycles, 46 inside keep-out", stdout.getvalue())
            self.assertIn("300 cycles, 0 inside keep-out", stdout.getvalue())

    def test_bar_chart_heights_come_from_the_csv(self):
        rows = parse_log(csv_lines("0,0,0.9,0.9,1,0,0.5,0.0", "1,10,0.9,0.9,1,0,0.5,0.0"))
        safe = parse_log(csv_lines("0,0,0.0,0.3,0,1,0.2,0.0"))
        captured = {}
        from matplotlib.figure import Figure

        original = Figure.savefig

        def spy(fig, path, **kwargs):
            captured["heights"] = [p.get_height() for p in fig.axes[0].patches]
            return original(fig, path, **kwargs)

        with tempfile.TemporaryDirectory() as tmp:
            Figure.savefig = spy
            try:
                path = tool.plot_keepout_counts(rows, safe, Path(tmp) / "bars.png")
            finally:
                Figure.savefig = original
            self.assert_png(path)
        self.assertEqual(captured["heights"], [2, 0])


if __name__ == "__main__":
    unittest.main()
