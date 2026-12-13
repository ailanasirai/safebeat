"""Plot the QNX Supervisor CSV logs of a naive run and a SafeBeat run.

Reads the logs written by ``src/supervisor_main.c``::

    cycle,t_ms,arm_x,arm_y,in_keepout,verdict,vx_sent,vy_sent

and writes two PNG graphs:

  * ``supervisor_trajectory.png``      arm_x / arm_y of both runs on one plot,
                                       with the keep-out rectangle
  * ``supervisor_keepout_cycles.png``  cycles inside the keep-out zone per run

The eight columns above are required and located by name. Extra columns (for
example ``decision_us``, ``period_us``, ``prop_seq``, ``prop_age_us``, or any
future ones) are accepted in any position and ignored. Duplicate column names
and missing required columns are rejected.

The ``verdict`` column is validated (0 V_OK, 1 V_CLAMPED, 2 V_STOP_KEEPOUT,
3 V_HOLD_LATE, 4 V_HOLD_LOST, as in ``src/supervisor_main.c``; any other value
is rejected) but it is not currently visualized: neither graph marks clamped,
stopped or held cycles. Verdict 3 or 4 therefore does not change either graph,
including the "final x" label of a run that was held for many cycles.

The output file names above are fixed. Plotting a second scenario into the same
``--output-dir`` overwrites the first scenario's graphs, so give each scenario
its own directory, for example ``--output-dir output/s3`` and
``--output-dir output/s4``.

The keep-out counts use the recorded ``in_keepout`` column. They are never
recomputed from ``arm_x`` / ``arm_y``: the CSV rounds positions to 4 decimals,
so a point just outside the zone edge can print as exactly on it.

Parsing uses the standard library only. Plotting needs Matplotlib, which is a
dependency of this tool only (``tools/requirements.txt``), not of the simulator.

Usage, from the repository root::

    python tools/plot_supervisor_log.py
    python tools/plot_supervisor_log.py --naive results/safebeat_naive.csv \\
        --safe results/safebeat_safe.csv --output-dir output
"""

from __future__ import annotations

import argparse
import csv
import math
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Iterable, List, Optional, Sequence, Tuple

REPO_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_NAIVE = REPO_ROOT / "results" / "safebeat_naive.csv"
DEFAULT_SAFE = REPO_ROOT / "results" / "safebeat_safe.csv"
DEFAULT_OUTPUT_DIR = REPO_ROOT / "output"

TRAJECTORY_PNG = "supervisor_trajectory.png"
KEEPOUT_PNG = "supervisor_keepout_cycles.png"

COLUMNS = ("cycle", "t_ms", "arm_x", "arm_y", "in_keepout", "verdict", "vx_sent", "vy_sent")
_INT_COLUMNS = ("cycle", "t_ms", "in_keepout", "verdict")
_FLOAT_COLUMNS = ("arm_x", "arm_y", "vx_sent", "vy_sent")
# verdict: V_OK, V_CLAMPED, V_STOP_KEEPOUT, V_HOLD_LATE, V_HOLD_LOST (enum in src/supervisor_main.c)
_ALLOWED = {"in_keepout": (0, 1), "verdict": (0, 1, 2, 3, 4)}

# Keep-out rectangle (x_min, x_max, y_min, y_max): KO_* in src/supervisor_main.c.
# Drawn on the trajectory plot only; never used to compute keep-out counts.
KEEP_OUT = (0.30, 0.50, 0.20, 0.40)


class LogFormatError(ValueError):
    """The CSV header or a data row does not match the Supervisor log format."""


@dataclass(frozen=True)
class LogRow:
    cycle: int
    t_ms: int
    arm_x: float
    arm_y: float
    in_keepout: int
    verdict: int
    vx_sent: float
    vy_sent: float


# ------------------------------------------------------------------ parsing


def _int(text: str, where: str, column: str) -> int:
    try:
        return int(text)
    except ValueError:
        raise LogFormatError(f"{where}: {column} must be an integer, got {text!r}") from None


def _float(text: str, where: str, column: str) -> float:
    try:
        value = float(text)
    except ValueError:
        raise LogFormatError(f"{where}: {column} must be a number, got {text!r}") from None
    if not math.isfinite(value):
        raise LogFormatError(f"{where}: {column} must be finite, got {text!r}")
    return value


