"""Newline framing for JSON Lines streams.

Pure and socket-free. Feed it the bytes of each socket read. It returns the
complete lines found so far, buffers a trailing partial line, and discards an
oversized line without holding more than ``max_line_bytes`` in memory.

The maximum line length is a caller-supplied value (a Config placeholder).
This module defines no default.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import List, Union


@dataclass(frozen=True)
class FramedLine:
    """One complete line, without its terminating ``\\n``.

    A trailing ``\\r`` is left in place. The protocol decoder tolerates it.
    """

    data: bytes


@dataclass(frozen=True)
class OversizedLine:
    """A line exceeded the maximum length and is being discarded."""


FrameEvent = Union[FramedLine, OversizedLine]


class LineFramer:
    def __init__(self, max_line_bytes: int) -> None:
        if isinstance(max_line_bytes, bool) or not isinstance(max_line_bytes, int) or max_line_bytes < 1:
            raise ValueError("max_line_bytes must be a positive integer")
        self._max = max_line_bytes
        self._buf = bytearray()
        self._discarding = False

    def feed(self, data: bytes) -> List[FrameEvent]:
        """Consume one read and return the events it completes, in order."""
        events: List[FrameEvent] = []
        pos = 0
        length = len(data)
        while pos < length:
            newline = data.find(b"\n", pos)

            if self._discarding:
                if newline == -1:
                    return events  # still inside the oversized line
                self._discarding = False
                pos = newline + 1
                continue

            end = length if newline == -1 else newline
            chunk = data[pos:end]

            if len(self._buf) + len(chunk) > self._max:
                self._buf.clear()
                events.append(OversizedLine())
                if newline == -1:
                    self._discarding = True
                    return events
                pos = newline + 1
                continue

            self._buf += chunk
            if newline == -1:
                return events  # partial line, wait for more bytes
            events.append(FramedLine(bytes(self._buf)))
            self._buf.clear()
            pos = newline + 1
        return events
