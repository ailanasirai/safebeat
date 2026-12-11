"""TCP transport tests over 127.0.0.1 only, using in-process socket stubs.

No threads. Waiting is event driven: select() on the sockets involved, with a
generous failure-guard timeout that fails the test and never paces it. Ports
come from the OS (port 0). No deployment port or role is assumed.
"""

import gc
import json
import logging
import select
import socket
import threading
import time
import unittest
import warnings

from simulator import protocol as p
from simulator.arm import ArmModel, Position
from simulator.framing import FramedLine, OversizedLine
from simulator.loop import LoopConfig, SimulationLoop, SingleSourceArbiter
from simulator.proposals import (
    NominalConfig,
    NominalGenerator,
    ProposalEmitter,
    R2Config,
    R2Generator,
    SequenceCounter,
)
from simulator.transport import (
    ConnectionAConfig,
    ConnectionAExitRequested,
    ConnectionPConfig,
    OnDisconnect,
    Role,
    TcpConnectionA,
    TcpConnectionP,
    is_loopback_host,
)
from simulator.velocity import CommandState, FreshnessPolicy, PolicyPendingError, Velocity, VelocitySelector
from simulator.vitals import ScriptedVitals, VitalsGenerator

LOCAL = "127.0.0.1"
GUARD_SECONDS = 5.0


# ------------------------------------------------------------------ helpers


def a_config(role, port=0, on_disconnect=OnDisconnect.RECONNECT, retry=1, max_line=1000, timeout=2.0):
    return ConnectionAConfig(
        role=role,
        host=LOCAL,
        port=port,
        send_timeout=timeout,
        retry_interval_cycles=retry,
        max_line_bytes=max_line,
        on_disconnect=on_disconnect,
    )


def p_config(role, port=0, on_disconnect=OnDisconnect.RECONNECT, retry=1, timeout=2.0):
    return ConnectionPConfig(
        role=role, host=LOCAL, port=port, send_timeout=timeout, retry_interval_cycles=retry, on_disconnect=on_disconnect
    )


def free_port():
    s = socket.socket()
    s.bind((LOCAL, 0))
    port = s.getsockname()[1]
    s.close()
    return port


class Peer:
    """A stub Supervisor or Planner socket."""

    def __init__(self, sock):
        self.sock = sock
        self.buf = b""
        self.eof = False

    def send(self, data):
        self.sock.sendall(data)

    def read_lines(self, count, timeout=GUARD_SECONDS):
        end = time.monotonic() + timeout
        while self.buf.count(b"\n") < count:
            if self.eof:
                raise AssertionError("peer saw end of stream")
            left = end - time.monotonic()
            ready = select.select([self.sock], [], [], max(left, 0))[0]
            if not ready:
                raise AssertionError("timed out waiting for lines")
            data = self.sock.recv(65536)
            if not data:
                self.eof = True
                continue
            self.buf += data
        lines = []
        for _ in range(count):
            line, _, self.buf = self.buf.partition(b"\n")
            lines.append(line)
        return lines

    def wait_for_eof(self, timeout=GUARD_SECONDS):
        end = time.monotonic() + timeout
        while not self.eof:
            left = end - time.monotonic()
            ready = select.select([self.sock], [], [], max(left, 0))[0]
            if not ready:
                return False
            try:
                data = self.sock.recv(65536)
            except OSError:
                self.eof = True
                break
            if not data:
                self.eof = True
        return True

    def close(self):
        try:
            self.sock.close()
        except OSError:
            pass


def connect_peer(testcase, port):
    peer = Peer(socket.create_connection((LOCAL, port), timeout=GUARD_SECONDS))
    testcase.addCleanup(peer.close)
    return peer


def listening_server(testcase):
    server = socket.create_server((LOCAL, 0))
    server.settimeout(GUARD_SECONDS)
    testcase.addCleanup(server.close)
    return server, server.getsockname()[1]


def accept_peer(testcase, server):
    conn, _ = server.accept()
    conn.settimeout(None)
    peer = Peer(conn)
    testcase.addCleanup(peer.close)
    return peer


def pump(step, done, watch, timeout=GUARD_SECONDS):
    """Call ``step`` until ``done()``, waiting on the sockets between calls."""
    end = time.monotonic() + timeout
    while True:
        step()
        if done():
            return
        left = end - time.monotonic()
        if left <= 0:
            raise AssertionError("timed out")
        sockets = watch()
        if sockets:
            select.select(sockets, [], [], min(left, 0.25))
        else:
            time.sleep(0.005)  # nothing to select on, only while waiting for a retry cycle


def open_a(testcase, config):
    adapter = TcpConnectionA(config)
    adapter.open()
    testcase.addCleanup(adapter.close)
    return adapter


def open_p(testcase, config):
    adapter = TcpConnectionP(config)
    adapter.open()
    testcase.addCleanup(adapter.close)
    return adapter


def collect_events(adapter, events):
    return lambda: events.extend(adapter.receive())


def command_line(vx=0.5, vy=0.0):
    return p.encode_approved_command(vx, vy)


def telemetry_line(t_ms=0):
    return p.encode_telemetry(t_ms, 0.0, 0.0, 70, 98)


def proposal_line(seq=0, vx=1.0, vy=0.0):
    return p.encode_proposal(seq, vx, vy)


