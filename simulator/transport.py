"""TCP transport adapters for Connection A and Connection P.

They implement the existing ``ConnectionA`` and ``ConnectionP`` interfaces of
``simulator.loop`` and use the existing ``LineFramer``. They start no threads
and read no clock. Waiting is the caller's business. Every operation here is a
non-blocking poll, except ``send`` (bounded by the send timeout) and a connect
attempt (bounded by the same timeout).

Everything deployment-specific is caller-supplied: role, host, port, send
timeout, retry interval and the ``on_disconnect`` policy. There are no
defaults for the unresolved decisions D1 (ports) and D2 (roles). Host defaults
are not provided either, so requirement 4.16's default loopback listen address
is not implemented as a default. Binding a non-loopback address logs a warning.

Rules implemented (requirement numbers from revision 6):
  4.9   loss is logged and handled within one cycle according to the policy
  4.10  nothing is buffered while a link is down. ``send`` returns False
  4.11  a send that exceeds the send timeout counts as loss of that link
  4.12  TCP_NODELAY on every accepted and connected socket
  4.14  P: inbound bytes are read only to be discarded and counted
  4.15  listen role: exactly one peer, extra peers closed at once
  5.12  only loss of A under ``exit`` may end the run (``ConnectionAExitRequested``).
        Connection P never raises for a link event, whatever its policy

Not decided here: the freshness behaviour while a link is down (D6). The loop
and selector own that and still refuse to guess.

Choices the spec leaves open (see the task report): the retry interval is
counted in cycles, a loss that arrives in the same read as data is reported one
cycle later so the data is not lost, an initial failure to connect is not a
"loss", and the P inbound warning is logged once per TCP session.
"""

from __future__ import annotations

import ipaddress
import logging
import math
import select
import socket
from dataclasses import dataclass
from enum import Enum
from typing import Any, List, Optional, Sequence, Tuple

from .framing import FrameEvent, LineFramer
from .loop import ConnectionA, ConnectionP
from .protocol import ProtocolError, decode_proposal, decode_telemetry

log = logging.getLogger("simulator.transport")

_CHUNK_BYTES = 4096
_MAX_READS_PER_POLL = 256  # bounds the work one poll does if a peer floods the link


class Role(Enum):
    LISTEN = "listen"
    CONNECT = "connect"


class OnDisconnect(Enum):
    RECONNECT = "reconnect"
    EXIT = "exit"  # Connection A only
    NONE = "none"  # Connection P only


class ConnectionAExitRequested(RuntimeError):
    """Connection A was lost and its policy is ``exit`` (requirement 4.9.a, 5.12.b).

    Raised from ``TcpConnectionA.receive``. The caller ends the run with a
    non-zero status. Connection P never raises this.
    """


def _int(value: Any, name: str, minimum: int, maximum: Optional[int] = None) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        raise ValueError(f"{name} must be an integer")
    if value < minimum or (maximum is not None and value > maximum):
        raise ValueError(f"{name} is out of range")
    return value


def _enum(enum_type: Any, value: Any, name: str) -> Any:
    try:
        return enum_type(value)
    except ValueError:
        raise ValueError(f"{name} is not one of {[m.value for m in enum_type]}") from None


def _validate_common(cfg: Any) -> None:
    object.__setattr__(cfg, "role", _enum(Role, cfg.role, "role"))
    if not isinstance(cfg.host, str) or not cfg.host:
        raise ValueError("host must be a non-empty string")
    _int(cfg.port, "port", 0, 65535)
    if cfg.role is Role.CONNECT and cfg.port == 0:
        raise ValueError("port must be set for the connect role")
    timeout = cfg.send_timeout
    if isinstance(timeout, bool) or not isinstance(timeout, (int, float)) or not math.isfinite(timeout) or timeout <= 0:
        raise ValueError("send_timeout must be a positive number of seconds")
    object.__setattr__(cfg, "send_timeout", float(timeout))
    _int(cfg.retry_interval_cycles, "retry_interval_cycles", 1)


@dataclass(frozen=True)
class ConnectionAConfig:
    """Connection A settings. No defaults. ``on_disconnect``: reconnect or exit."""

    role: Role
    host: str
    port: int
    send_timeout: float
    retry_interval_cycles: int
    max_line_bytes: int
    on_disconnect: OnDisconnect

    def __post_init__(self) -> None:
        _validate_common(self)
        _int(self.max_line_bytes, "max_line_bytes", 1)
        policy = _enum(OnDisconnect, self.on_disconnect, "on_disconnect")
        if policy is OnDisconnect.NONE:
            raise ValueError("on_disconnect must be 'reconnect' or 'exit' for Connection A")
        object.__setattr__(self, "on_disconnect", policy)