def parse_log(lines: Iterable[str], source: str = "<input>") -> List[LogRow]:
    """Parse and validate Supervisor log lines. Raises LogFormatError on any problem."""
    reader = csv.reader(lines)
    header = next(reader, None)
    if header is None:
        raise LogFormatError(f"{source}: file is empty")
    names = [field.strip() for field in header]
    duplicates = sorted({name for name in names if names.count(name) > 1})
    if duplicates:
        raise LogFormatError(f"{source}:1: duplicate column name(s): {', '.join(duplicates)}")
    missing = [column for column in COLUMNS if column not in names]
    if missing:
        raise LogFormatError(
            f"{source}:1: expected header {','.join(COLUMNS)} (extra columns allowed), "
            f"missing {', '.join(missing)}; got {','.join(header)}"
        )
    # Required columns are located by name; any other column is ignored, wherever it sits.
    index = {name: position for position, name in enumerate(names)}

    rows: List[LogRow] = []
    for fields in reader:
        where = f"{source}:{reader.line_num}"
        if not fields:
            raise LogFormatError(f"{where}: blank line")
        if len(fields) != len(names):
            raise LogFormatError(f"{where}: expected {len(names)} fields, got {len(fields)}")
        record = {}
        for column in COLUMNS:
            text = fields[index[column]].strip()
            if not text:
                raise LogFormatError(f"{where}: missing value for {column}")
            if column in _INT_COLUMNS:
                record[column] = _int(text, where, column)
            else:
                record[column] = _float(text, where, column)
        for column, allowed in _ALLOWED.items():
            if record[column] not in allowed:
                raise LogFormatError(f"{where}: {column} must be one of {list(allowed)}, got {record[column]}")
        expected_cycle = len(rows)
        if record["cycle"] != expected_cycle:
            raise LogFormatError(f"{where}: cycle {record['cycle']} out of sequence (expected {expected_cycle})")
        rows.append(LogRow(**record))

    if not rows:
        raise LogFormatError(f"{source}: no data rows")
    return rows


def read_log(path: Path) -> List[LogRow]:
    path = Path(path)
    try:
        with path.open(newline="", encoding="utf-8") as handle:
            return parse_log(handle, source=str(path))
    except FileNotFoundError:
        raise LogFormatError(f"{path}: file not found") from None


def keepout_count(rows: Sequence[LogRow]) -> int:
    """Cycles inside the keep-out zone, from the recorded in_keepout column."""
    return sum(row.in_keepout for row in rows)


# ----------------------------------------------------------------- plotting


def _figure(width: float, height: float):
    # Figure without pyplot: no GUI backend and no global state.
    from matplotlib.figure import Figure

    return Figure(figsize=(width, height), layout="constrained")


def plot_trajectory(naive: Sequence[LogRow], safe: Sequence[LogRow], path: Path) -> Path:
    from matplotlib.patches import Rectangle

    x_min, x_max, y_min, y_max = KEEP_OUT
    fig = _figure(10, 4.8)
    ax = fig.add_subplot()
    ax.add_patch(
        Rectangle(
            (x_min, y_min), x_max - x_min, y_max - y_min,
            facecolor="tab:red", alpha=0.15, edgecolor="tab:red", linewidth=1.5,
            label=f"Keep-out zone (x {x_min:.2f}-{x_max:.2f}, y {y_min:.2f}-{y_max:.2f})",
        )
    )

    ax.plot([r.arm_x for r in naive], [r.arm_y for r in naive],
            color="tab:orange", linewidth=6, alpha=0.6, solid_capstyle="butt",
            label=f"Naive ({len(naive)} cycles)", zorder=2)
    inside = [r for r in naive if r.in_keepout]
    if inside:
        ax.scatter([r.arm_x for r in inside], [r.arm_y for r in inside],
                   marker="x", color="tab:red", s=28, zorder=4,
                   label=f"Naive: recorded in_keepout = 1 ({len(inside)} cycles)")
    ax.plot([r.arm_x for r in safe], [r.arm_y for r in safe],
            color="tab:blue", linewidth=2, label=f"SafeBeat ({len(safe)} cycles)", zorder=3)

    # SafeBeat label above its end point, naive label below and right-aligned so it stays inside the axes.
    for rows, color, name, offset, align in (
        (naive, "tab:orange", "Naive", (4, -22), "right"),
        (safe, "tab:blue", "SafeBeat", (0, 14), "center"),
    ):
        end = rows[-1]
        ax.scatter([end.arm_x], [end.arm_y], marker="o", s=60, color=color, edgecolor="black", zorder=5)
        ax.annotate(f"{name} final x = {end.arm_x:.4f}", (end.arm_x, end.arm_y),
                    xytext=offset, textcoords="offset points", ha=align, fontsize=9, color=color)

    xs = [r.arm_x for r in (*naive, *safe)] + [x_min, x_max]
    ys = [r.arm_y for r in (*naive, *safe)] + [y_min, y_max]
    pad = 0.05
    ax.set_xlim(min(xs) - pad, max(xs) + pad)
    ax.set_ylim(min(ys) - pad, max(ys) + pad)
    ax.set_aspect("equal", adjustable="box")
    ax.set_xlabel("arm_x")
    ax.set_ylabel("arm_y")
    ax.set_title("Arm trajectory: naive vs SafeBeat (QNX Supervisor log)")
    ax.grid(True, alpha=0.3)
    ax.legend(loc="upper right", fontsize=8)
    fig.savefig(path, dpi=150)
    return path