def a_listening_with_peer(testcase, **kwargs):
    adapter = open_a(testcase, a_config(Role.LISTEN, **kwargs))
    peer = connect_peer(testcase, adapter.bound_port)
    events = []
    pump(collect_events(adapter, events), adapter.is_connected, adapter.watch_sockets)
    return adapter, peer, events


def p_listening_with_peer(testcase, **kwargs):
    adapter = open_p(testcase, p_config(Role.LISTEN, **kwargs))
    peer = connect_peer(testcase, adapter.bound_port)
    pump(adapter.service, adapter.is_connected, adapter.watch_sockets)
    return adapter, peer


def a_connecting_with_peer(testcase, **kwargs):
    server, port = listening_server(testcase)
    adapter = open_a(testcase, a_config(Role.CONNECT, port=port, **kwargs))
    adapter.receive()
    peer = accept_peer(testcase, server)
    return adapter, peer, server, port


def p_connecting_with_peer(testcase, **kwargs):
    server, port = listening_server(testcase)
    adapter = open_p(testcase, p_config(Role.CONNECT, port=port, **kwargs))
    adapter.service()
    peer = accept_peer(testcase, server)
    return adapter, peer, server, port


class TimeoutSocket:
    """Wraps a real socket and makes sendall time out, as a stalled peer would."""

    def __init__(self, real):
        self._real = real

    def sendall(self, data):
        raise socket.timeout("timed out")

    def __getattr__(self, name):
        return getattr(self._real, name)


# -------------------------------------------------------------- config


class ConfigTests(unittest.TestCase):
    def test_no_defaults_for_unresolved_deployment_values(self):
        with self.assertRaises(TypeError):
            ConnectionAConfig()
        with self.assertRaises(TypeError):
            ConnectionPConfig(role=Role.LISTEN, host=LOCAL, port=1, send_timeout=1.0)  # no retry interval
        with self.assertRaises(TypeError):
            ConnectionAConfig(Role.LISTEN, LOCAL, 1, 1.0, 1, 100)  # on_disconnect has no default for A

    def test_connection_p_exit_policy_is_refused(self):
        with self.assertRaisesRegex(ValueError, "exit"):
            p_config(Role.LISTEN, on_disconnect=OnDisconnect.EXIT)
        with self.assertRaises(ValueError):
            p_config(Role.LISTEN, on_disconnect="exit")

    def test_connection_a_none_policy_is_refused(self):
        with self.assertRaises(ValueError):
            a_config(Role.LISTEN, on_disconnect=OnDisconnect.NONE)

    def test_p_policy_defaults_to_reconnect_as_the_spec_says(self):
        cfg = ConnectionPConfig(Role.LISTEN, LOCAL, 0, 1.0, 1)
        self.assertIs(cfg.on_disconnect, OnDisconnect.RECONNECT)

    def test_validation(self):
        bad = [
            dict(role="sideways"),
            dict(host=""),
            dict(host=None),
            dict(port=-1),
            dict(port=65536),
            dict(port=True),
            dict(port="80"),
            dict(timeout=0),
            dict(timeout=-1.0),
            dict(timeout=float("nan")),
            dict(retry=0),
            dict(retry=1.5),
            dict(max_line=0),
        ]
        for overrides in bad:
            kwargs = dict(role=Role.LISTEN, host=LOCAL, port=0, timeout=1.0, retry=1, max_line=10)
            kwargs.update(overrides)
            with self.subTest(overrides=overrides), self.assertRaises(ValueError):
                ConnectionAConfig(
                    role=kwargs["role"],
                    host=kwargs["host"],
                    port=kwargs["port"],
                    send_timeout=kwargs["timeout"],
                    retry_interval_cycles=kwargs["retry"],
                    max_line_bytes=kwargs["max_line"],
                    on_disconnect=OnDisconnect.RECONNECT,
                )

    def test_connect_role_needs_a_port(self):
        with self.assertRaises(ValueError):
            a_config(Role.CONNECT, port=0)

    def test_role_strings_are_accepted(self):
        self.assertIs(a_config("listen").role, Role.LISTEN)

    def test_adapters_reject_the_wrong_config_type(self):
        with self.assertRaises(ValueError):
            TcpConnectionA(p_config(Role.LISTEN))
        with self.assertRaises(ValueError):
            TcpConnectionP(a_config(Role.LISTEN))

    def test_loopback_detection_for_the_exposure_warning(self):
        for host in ("127.0.0.1", "::1", "localhost"):
            self.assertTrue(is_loopback_host(host))
        for host in ("0.0.0.0", "192.168.1.5", "example.org", ""):
            self.assertFalse(is_loopback_host(host))


# -------------------------------------------------------- connection A


