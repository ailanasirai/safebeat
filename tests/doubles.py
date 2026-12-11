"""In-memory connection test doubles for the socket-free simulation loop.

Test code only. None of this is Supervisor logic. ``LoopbackSupervisor`` copies
each Proposal it receives into an approved_command for the next cycle. That is a
test pass-through, not validation.
"""

from typing import Callable, List, Optional, Sequence

from simulator import protocol as p
from simulator.framing import FrameEvent, LineFramer
from simulator.loop import ConnectionA, ConnectionP


class InMemoryConnectionA(ConnectionA):
    """Scripted Connection A.

    ``receive_script[i]`` is the list of byte chunks delivered by the i-th
    receive() call. ``connected_script[i]`` is the connection state after that
    call. Past the end of a script, no data arrives and the last state persists.
    """

    def __init__(
        self,
        receive_script: Optional[Sequence[Sequence[bytes]]] = None,
        connected_script: Optional[Sequence[bool]] = None,
        max_line_bytes: int = 1000,
        log: Optional[Callable[[str], None]] = None,
    ) -> None:
        self._script = list(receive_script or [])
        self._connected_script = list(connected_script) if connected_script is not None else [True]
        self._framer = LineFramer(max_line_bytes)
        self._calls = 0
        self._connected = True
        self._log = log or (lambda name: None)
        self.sent: List[bytes] = []
        self.dropped: List[bytes] = []

    def is_connected(self) -> bool:
        return self._connected

    def receive(self) -> Sequence[FrameEvent]:
        self._log("a.receive")
        chunks = self._script[self._calls] if self._calls < len(self._script) else []
        index = min(self._calls, len(self._connected_script) - 1)
        self._connected = self._connected_script[index]
        self._calls += 1
        events: List[FrameEvent] = []
        for chunk in chunks:
            events += self._framer.feed(chunk)
        return events

    def send(self, line: bytes) -> bool:
        self._log("a.send")
        if not self._connected:
            self.dropped.append(line)
            return False
        self.sent.append(line)
        return True


class InMemoryConnectionP(ConnectionP):
    """Records Proposal lines. ``up_script[i]`` says whether the i-th send succeeds."""

    def __init__(self, up_script: Optional[Sequence[bool]] = None, log: Optional[Callable[[str], None]] = None) -> None:
        self._up_script = list(up_script) if up_script is not None else [True]
        self._calls = 0
        self._log = log or (lambda name: None)
        self.sent: List[bytes] = []
        self.dropped: List[bytes] = []

    def send(self, line: bytes) -> bool:
        self._log("p.send")
        up = self._up_script[min(self._calls, len(self._up_script) - 1)]
        self._calls += 1
        (self.sent if up else self.dropped).append(line)
        return up


class LoopbackSupervisor:
    """Test pass-through: each Proposal received on P becomes an approved_command on A.

    A Proposal sent in cycle n is delivered by receive() in cycle n + 1.
    """

    def __init__(self, p_up_script: Optional[Sequence[bool]] = None, max_line_bytes: int = 1000) -> None:
        self._queue: List[bytes] = []
        self._framer = LineFramer(max_line_bytes)
        self.proposals_received: List[bytes] = []
        outer = self

        class _A(InMemoryConnectionA):
            def receive(self) -> Sequence[FrameEvent]:
                chunk, outer._queue = b"".join(outer._queue), []
                return outer._framer.feed(chunk)

        class _P(InMemoryConnectionP):
            def send(self, line: bytes) -> bool:
                up = super().send(line)
                if up:
                    proposal = p.decode_proposal(line.rstrip(b"\n"))
                    outer.proposals_received.append(line)
                    outer._queue.append(p.encode_approved_command(proposal.vx, proposal.vy))
                return up

        self.a = _A()
        self.p = _P(p_up_script)
