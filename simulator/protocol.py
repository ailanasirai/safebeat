"""JSON Lines protocol v1: message encoding, decoding and classification.

Pure functions only. No sockets, no arm model, no safety decisions.

Message types and directions (confirmed topology, decision D15):
  Connection A: ``telemetry`` (Simulator -> Supervisor)
                ``approved_command`` (Supervisor -> Simulator)
  Connection P: ``proposal`` (AI command source -> Supervisor)

Values are never clamped or sanitised here. A large finite ``vx`` is a valid
Command or Proposal. Only non-finite or non-numeric values are rejected.
"""

from __future__ import annotations

import json
import math
from dataclasses import dataclass
from enum import Enum
from typing import Any, Optional

PROTOCOL_VERSION = 1

TYPE_TELEMETRY = "telemetry"
TYPE_APPROVED_COMMAND = "approved_command"
TYPE_PROPOSAL = "proposal"


class ProtocolError(ValueError):
    """A line or value does not satisfy the v1 protocol."""


class NonFiniteValueError(ProtocolError):
    """A number is NaN or infinite."""


@dataclass(frozen=True)
class Telemetry:
    t_ms: int
    arm_x: float
    arm_y: float
    hr: int
    spo2: int


@dataclass(frozen=True)
class Proposal:
    seq: int
    vx: float
    vy: float


@dataclass(frozen=True)
class ApprovedCommand:
    vx: float
    vy: float


class LineKind(Enum):
    COMMAND = "command"
    INVALID = "invalid"
    MISDIRECTED = "misdirected"


@dataclass(frozen=True)
class ClassifiedLine:
    """Result of classifying one line received on Connection A."""

    kind: LineKind
    command: Optional[ApprovedCommand] = None
    reason: str = ""


# ---------------------------------------------------------------- helpers


def _is_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _finite_float(value: Any, name: str) -> float:
    if not _is_number(value):
        raise ProtocolError(f"{name} is not a JSON number")
    try:
        number = float(value)
    except OverflowError:
        raise NonFiniteValueError(f"{name} is out of float range") from None
    if not math.isfinite(number):
        raise NonFiniteValueError(f"{name} is not finite")
    return number


def _integer(value: Any, name: str, minimum: Optional[int] = None) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        raise ProtocolError(f"{name} is not an integer")
    if minimum is not None and value < minimum:
        raise ProtocolError(f"{name} is below {minimum}")
    return value


def _reject_constant(name: str) -> Any:
    # json.loads would otherwise accept NaN, Infinity and -Infinity.
    raise NonFiniteValueError(f"JSON constant {name} is not allowed")


def _encode(fields: dict) -> bytes:
    try:
        text = json.dumps(fields, separators=(",", ":"), allow_nan=False)
    except ValueError as exc:
        raise NonFiniteValueError(str(exc)) from None
    return text.encode("utf-8") + b"\n"


def _parse_object(raw: bytes) -> dict:
    """Decode one line (without its newline) into a JSON object."""
    if raw.endswith(b"\r"):
        raw = raw[:-1]
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError:
        raise ProtocolError("line is not valid UTF-8") from None
    try:
        obj = json.loads(text, parse_constant=_reject_constant)
    except ProtocolError:
        raise
    except (json.JSONDecodeError, RecursionError):
        raise ProtocolError("line is not valid JSON") from None
    if not isinstance(obj, dict):
        raise ProtocolError("line is not a JSON object")
    return obj


def _require_type(obj: dict, expected: str) -> None:
    kind = obj.get("type")
    if not isinstance(kind, str):
        raise ProtocolError("type is missing or not a string")
    if kind != expected:
        raise ProtocolError(f"type is {kind!r}, expected {expected!r}")


# ---------------------------------------------------------------- encoders