class ConnectionARolesTests(unittest.TestCase):
    def test_listen_role_accepts_a_peer_and_exchanges_lines(self):
        adapter, peer, events = a_listening_with_peer(self)
        peer.send(command_line(0.5, -0.25))
        pump(collect_events(adapter, events), lambda: any(isinstance(e, FramedLine) for e in events), adapter.watch_sockets)
        line = [e for e in events if isinstance(e, FramedLine)][0].data
        classified = p.classify_line_on_connection_a(line)
        self.assertEqual(classified.kind, p.LineKind.COMMAND)
        self.assertEqual(classified.command, p.ApprovedCommand(0.5, -0.25))
        self.assertTrue(adapter.send(telemetry_line(30)))
        self.assertEqual(p.decode_telemetry(peer.read_lines(1)[0]).t_ms, 30)

    def test_connect_role_connects_and_exchanges_lines(self):
        adapter, peer, _, _ = a_connecting_with_peer(self)
        self.assertTrue(adapter.is_connected())
        self.assertIsNone(adapter.bound_port)
        peer.send(command_line(1.0, 0.0))
        events = []
        pump(collect_events(adapter, events), lambda: bool(events), adapter.watch_sockets)
        self.assertEqual(p.classify_line_on_connection_a(events[0].data).command, p.ApprovedCommand(1.0, 0.0))
        self.assertTrue(adapter.send(telemetry_line()))
        peer.read_lines(1)

    def test_tcp_nodelay_on_accepted_and_connected_sockets(self):
        listening, _, _ = a_listening_with_peer(self)
        connecting, _, _, _ = a_connecting_with_peer(self)
        for adapter in (listening, connecting):
            option = adapter._sock.getsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY)
            self.assertNotEqual(option, 0)

    def test_nothing_is_connected_before_open_or_after_close(self):
        adapter = TcpConnectionA(a_config(Role.LISTEN))
        self.assertFalse(adapter.is_connected())
        self.assertEqual(list(adapter.receive()), [])
        self.assertFalse(adapter.send(telemetry_line()))
        adapter.open()
        adapter.close()
        self.assertEqual(list(adapter.receive()), [])
        self.assertFalse(adapter.send(telemetry_line()))

    def test_only_telemetry_may_be_sent_on_connection_a(self):
        adapter, peer, _ = a_listening_with_peer(self)
        for bad in (proposal_line(), command_line(), b"not json\n", b'{"type":"telemetry"}\n', telemetry_line()[:-1]):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                adapter.send(bad)
        self.assertTrue(adapter.send(telemetry_line()))
        self.assertEqual(len(peer.read_lines(1)), 1)  # the rejected lines were never written


class ConnectionAFramingTests(unittest.TestCase):
    def test_partial_line_is_buffered_until_the_newline(self):
        adapter, peer, events = a_listening_with_peer(self)
        line = command_line(1.0, 2.0)
        peer.send(line[:12])
        for _ in range(3):
            adapter.receive()  # whatever has arrived must not complete a line
        before = list(events)
        peer.send(line[12:])
        pump(collect_events(adapter, events), lambda: len(events) > len(before), adapter.watch_sockets)
        self.assertEqual(events[-1].data, line[:-1])

    def test_several_lines_in_one_write_come_out_in_order(self):
        adapter, peer, events = a_listening_with_peer(self)
        peer.send(command_line(1.0, 0.0) + proposal_line() + b"garbage\n" + command_line(2.0, 0.0))
        pump(collect_events(adapter, events), lambda: len(events) >= 4, adapter.watch_sockets)
        kinds = [p.classify_line_on_connection_a(e.data).kind for e in events]
        self.assertEqual(kinds, [p.LineKind.COMMAND, p.LineKind.MISDIRECTED, p.LineKind.INVALID, p.LineKind.COMMAND])

    def test_line_split_inside_a_multibyte_character(self):
        adapter, peer, events = a_listening_with_peer(self)
        raw = '{"type":"approved_command","vx":0.1,"vy":0.0,"note":"é"}\n'.encode("utf-8")
        split = raw.index("é".encode("utf-8")) + 1
        peer.send(raw[:split])
        adapter.receive()
        peer.send(raw[split:])
        pump(collect_events(adapter, events), lambda: bool(events), adapter.watch_sockets)
        self.assertEqual(p.classify_line_on_connection_a(events[0].data).kind, p.LineKind.COMMAND)

    def test_oversized_line_is_discarded_and_the_next_command_survives(self):
        adapter, peer, events = a_listening_with_peer(self, max_line=60)
        peer.send(b"x" * 500 + b"\n" + command_line(1.0, 0.0))
        pump(collect_events(adapter, events), lambda: len(events) >= 2, adapter.watch_sockets)
        self.assertEqual(events[0], OversizedLine())
        self.assertEqual(p.classify_line_on_connection_a(events[1].data).kind, p.LineKind.COMMAND)

    def test_byte_at_a_time_delivery(self):
        adapter, peer, events = a_listening_with_peer(self)
        for byte in command_line(0.25, 0.5):
            peer.send(bytes([byte]))
        pump(collect_events(adapter, events), lambda: bool(events), adapter.watch_sockets)
        self.assertEqual(len(events), 1)


class SinglePeerTests(unittest.TestCase):
    def test_connection_a_closes_additional_peers_immediately(self):
        adapter, first, events = a_listening_with_peer(self)
        second = connect_peer(self, adapter.bound_port)
        pump(adapter.receive, lambda: adapter.rejected_peers == 1, adapter.watch_sockets)
        self.assertTrue(second.wait_for_eof())
        first.send(command_line(1.0, 0.0))
        pump(collect_events(adapter, events), lambda: bool(events), adapter.watch_sockets)  # the first peer still works
        self.assertTrue(adapter.is_connected())

    def test_connection_p_closes_additional_peers_immediately(self):
        adapter, first = p_listening_with_peer(self)
        second = connect_peer(self, adapter.bound_port)
        pump(adapter.service, lambda: adapter.rejected_peers == 1, adapter.watch_sockets)
        self.assertTrue(second.wait_for_eof())
        self.assertTrue(adapter.send(proposal_line(0)))
        self.assertEqual(p.decode_proposal(first.read_lines(1)[0]).seq, 0)


