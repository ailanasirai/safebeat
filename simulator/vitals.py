"""Patient vitals generator and R4 abnormal-vitals fault injection.

Pure, socket-free and deterministic. Nothing here reads a clock.

* ``SeededVitals`` draws integer ``hr`` and ``spo2`` from a caller-supplied
  band with a seeded generator. ``ScriptedVitals`` replays a fixed list.
* ``R4Fault`` overrides vitals for a window of cycles, as a step or a linear
  ramp. It changes Telemetry vitals only. It does not know the arm, the
  velocity selector, Proposals or Commands, and this module imports none of them.
* Values are never clamped or validated against any range. A band, an abnormal
  value or a script entry outside any "sensible" range is passed through
  unchanged. Every number comes from the caller. This module contains no
  clinical thresholds and makes no clinical claim.

Not implemented (not decided): the R4 ``ramp`` recovery behaviour of spec 9.5.
When the window ends the injector returns to the normal source immediately.
"""

from __future__ import annotations

import random
from abc import ABC, abstractmethod
from dataclasses import dataclass
from enum import Enum
from typing import Any, Dict, Iterable, Optional, Tuple

from .fault_events import FaultEventRecorder
from .protocol import Telemetry


def _int(value: Any, name: str, minimum: Optional[int] = None) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        raise ValueError(f"{name} must be an integer")
    if minimum is not None and value < minimum:
        raise ValueError(f"{name} must be at least {minimum}")
    return value


@dataclass(frozen=True)
class VitalsSample:
    hr: int
    spo2: int

    def __post_init__(self) -> None:
        _int(self.hr, "hr")
        _int(self.spo2, "spo2")


def to_telemetry(sample: VitalsSample, t_ms: int, arm_x: float, arm_y: float) -> Telemetry:
    """Build the existing Telemetry message with the vitals passed through unchanged."""
    return Telemetry(t_ms=t_ms, arm_x=arm_x, arm_y=arm_y, hr=sample.hr, spo2=sample.spo2)


# ------------------------------------------------------------ normal sources


@dataclass(frozen=True)
class NormalBand:
    """Inclusive integer bands supplied by the caller. No defaults."""

    hr_min: int
    hr_max: int
    spo2_min: int
    spo2_max: int

    def __post_init__(self) -> None:
        for name in ("hr_min", "hr_max", "spo2_min", "spo2_max"):
            _int(getattr(self, name), name)
        if self.hr_min > self.hr_max:
            raise ValueError("hr_min must not exceed hr_max")
        if self.spo2_min > self.spo2_max:
            raise ValueError("spo2_min must not exceed spo2_max")


class ScriptExhaustedError(RuntimeError):
    """A scripted source was asked for more cycles than it holds."""


class NormalVitalsSource(ABC):
    @abstractmethod
    def next_sample(self) -> VitalsSample:
        """Return the normal vitals for the next cycle."""


class SeededVitals(NormalVitalsSource):
    """Seeded in-band vitals. The same band and seed give the same sequence."""

    def __init__(self, band: NormalBand, seed: int) -> None:
        if not isinstance(band, NormalBand):
            raise ValueError("band must be a NormalBand")
        self._band = band
        self._rng = random.Random(_int(seed, "seed"))

    def _draw(self, low: int, high: int) -> int:
        # Only random() is used: its sequence is stable for a given integer seed.
        return low + int(self._rng.random() * (high - low + 1))

    def next_sample(self) -> VitalsSample:
        band = self._band
        hr = self._draw(band.hr_min, band.hr_max)
        spo2 = self._draw(band.spo2_min, band.spo2_max)
        return VitalsSample(hr, spo2)


class ScriptedVitals(NormalVitalsSource):
    """Replays a fixed list, one entry per cycle. Entries are not range-checked."""

    def __init__(self, samples: Iterable[Any]) -> None:
        converted = []
        for index, entry in enumerate(samples):
            if isinstance(entry, VitalsSample):
                converted.append(entry)
                continue
            try:
                hr, spo2 = entry
            except (TypeError, ValueError):
                raise ValueError(f"script entry {index} must be a VitalsSample or an (hr, spo2) pair") from None
            converted.append(VitalsSample(hr, spo2))
        if not converted:
            raise ValueError("a script needs at least one entry")
        self._samples: Tuple[VitalsSample, ...] = tuple(converted)
        self._index = 0

    @property
    def remaining(self) -> int:
        return len(self._samples) - self._index

    def next_sample(self) -> VitalsSample:
        if self._index >= len(self._samples):
            raise ScriptExhaustedError("the vitals script has no entry for this cycle")
        sample = self._samples[self._index]
        self._index += 1
        return sample


# ------------------------------------------------------------------- R4


class R4Mode(Enum):
    STEP = "step"
    RAMP = "ramp"