@dataclass(frozen=True)
class ConnectionPConfig:
    """Connection P settings. ``on_disconnect``: reconnect (spec default) or none.

    ``exit`` is refused: losing Connection P must never end the run (4.9.b, 5.12).
    """

    role: Role
    host: str
    port: int
    send_timeout: float
    retry_interval_cycles: int
    on_disconnect: OnDisconnect = OnDisconnect.RECONNECT

    def __post_init__(self) -> None:
        _validate_common(self)
        policy = _enum(OnDisconnect, self.on_disconnect, "on_disconnect")
        if policy is OnDisconnect.EXIT:
            raise ValueError("on_disconnect 'exit' is not accepted for Connection P")
        object.__setattr__(self, "on_disconnect", policy)


def is_loopback_host(host: str) -> bool:
    if host == "localhost":
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


class _Endpoint:
    """One TCP endpoint: listen or connect, one peer, loss handling, clean close."""

    def __init__(self, label: str, config: Any) -> None:
        self._label = label
        self._cfg = config
        self._listener: Optional[socket.socket] = None
        self._sock: Optional[socket.socket] = None
        self._tick = 0
        self._next_attempt = 0
        self._deferred_loss = False
        self._given_up = False
        self._opened = False
        self._closed = False
        self._bound_port: Optional[int] = None
        self.connections_established = 0
        self.losses = 0
        self.rejected_peers = 0

    # ------------------------------------------------------------ lifecycle

    @property
    def bound_port(self) -> Optional[int]:
        """The listening port (useful when the caller asked for port 0). None when connecting."""
        return self._bound_port

    def is_connected(self) -> bool:
        return self._sock is not None

    def watch_sockets(self) -> List[socket.socket]:
        """Sockets a driver may pass to select() to wait for activity."""
        return [s for s in (self._listener, self._sock) if s is not None]

    def open(self) -> None:
        if self._closed:
            raise RuntimeError(f"{self._label} is closed")
        if self._opened:
            return
        self._opened = True
        if self._cfg.role is Role.LISTEN:
            if not is_loopback_host(self._cfg.host):
                log.warning("%s listens on non-loopback address %s", self._label, self._cfg.host)
            listener = socket.create_server((self._cfg.host, self._cfg.port))
            listener.setblocking(False)
            self._listener = listener
            self._bound_port = listener.getsockname()[1]

    def close(self) -> None:
        self._closed = True
        for name in ("_sock", "_listener"):
            sock = getattr(self, name)
            setattr(self, name, None)
            if sock is not None:
                try:
                    sock.close()
                except OSError:
                    pass

    def __enter__(self) -> "_Endpoint":
        self.open()
        return self

    def __exit__(self, *exc: Any) -> None:
        self.close()

    # --------------------------------------------------------------- polling

    def _usable(self) -> bool:
        return self._opened and not self._closed

    def _poll(self) -> None:
        """Handle a pending loss, then accept or connect if due."""
        if not self._usable():
            return
        if self._deferred_loss:
            self._apply_loss()
        if self._given_up:
            return
        if self._cfg.role is Role.LISTEN:
            self._service_listener()
        elif self._sock is None and self._tick >= self._next_attempt:
            self._attempt_connect()

    def _adopt(self, sock: socket.socket, peer: Any) -> None:
        try:
            sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            sock.settimeout(self._cfg.send_timeout)
        except OSError:
            sock.close()
            return
        self._sock = sock
        self._deferred_loss = False
        self._on_session_start()
        self.connections_established += 1
        log.info("%s connected to %s", self._label, peer)

    def _attempt_connect(self) -> None:
        self._next_attempt = self._tick + self._cfg.retry_interval_cycles
        try:
            sock = socket.create_connection((self._cfg.host, self._cfg.port), timeout=self._cfg.send_timeout)
        except OSError as exc:
            log.info("%s connect attempt failed: %s", self._label, exc)
            return
        self._adopt(sock, (self._cfg.host, self._cfg.port))

    def _service_listener(self) -> None:
        listener = self._listener
        for _ in range(_MAX_READS_PER_POLL):
            if listener is None:
                return
            try:
                ready, _, _ = select.select([listener], [], [], 0)
                if not ready:
                    return
                peer_sock, peer = listener.accept()
            except (BlockingIOError, InterruptedError):
                return
            except (OSError, ValueError):
                return
            if self._sock is None:
                self._adopt(peer_sock, peer)
            else:
                self.rejected_peers += 1
                log.warning("%s rejected an additional peer %s (single peer only)", self._label, peer)
                peer_sock.close()

    def _read_chunks(self) -> Tuple[List[bytes], bool]:
        """Read what is available now. Returns (chunks, link_lost)."""
        sock = self._sock
        chunks: List[bytes] = []
        for _ in range(_MAX_READS_PER_POLL):
            if sock is None:
                break
            try:
                ready, _, _ = select.select([sock], [], [], 0)
                if not ready:
                    break
                data = sock.recv(_CHUNK_BYTES)
            except (BlockingIOError, InterruptedError):
                break
            except (OSError, ValueError):
                return chunks, True
            if not data:
                return chunks, True
            chunks.append(data)
        return chunks, False

    def _after_read(self, got_data: bool, lost: bool) -> None:
        if not lost:
            return
        if got_data:
            self._deferred_loss = True  # report the loss next cycle so this cycle's data is not discarded
        else:
            self._apply_loss()

    def _apply_loss(self) -> None:
        self._deferred_loss = False
        sock, self._sock = self._sock, None
        if sock is not None:
            try:
                sock.close()
            except OSError:
                pass
        self._on_session_end()
        self.losses += 1
        policy = self._cfg.on_disconnect
        log.warning("%s lost its peer (policy %s)", self._label, policy.value)
        if policy is OnDisconnect.EXIT:
            raise ConnectionAExitRequested(f"{self._label} lost its peer and on_disconnect is exit")
        if policy is OnDisconnect.NONE:
            self._given_up = True
            listener, self._listener = self._listener, None
            if listener is not None:
                listener.close()
            return
        self._next_attempt = self._tick + self._cfg.retry_interval_cycles

    def _send_line(self, line: bytes) -> bool:
        sock = self._sock
        if sock is None or self._closed:
            return False
        try:
            sock.sendall(line)
        except (OSError, ValueError) as exc:  # includes the send timeout (4.11)
            log.warning("%s send failed: %s", self._label, exc)
            self._sock = None
            try:
                sock.close()
            except OSError:
                pass
            self._deferred_loss = True  # the policy runs at the next poll
            return False
        return True

    # hooks
    def _on_session_start(self) -> None:
        pass

    def _on_session_end(self) -> None:
        pass