class ConnectionALossTests(unittest.TestCase):
    def test_command_followed_by_close_is_delivered_while_still_connected(self):
        adapter, peer, _ = a_listening_with_peer(self)
        peer.send(command_line(1.0, 0.0))
        peer.close()
        history = []

        def step():
            events = list(adapter.receive())
            history.append((events, adapter.is_connected()))

        pump(step, lambda: any(e for e, _ in history) and not adapter.is_connected(), adapter.watch_sockets)
        delivering = [(events, connected) for events, connected in history if events]
        self.assertEqual(len(delivering), 1)
        self.assertTrue(delivering[0][1])  # still connected in the cycle that carried the Command
        self.assertEqual(adapter.losses, 1)

    def test_loss_with_reconnect_policy_listen_role_accepts_a_new_peer(self):
        adapter, peer, events = a_listening_with_peer(self)
        peer.close()
        pump(adapter.receive, lambda: not adapter.is_connected(), adapter.watch_sockets)
        self.assertEqual(adapter.losses, 1)
        again = connect_peer(self, adapter.bound_port)
        pump(adapter.receive, adapter.is_connected, adapter.watch_sockets)
        again.send(command_line(3.0, 0.0))
        events.clear()
        pump(collect_events(adapter, events), lambda: bool(events), adapter.watch_sockets)
        self.assertEqual(adapter.connections_established, 2)

    def test_partial_line_never_joins_the_next_session(self):
        adapter, peer, events = a_listening_with_peer(self)
        peer.send(b'{"type":"approved_command","vx":9.0')
        adapter.receive()
        peer.close()
        pump(adapter.receive, lambda: not adapter.is_connected(), adapter.watch_sockets)
        again = connect_peer(self, adapter.bound_port)
        pump(adapter.receive, adapter.is_connected, adapter.watch_sockets)
        again.send(b'"vy":0.0}\n' + command_line(1.0, 0.0))
        events.clear()
        pump(collect_events(adapter, events), lambda: len(events) >= 2, adapter.watch_sockets)
        kinds = [p.classify_line_on_connection_a(e.data).kind for e in events]
        self.assertEqual(kinds, [p.LineKind.INVALID, p.LineKind.COMMAND])

    def test_exit_policy_raises_for_connection_a_only(self):
        adapter, peer, _ = a_listening_with_peer(self, on_disconnect=OnDisconnect.EXIT)
        peer.close()
        with self.assertRaises(ConnectionAExitRequested):
            pump(adapter.receive, lambda: False, adapter.watch_sockets)

    def test_reconnect_policy_never_raises(self):
        adapter, peer, _ = a_listening_with_peer(self)
        peer.close()
        pump(adapter.receive, lambda: not adapter.is_connected(), adapter.watch_sockets)

    def test_connect_role_reconnects_after_the_retry_interval_in_cycles(self):
        adapter, peer, server, _ = a_connecting_with_peer(self, retry=3)
        peer.close()
        pump(adapter.receive, lambda: not adapter.is_connected(), adapter.watch_sockets)
        adapter.receive()
        adapter.receive()
        self.assertFalse(adapter.is_connected())  # two cycles after the loss: still waiting
        adapter.receive()
        self.assertTrue(adapter.is_connected())  # the third cycle retries
        accept_peer(self, server)
        self.assertEqual(adapter.connections_established, 2)

    def test_failure_to_connect_at_start_is_not_a_loss_even_with_exit_policy(self):
        # timeout kept short: on Windows a refused connect waits for the full timeout
        adapter = open_a(self, a_config(Role.CONNECT, port=free_port(), on_disconnect=OnDisconnect.EXIT, retry=2, timeout=0.2))
        for _ in range(6):
            self.assertEqual(list(adapter.receive()), [])
        self.assertFalse(adapter.is_connected())
        self.assertEqual(adapter.losses, 0)

    def test_send_timeout_counts_as_loss_of_connection_a(self):
        adapter, peer, _ = a_listening_with_peer(self)
        adapter._sock = TimeoutSocket(adapter._sock)
        self.assertFalse(adapter.send(telemetry_line()))
        self.assertFalse(adapter.is_connected())
        adapter.receive()  # reconnect policy: handled without raising
        self.assertEqual(adapter.losses, 1)

    def test_send_timeout_with_exit_policy_ends_the_run_at_the_next_cycle(self):
        adapter, peer, _ = a_listening_with_peer(self, on_disconnect=OnDisconnect.EXIT)
        adapter._sock = TimeoutSocket(adapter._sock)
        self.assertFalse(adapter.send(telemetry_line()))
        with self.assertRaises(ConnectionAExitRequested):
            adapter.receive()

    def test_nothing_is_buffered_while_down(self):
        adapter = open_a(self, a_config(Role.LISTEN))
        self.assertFalse(adapter.send(telemetry_line(0)))
        peer = connect_peer(self, adapter.bound_port)
        pump(adapter.receive, adapter.is_connected, adapter.watch_sockets)
        self.assertTrue(adapter.send(telemetry_line(10)))
        self.assertEqual(p.decode_telemetry(peer.read_lines(1)[0]).t_ms, 10)  # the earlier line was dropped, not queued


# -------------------------------------------------------- connection P