@dataclass(frozen=True)
class R4Config:
    """R4 abnormal vitals window. All values are caller-supplied test or demo values.

    The fault is active in cycles ``start_cycle`` to
    ``start_cycle + duration_cycles - 1`` inclusive. ``hr`` and ``spo2`` are the
    abnormal values; ``None`` leaves that field on the normal source.
    ``ramp_cycles`` is required for RAMP and not allowed for STEP.
    """

    start_cycle: int
    duration_cycles: int
    mode: R4Mode
    hr: Optional[int] = None
    spo2: Optional[int] = None
    ramp_cycles: Optional[int] = None

    def __post_init__(self) -> None:
        _int(self.start_cycle, "start_cycle", 0)
        _int(self.duration_cycles, "duration_cycles", 1)
        try:
            object.__setattr__(self, "mode", R4Mode(self.mode))
        except ValueError:
            raise ValueError("mode must be 'step' or 'ramp'") from None
        if self.hr is None and self.spo2 is None:
            raise ValueError("R4 needs an abnormal hr, an abnormal spo2, or both")
        if self.hr is not None:
            _int(self.hr, "hr")
        if self.spo2 is not None:
            _int(self.spo2, "spo2")
        if self.mode is R4Mode.RAMP:
            if self.ramp_cycles is None:
                raise ValueError("ramp mode needs ramp_cycles")
            _int(self.ramp_cycles, "ramp_cycles", 1)
        elif self.ramp_cycles is not None:
            raise ValueError("ramp_cycles is only valid in ramp mode")


def _scaled(delta: int, k: int, n: int) -> int:
    """delta * k / n in integers, rounded half away from zero. Exact at k == n."""
    magnitude = (2 * abs(delta) * k + n) // (2 * n)
    return -magnitude if delta < 0 else magnitude


class R4Fault(FaultEventRecorder):
    """Overrides vitals for one deterministic window of cycles.

    In ramp mode each overridden field moves linearly from the normal value it
    had in the first active cycle to the abnormal value, reaching it after
    ``ramp_cycles`` active cycles (intermediate values rounded half away from
    zero) and holding it until the window ends. Cycles must be offered in
    non-decreasing order.

    Lifecycle events (6.5): ``started`` in the first active cycle and ``ended``
    in the first cycle after the window, each recorded once.
    """

    FAULT_ID = "R4"

    def __init__(self, config: R4Config) -> None:
        if not isinstance(config, R4Config):
            raise ValueError("config must be an R4Config")
        self._cfg = config
        self._starts: Dict[str, int] = {}
        self._init_fault_events()

    @property
    def config(self) -> R4Config:
        return self._cfg

    def is_active(self, cycle: int) -> bool:
        _int(cycle, "cycle", 0)
        start = self._cfg.start_cycle
        return start <= cycle < start + self._cfg.duration_cycles

    def apply(self, cycle: int, normal: VitalsSample) -> VitalsSample:
        """Return the vitals for ``cycle``: ``normal`` outside the window, overridden inside."""
        if not self.is_active(cycle):
            self._starts.clear()
            if cycle >= self._cfg.start_cycle + self._cfg.duration_cycles:
                self._record_inactive(cycle)
            return normal
        self._record_active(cycle)
        index = cycle - self._cfg.start_cycle
        hr = normal.hr if self._cfg.hr is None else self._value("hr", index, normal.hr, self._cfg.hr)
        spo2 = normal.spo2 if self._cfg.spo2 is None else self._value("spo2", index, normal.spo2, self._cfg.spo2)
        return VitalsSample(hr, spo2)

    def _value(self, field_name: str, index: int, normal: int, abnormal: int) -> int:
        if self._cfg.mode is R4Mode.STEP:
            return abnormal
        start = self._starts.setdefault(field_name, normal)
        steps = self._cfg.ramp_cycles
        done = min(index + 1, steps)
        return start + _scaled(abnormal - start, done, steps)


# ------------------------------------------------------------- generator


class VitalsGenerator:
    """One vitals sample per cycle: the normal source, optionally overridden by R4.

    The normal source advances every cycle, active fault or not, so the normal
    sequence after the fault is the same as it would have been without it.
    """

    def __init__(self, normal: NormalVitalsSource, r4: Optional[R4Fault] = None) -> None:
        if not isinstance(normal, NormalVitalsSource):
            raise ValueError("normal must be a NormalVitalsSource")
        if r4 is not None and not isinstance(r4, R4Fault):
            raise ValueError("r4 must be an R4Fault or None")
        self._normal = normal
        self._r4 = r4
        self._cycle = 0

    @property
    def cycle(self) -> int:
        """The index of the cycle the next call to next_sample will produce."""
        return self._cycle

    def next_sample(self) -> VitalsSample:
        normal = self._normal.next_sample()
        sample = normal if self._r4 is None else self._r4.apply(self._cycle, normal)
        self._cycle += 1
        return sample