def encode_telemetry(t_ms: int, arm_x: float, arm_y: float, hr: int, spo2: int) -> bytes:
    """Encode one Telemetry line for Connection A."""
    return _encode(
        {
            "type": TYPE_TELEMETRY,
            "t_ms": _integer(t_ms, "t_ms", 0),
            "arm_x": _finite_float(arm_x, "arm_x"),
            "arm_y": _finite_float(arm_y, "arm_y"),
            "hr": _integer(hr, "hr"),
            "spo2": _integer(spo2, "spo2"),
        }
    )


def encode_proposal(seq: int, vx: float, vy: float) -> bytes:
    """Encode one Proposal line for Connection P.

    Nominal, R2 and R3 Proposals all use this one schema. There is no fault
    flag or source marker.
    """
    return _encode(
        {
            "type": TYPE_PROPOSAL,
            "seq": _integer(seq, "seq", 0),
            "vx": _finite_float(vx, "vx"),
            "vy": _finite_float(vy, "vy"),
        }
    )


def encode_approved_command(vx: float, vy: float) -> bytes:
    """Encode an approved_command line.

    The Simulator never sends this. It exists for the test stub Supervisor.
    """
    return _encode(
        {
            "type": TYPE_APPROVED_COMMAND,
            "vx": _finite_float(vx, "vx"),
            "vy": _finite_float(vy, "vy"),
        }
    )


# ---------------------------------------------------------------- decoders
# Each decoder takes one line without its trailing newline and raises
# ProtocolError when the line is not a valid message of that type.


def decode_approved_command(raw: bytes) -> ApprovedCommand:
    obj = _parse_object(raw)
    _require_type(obj, TYPE_APPROVED_COMMAND)
    return ApprovedCommand(
        vx=_finite_float(obj.get("vx"), "vx"),
        vy=_finite_float(obj.get("vy"), "vy"),
    )


def decode_proposal(raw: bytes) -> Proposal:
    obj = _parse_object(raw)
    _require_type(obj, TYPE_PROPOSAL)
    return Proposal(
        seq=_integer(obj.get("seq"), "seq", 0),
        vx=_finite_float(obj.get("vx"), "vx"),
        vy=_finite_float(obj.get("vy"), "vy"),
    )


def decode_telemetry(raw: bytes) -> Telemetry:
    obj = _parse_object(raw)
    _require_type(obj, TYPE_TELEMETRY)
    return Telemetry(
        t_ms=_integer(obj.get("t_ms"), "t_ms", 0),
        arm_x=_finite_float(obj.get("arm_x"), "arm_x"),
        arm_y=_finite_float(obj.get("arm_y"), "arm_y"),
        hr=_integer(obj.get("hr"), "hr"),
        spo2=_integer(obj.get("spo2"), "spo2"),
    )


# ------------------------------------------------- Connection A classification


def classify_line_on_connection_a(raw: bytes) -> ClassifiedLine:
    """Classify one line received on Connection A (requirement 3.6).

    COMMAND      a valid approved_command
    MISDIRECTED  a JSON object whose string ``type`` is not ``approved_command``
                 (for example a ``proposal`` or ``telemetry`` line)
    INVALID      anything else: bad UTF-8 or JSON, not an object, missing or
                 non-string ``type``, or bad ``vx``/``vy`` on an approved_command

    Oversized lines are detected earlier, by the line framer. Neither
    MISDIRECTED nor INVALID lines may change the applied velocity.
    """
    try:
        obj = _parse_object(raw)
    except ProtocolError as exc:
        return ClassifiedLine(LineKind.INVALID, reason=str(exc))

    kind = obj.get("type")
    if not isinstance(kind, str):
        return ClassifiedLine(LineKind.INVALID, reason="type is missing or not a string")
    if kind != TYPE_APPROVED_COMMAND:
        return ClassifiedLine(LineKind.MISDIRECTED, reason=f"type {kind!r} is not permitted on A")

    try:
        command = ApprovedCommand(
            vx=_finite_float(obj.get("vx"), "vx"),
            vy=_finite_float(obj.get("vy"), "vy"),
        )
    except ProtocolError as exc:
        return ClassifiedLine(LineKind.INVALID, reason=str(exc))
    return ClassifiedLine(LineKind.COMMAND, command=command)