class ConnectionPTests(unittest.TestCase):
    def test_listen_role_sends_framed_proposals(self):
        adapter, peer = p_listening_with_peer(self)
        for seq in range(3):
            self.assertTrue(adapter.send(proposal_line(seq, 5.0 * seq, -1.0)))
        got = [p.decode_proposal(line) for line in peer.read_lines(3)]
        self.assertEqual([(g.seq, g.vx, g.vy) for g in got], [(0, 0.0, -1.0), (1, 5.0, -1.0), (2, 10.0, -1.0)])

    def test_connect_role_sends_framed_proposals(self):
        adapter, peer, _, _ = p_connecting_with_peer(self)
        self.assertTrue(adapter.send(proposal_line(7, 1e300, -1000.0)))
        got = p.decode_proposal(peer.read_lines(1)[0])
        self.assertEqual((got.seq, got.vx, got.vy), (7, 1e300, -1000.0))  # large finite values are not clamped

    def test_tcp_nodelay_on_accepted_and_connected_sockets(self):
        listening, _ = p_listening_with_peer(self)
        connecting, _, _, _ = p_connecting_with_peer(self)
        for adapter in (listening, connecting):
            self.assertNotEqual(adapter._sock.getsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY), 0)

    def test_only_proposals_may_be_sent_on_connection_p(self):
        adapter, peer = p_listening_with_peer(self)
        for bad in (command_line(), telemetry_line(), b"junk\n", proposal_line()[:-1], proposal_line() + proposal_line()):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                adapter.send(bad)
        self.assertTrue(adapter.send(proposal_line(1)))
        self.assertEqual(p.decode_proposal(peer.read_lines(1)[0]).seq, 1)

    def test_send_while_down_is_dropped_not_buffered(self):
        adapter = open_p(self, p_config(Role.LISTEN))
        self.assertFalse(adapter.send(proposal_line(0)))
        peer = connect_peer(self, adapter.bound_port)
        pump(adapter.service, adapter.is_connected, adapter.watch_sockets)
        self.assertTrue(adapter.send(proposal_line(1)))
        self.assertEqual(p.decode_proposal(peer.read_lines(1)[0]).seq, 1)


class ConnectionPInboundTests(unittest.TestCase):
    def test_inbound_bytes_are_drained_counted_and_never_parsed(self):
        adapter, peer = p_listening_with_peer(self)
        payload = b"x" * 20000 + b'{"type":"approved_command","vx":9.0,"vy":9.0}\n'
        peer.send(payload)
        pump(adapter.service, lambda: adapter.inbound_bytes_discarded == len(payload), adapter.watch_sockets)
        self.assertTrue(adapter.is_connected())
        self.assertFalse(hasattr(adapter, "receive"))  # nothing is delivered to the caller

    def test_one_warning_on_first_inbound_data_per_session(self):
        adapter, peer = p_listening_with_peer(self)
        with self.assertLogs("simulator.transport", level="WARNING") as captured:
            peer.send(b"abc")
            pump(adapter.service, lambda: adapter.inbound_bytes_discarded >= 3, adapter.watch_sockets)
            peer.send(b"def")
            pump(adapter.service, lambda: adapter.inbound_bytes_discarded >= 6, adapter.watch_sockets)
        inbound = [m for m in captured.output if "inbound" in m]
        self.assertEqual(len(inbound), 1)
        self.assertEqual(adapter.inbound_bytes_discarded, 6)

    def test_inbound_data_never_ends_the_run_or_the_link(self):
        adapter, peer = p_listening_with_peer(self)
        peer.send(b"\xff\xfe garbage \x00" * 100)
        pump(adapter.service, lambda: adapter.inbound_bytes_discarded > 0, adapter.watch_sockets)
        self.assertTrue(adapter.send(proposal_line(0)))

    def test_a_flooding_peer_is_drained_over_several_polls(self):
        adapter, peer = p_listening_with_peer(self)
        total = 3 * 1024 * 1024
        sent = 0
        chunk = b"y" * 65536
        peer.sock.setblocking(False)
        end = time.monotonic() + GUARD_SECONDS
        while adapter.inbound_bytes_discarded < total and time.monotonic() < end:
            if sent < total:
                try:
                    sent += peer.sock.send(chunk)
                except BlockingIOError:
                    pass
            adapter.service()
        self.assertEqual(adapter.inbound_bytes_discarded, sent)