def plot_keepout_counts(naive: Sequence[LogRow], safe: Sequence[LogRow], path: Path) -> Path:
    counts = (keepout_count(naive), keepout_count(safe))
    totals = (len(naive), len(safe))
    fig = _figure(6, 4.5)
    ax = fig.add_subplot()
    bars = ax.bar(("Naive", "SafeBeat"), counts, color=("tab:orange", "tab:blue"), width=0.55)
    for bar, count, total in zip(bars, counts, totals):
        ax.annotate(f"{count} of {total}", (bar.get_x() + bar.get_width() / 2, bar.get_height()),
                    xytext=(0, 4), textcoords="offset points", ha="center", fontsize=10)
    ax.set_ylim(0, max(max(counts), 1) * 1.2)
    ax.set_ylabel("Cycles inside keep-out zone")
    ax.set_title("Cycles inside the keep-out zone\n(recorded in_keepout column)")
    ax.grid(True, axis="y", alpha=0.3)
    fig.savefig(path, dpi=150)
    return path


# ---------------------------------------------------------------------- CLI


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Plot naive vs SafeBeat QNX Supervisor CSV logs.")
    parser.add_argument("--naive", type=Path, default=DEFAULT_NAIVE, help=f"naive run CSV (default: {DEFAULT_NAIVE})")
    parser.add_argument("--safe", type=Path, default=DEFAULT_SAFE, help=f"SafeBeat run CSV (default: {DEFAULT_SAFE})")
    parser.add_argument("--output-dir", type=Path, default=DEFAULT_OUTPUT_DIR,
                        help=f"directory for the PNG graphs (default: {DEFAULT_OUTPUT_DIR})")
    return parser


def run(naive_path: Path, safe_path: Path, output_dir: Path) -> Tuple[Path, Path]:
    naive = read_log(naive_path)
    safe = read_log(safe_path)
    output_dir = Path(output_dir)
    output_dir.mkdir(parents=True, exist_ok=True)
    trajectory = plot_trajectory(naive, safe, output_dir / TRAJECTORY_PNG)
    keepout = plot_keepout_counts(naive, safe, output_dir / KEEPOUT_PNG)
    print(f"naive:    {len(naive)} cycles, {keepout_count(naive)} inside keep-out ({naive_path})")
    print(f"SafeBeat: {len(safe)} cycles, {keepout_count(safe)} inside keep-out ({safe_path})")
    print(f"wrote {trajectory}")
    print(f"wrote {keepout}")
    return trajectory, keepout


def main(argv: Optional[Sequence[str]] = None) -> int:
    args = build_parser().parse_args(argv)
    try:
        run(args.naive, args.safe, args.output_dir)
    except LogFormatError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    except ImportError as exc:
        print(f"error: plotting needs Matplotlib ({exc}); run: python -m pip install -r tools/requirements.txt",
              file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