class TcpConnectionA(_Endpoint, ConnectionA):
    """Arm link: framed approved Commands in, Telemetry out."""

    def __init__(self, config: ConnectionAConfig) -> None:
        if not isinstance(config, ConnectionAConfig):
            raise ValueError("config must be a ConnectionAConfig")
        _Endpoint.__init__(self, "connection A", config)
        self._framer = LineFramer(config.max_line_bytes)

    def _on_session_start(self) -> None:
        self._framer = LineFramer(self._cfg.max_line_bytes)

    def _on_session_end(self) -> None:
        self._framer = LineFramer(self._cfg.max_line_bytes)  # a partial line never joins the next session

    def receive(self) -> Sequence[FrameEvent]:
        """Poll once. Call once per cycle. May raise ConnectionAExitRequested."""
        self._tick += 1
        self._poll()
        events: List[FrameEvent] = []
        if self._sock is not None:
            chunks, lost = self._read_chunks()
            for chunk in chunks:
                events += self._framer.feed(chunk)
            self._after_read(bool(chunks), lost)
        return events

    def send(self, line: bytes) -> bool:
        """Send one Telemetry line. Nothing else is allowed on Connection A."""
        _require_line(line)
        try:
            decode_telemetry(line[:-1])
        except ProtocolError:
            raise ValueError("only telemetry lines may be sent on Connection A") from None
        return self._send_line(line)


class TcpConnectionP(_Endpoint, ConnectionP):
    """Proposal link: send-only. Inbound bytes are drained, counted and discarded.

    Never raises for a link event, under any policy (requirement 5.12). The
    loop has no per-cycle hook for P, so the driver calls ``service()`` once per
    cycle. ``send`` also polls, but only ``service`` advances the retry counter.
    """

    def __init__(self, config: ConnectionPConfig) -> None:
        if not isinstance(config, ConnectionPConfig):
            raise ValueError("config must be a ConnectionPConfig")
        _Endpoint.__init__(self, "connection P", config)
        self.inbound_bytes_discarded = 0
        self._inbound_warned = False

    def _on_session_start(self) -> None:
        self._inbound_warned = False

    def service(self) -> None:
        """Once per cycle: accept or reconnect if due, drain inbound bytes, detect loss."""
        self._tick += 1
        self._housekeep()

    def _housekeep(self) -> None:
        self._poll()
        if self._sock is None:
            return
        chunks, lost = self._read_chunks()
        for chunk in chunks:
            self.inbound_bytes_discarded += len(chunk)
            if not self._inbound_warned:
                self._inbound_warned = True
                log.warning("%s received inbound data, which is discarded", self._label)
        self._after_read(bool(chunks), lost)

    def send(self, line: bytes) -> bool:
        """Send one Proposal line. Nothing else is allowed on Connection P."""
        _require_line(line)
        try:
            decode_proposal(line[:-1])
        except ProtocolError:
            raise ValueError("only proposal lines may be sent on Connection P") from None
        self._housekeep()
        return self._send_line(line)


def _require_line(line: bytes) -> None:
    if not isinstance(line, (bytes, bytearray)) or not line.endswith(b"\n") or line.count(b"\n") != 1:
        raise ValueError("a line must be bytes ending in exactly one newline")