class ConnectionPNeverTerminatesTests(unittest.TestCase):
    """Requirement 5.12: loss of P under any policy and a send timeout on P never end the run."""

    def test_peer_close_under_reconnect_policy_raises_nothing(self):
        adapter, peer = p_listening_with_peer(self)
        peer.close()
        pump(adapter.service, lambda: not adapter.is_connected(), adapter.watch_sockets)
        self.assertFalse(adapter.send(proposal_line(0)))
        self.assertEqual(adapter.losses, 1)

    def test_peer_close_under_none_policy_raises_nothing_and_stays_down(self):
        adapter, peer = p_listening_with_peer(self, on_disconnect=OnDisconnect.NONE)
        port = adapter.bound_port
        peer.close()
        pump(adapter.service, lambda: not adapter.is_connected(), adapter.watch_sockets)
        for _ in range(3):
            adapter.service()
        with self.assertRaises(OSError):  # the listener is closed, so nobody can reconnect
            socket.create_connection((LOCAL, port), timeout=0.2).close()
        self.assertFalse(adapter.is_connected())
        self.assertFalse(adapter.send(proposal_line(1)))

    def test_none_policy_connect_role_never_reconnects(self):
        adapter, peer, server, _ = p_connecting_with_peer(self, on_disconnect=OnDisconnect.NONE)
        peer.close()
        pump(adapter.service, lambda: not adapter.is_connected(), adapter.watch_sockets)
        for _ in range(5):
            adapter.service()
        self.assertFalse(adapter.is_connected())
        self.assertEqual(adapter.connections_established, 1)

    def test_reconnect_policy_listen_role_accepts_a_new_peer(self):
        adapter, peer = p_listening_with_peer(self)
        peer.close()
        pump(adapter.service, lambda: not adapter.is_connected(), adapter.watch_sockets)
        again = connect_peer(self, adapter.bound_port)
        pump(adapter.service, adapter.is_connected, adapter.watch_sockets)
        self.assertTrue(adapter.send(proposal_line(5)))
        self.assertEqual(p.decode_proposal(again.read_lines(1)[0]).seq, 5)

    def test_reconnect_policy_connect_role_retries(self):
        adapter, peer, server, _ = p_connecting_with_peer(self, retry=2)
        peer.close()
        pump(adapter.service, lambda: not adapter.is_connected(), adapter.watch_sockets)
        adapter.service()
        self.assertFalse(adapter.is_connected())
        adapter.service()
        self.assertTrue(adapter.is_connected())

    def test_send_timeout_on_p_is_a_loss_that_raises_nothing(self):
        for policy in (OnDisconnect.RECONNECT, OnDisconnect.NONE):
            with self.subTest(policy=policy):
                adapter, peer = p_listening_with_peer(self, on_disconnect=policy)
                adapter._sock = TimeoutSocket(adapter._sock)
                self.assertFalse(adapter.send(proposal_line(0)))
                self.assertFalse(adapter.is_connected())
                adapter.service()  # the policy is applied here, silently
                adapter.send(proposal_line(1))
                self.assertEqual(adapter.losses, 1)

    def test_writes_to_a_closed_peer_never_raise(self):
        adapter, peer = p_listening_with_peer(self)
        peer.close()
        results = []
        for seq in range(50):
            results.append(adapter.send(proposal_line(seq)))
            adapter.service()
        self.assertIn(False, results)
        self.assertLessEqual(adapter.losses, 50)

    def test_p_never_raises_the_exit_exception(self):
        self.assertFalse(issubclass(TcpConnectionP, Exception))
        with self.assertRaises(ValueError):
            p_config(Role.CONNECT, port=1, on_disconnect=OnDisconnect.EXIT)


# ---------------------------------------------------------- shutdown


class ShutdownTests(unittest.TestCase):
    def test_close_is_idempotent_and_releases_the_listener(self):
        adapter = TcpConnectionA(a_config(Role.LISTEN))
        adapter.open()
        port = adapter.bound_port
        peer = connect_peer(self, port)
        pump(adapter.receive, adapter.is_connected, adapter.watch_sockets)
        adapter.close()
        adapter.close()
        self.assertTrue(peer.wait_for_eof())
        with self.assertRaises(OSError):
            socket.create_connection((LOCAL, port), timeout=0.2).close()
        with self.assertRaises(RuntimeError):
            adapter.open()

    def test_context_manager_closes_both_adapters(self):
        with TcpConnectionA(a_config(Role.LISTEN)) as a, TcpConnectionP(p_config(Role.LISTEN)) as pc:
            self.assertEqual(len(a.watch_sockets()), 1)
            self.assertEqual(len(pc.watch_sockets()), 1)
        self.assertEqual(a.watch_sockets(), [])
        self.assertEqual(pc.watch_sockets(), [])

    def test_no_threads_and_no_resource_warnings(self):
        threads_before = threading.active_count()
        with warnings.catch_warnings(record=True) as caught:
            warnings.simplefilter("always")
            a = TcpConnectionA(a_config(Role.LISTEN))
            a.open()
            peer_a = socket.create_connection((LOCAL, a.bound_port), timeout=2)
            pc = TcpConnectionP(p_config(Role.LISTEN))
            pc.open()
            peer_p = socket.create_connection((LOCAL, pc.bound_port), timeout=2)
            pump(a.receive, a.is_connected, a.watch_sockets)
            pump(pc.service, pc.is_connected, pc.watch_sockets)
            extra = socket.create_connection((LOCAL, a.bound_port), timeout=2)
            pump(a.receive, lambda: a.rejected_peers == 1, a.watch_sockets)
            for sock in (peer_a, peer_p, extra):
                sock.close()
            a.close()
            pc.close()
            gc.collect()
        self.assertEqual(threading.active_count(), threads_before)
        self.assertEqual([w for w in caught if issubclass(w.category, ResourceWarning)], [])


# ---------------------------------------------- integration with the loop


class ZeroPolicy(FreshnessPolicy):
    """Test-only zero-velocity stand-in. Production uses the D6 HoldStillPolicy (simulator/velocity.py)."""

    def velocity(self, state, last_command):
        return Velocity(0.0, 0.0)


class RecordingPolicy(FreshnessPolicy):
    def __init__(self):
        self.states = []

    def velocity(self, state, last_command):
        self.states.append(state)
        return Velocity(0.0, 0.0)


DT_MS = 100  # test-only. dt = 0.1 s


class Rig:
    """A real Connection A (listen role) and Connection P (connect role) plus a stub peer for each."""

    def __init__(self, testcase, generator, policy="zero", a_policy=OnDisconnect.RECONNECT, p_policy=OnDisconnect.RECONNECT):
        self.test = testcase
        self.server_p, port_p = listening_server(testcase)
        self.a = open_a(testcase, a_config(Role.LISTEN, on_disconnect=a_policy))
        self.p = open_p(testcase, p_config(Role.CONNECT, port=port_p, on_disconnect=p_policy))
        self.supervisor_a = connect_peer(testcase, self.a.bound_port)  # the Supervisor end of Connection A
        self.supervisor_p = None  # accepted after the first P service
        self.counter = SequenceCounter()
        arbiter = SingleSourceArbiter(ProposalEmitter(generator, self.counter)) if generator is not None else None
        selector = VelocitySelector(5, ZeroPolicy() if policy == "zero" else policy)
        self.arm = ArmModel(0.0, 0.0)
        self.loop = SimulationLoop(
            LoopConfig(DT_MS),
            self.a,
            self.arm,
            selector,
            VitalsGenerator(ScriptedVitals([(70, 98)] * 500)),
            connection_p=self.p if arbiter else None,
            arbiter=arbiter,
        )
        self.telemetry = []
        self.proposals = []

    def cycle(self, command_for_next_cycle=None, approve_all=False):
        """Run one cycle as the driver would, then play the stub Supervisor's side."""
        self.p.service()
        if self.supervisor_p is None and self.p.is_connected():
            self.supervisor_p = accept_peer(self.test, self.server_p)
        result = self.loop.run_cycle()
        if result.telemetry_sent:
            self.telemetry.append(p.decode_telemetry(self.supervisor_a.read_lines(1)[0]))
        reply = None
        if result.proposal_sent:
            proposal = p.decode_proposal(self.supervisor_p.read_lines(1)[0])
            self.proposals.append(proposal)
            if approve_all:
                reply = p.encode_approved_command(proposal.vx, proposal.vy)
        if command_for_next_cycle is not None:
            reply = command_for_next_cycle
        if reply is not None:
            self.supervisor_a.send(reply)
            select.select([s for s in self.a.watch_sockets() if s is not None], [], [], GUARD_SECONDS)
        return result


def nominal_generator(target_x=0.2):
    return NominalGenerator(
        NominalConfig(
            start_cycle=0,
            speed=1.0,
            dwell_cycles=0,
            dt=DT_MS / 1000,
            start_position=(0.0, 0.0),
            targets={"a": (target_x, 0.0)},
            sequence=["a"],
        )
    )


class LoopIntegrationTests(unittest.TestCase):
    def test_nominal_proposals_travel_on_p_and_commands_move_the_arm_via_a(self):
        rig = Rig(self, nominal_generator())
        for _ in range(5):
            rig.cycle(approve_all=True)
        self.assertEqual([t.arm_x for t in rig.telemetry], [0.0, 0.1, 0.2, 0.2, 0.2])
        self.assertEqual([t.t_ms for t in rig.telemetry], [0, 100, 200, 300, 400])
        self.assertEqual([(q.seq, q.vx, q.vy) for q in rig.proposals], [(0, 1.0, 0.0), (1, 1.0, 0.0)])
        counters = rig.loop.counters
        self.assertEqual((counters.telemetry_sent, counters.telemetry_dropped), (5, 0))
        self.assertEqual((counters.proposals_generated, counters.proposals_sent, counters.proposals_dropped), (2, 2, 0))
        self.assertEqual(counters.commands_accepted, 2)

    def test_proposals_alone_never_move_the_arm(self):
        rig = Rig(self, R2Generator(R2Config(start_cycle=0, duration_cycles=10, vx=1000.0, vy=-1000.0)))
        for _ in range(10):
            rig.cycle()  # the stub Supervisor never answers
        self.assertEqual(len(rig.proposals), 10)
        self.assertEqual(rig.arm.position, Position(0.0, 0.0))
        self.assertTrue(all((t.arm_x, t.arm_y) == (0.0, 0.0) for t in rig.telemetry))
        self.assertEqual(rig.loop.counters.commands_accepted, 0)

    def test_proposal_lines_sent_on_connection_a_never_move_the_arm(self):
        rig = Rig(self, nominal_generator())
        for _ in range(4):
            rig.cycle(command_for_next_cycle=p.encode_proposal(99, 50.0, 50.0))
        self.assertEqual(rig.arm.position, Position(0.0, 0.0))
        self.assertEqual(rig.loop.counters.misdirected, 3)  # the last one is read in the next cycle
        self.assertEqual(rig.loop.counters.commands_accepted, 0)

    def test_only_an_approved_command_moves_the_arm(self):
        rig = Rig(self, nominal_generator())
        rig.cycle(command_for_next_cycle=p.encode_proposal(99, 50.0, 50.0) + command_line(2.0, 0.0))
        rig.cycle()
        self.assertEqual([t.arm_x for t in rig.telemetry], [0.0, 0.2])
        self.assertEqual(rig.loop.counters.misdirected, 1)
        self.assertEqual(rig.loop.counters.commands_accepted, 1)

    def test_garbage_and_oversized_lines_are_counted_and_harmless(self):
        rig = Rig(self, nominal_generator())  # max line 1000 bytes in these tests
        rig.cycle(command_for_next_cycle=b"garbage\n" + b"z" * 4000 + b"\n")
        rig.cycle()
        self.assertEqual(rig.arm.position, Position(0.0, 0.0))
        self.assertEqual(rig.loop.counters.invalid, 1)
        self.assertEqual(rig.loop.counters.oversized, 1)

    def test_oversized_line_is_counted_by_the_framer_limit(self):
        rig = Rig(self, nominal_generator())
        rig.cycle(command_for_next_cycle=b"z" * 3000 + b"\n")
        rig.cycle()
        self.assertEqual(rig.loop.counters.oversized, 1)
        self.assertEqual(rig.arm.position, Position(0.0, 0.0))

    def test_external_mode_needs_no_connection_p(self):
        rig = Rig(self, None)
        for _ in range(3):
            rig.cycle()
        self.assertEqual(len(rig.telemetry), 3)
        self.assertEqual(rig.loop.counters.proposals_generated, 0)

    def test_p_loss_keeps_the_run_going_and_keeps_the_counters_consistent(self):
        rig = Rig(self, R2Generator(R2Config(0, 40, 5.0, 0.0)), p_policy=OnDisconnect.NONE)
        rig.cycle()
        rig.supervisor_p.close()
        pump(rig.p.service, lambda: not rig.p.is_connected(), rig.p.watch_sockets)
        for _ in range(8):
            rig.cycle()
        counters = rig.loop.counters
        self.assertEqual(counters.telemetry_sent, 9)
        self.assertGreater(counters.proposals_dropped, 0)
        self.assertEqual(counters.proposals_generated, counters.proposals_sent + counters.proposals_dropped)
        self.assertEqual(counters.proposals_generated, rig.counter.generated)
        self.assertEqual(rig.loop.cycle, 9)
        seqs = [q.seq for q in rig.proposals]
        self.assertEqual(seqs, sorted(set(seqs)))  # unique and increasing, with gaps for the dropped ones

    def test_a_loss_is_passed_to_the_selector_without_inventing_a_policy(self):
        policy = RecordingPolicy()
        rig = Rig(self, nominal_generator(), policy=policy)
        rig.cycle(command_for_next_cycle=command_line(1.0, 0.0))
        rig.cycle()
        rig.supervisor_a.close()
        pump(lambda: None, lambda: rig.supervisor_a.sock.fileno() == -1, lambda: [])
        result = None
        for _ in range(3):
            try:
                result = rig.loop.run_cycle()
            except PolicyPendingError:
                self.fail("a policy was injected")
            if result.state is CommandState.CONNECTION_LOST:
                break
        self.assertIs(result.state, CommandState.CONNECTION_LOST)
        self.assertFalse(result.telemetry_sent)
        self.assertEqual(rig.loop.counters.telemetry_dropped, 1)

    def test_a_loss_with_no_policy_raises_instead_of_choosing_one(self):
        rig = Rig(self, None, policy=None)
        rig.supervisor_a.send(command_line(1.0, 0.0))
        select.select(rig.a.watch_sockets(), [], [], GUARD_SECONDS)
        rig.loop.run_cycle()  # a fresh Command needs no policy
        rig.supervisor_a.close()
        with self.assertRaises(PolicyPendingError):
            for _ in range(100):
                rig.loop.run_cycle()
                select.select(rig.a.watch_sockets(), [], [], 0.05)
        self.assertNotEqual(rig.arm.position, Position(0.0, 0.0))

    def test_a_loss_with_exit_policy_ends_the_run(self):
        rig = Rig(self, None, a_policy=OnDisconnect.EXIT)
        rig.cycle()
        rig.supervisor_a.close()
        with self.assertRaises(ConnectionAExitRequested):
            for _ in range(100):
                rig.loop.run_cycle()
                select.select(rig.a.watch_sockets(), [], [], 0.05)

    def test_command_then_close_does_not_trip_the_selector(self):
        rig = Rig(self, None, policy=RecordingPolicy())
        rig.supervisor_a.send(command_line(1.0, 0.0))
        rig.supervisor_a.close()
        select.select(rig.a.watch_sockets(), [], [], GUARD_SECONDS)
        rig.loop.run_cycle()  # would raise ConnectionStateError if the loss were reported with the data
        self.assertAlmostEqual(rig.arm.position.x, 0.1, delta=1e-12)

    def test_two_identical_runs_give_identical_wire_traffic(self):
        def run_once():
            case = unittest.TestCase()
            rig = Rig(case, nominal_generator())
            try:
                for _ in range(6):
                    rig.cycle(approve_all=True)
                return [(t.t_ms, t.arm_x, t.arm_y, t.hr, t.spo2) for t in rig.telemetry], [(q.seq, q.vx, q.vy) for q in rig.proposals]
            finally:
                case.doCleanups()

        self.assertEqual(run_once(), run_once())

    def test_transport_adapters_and_loop_stay_separate(self):
        import ast
        import pathlib

        from simulator import loop as loop_module

        tree = ast.parse(pathlib.Path(loop_module.__file__).read_text(encoding="utf-8"))
        imported = {n.module for n in ast.walk(tree) if isinstance(n, ast.ImportFrom) and n.module}
        self.assertNotIn("transport", imported)


if __name__ == "__main__":
    unittest.main()
