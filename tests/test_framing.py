"""Line framing tests: partial reads, multiple lines, oversized lines."""

import unittest

from simulator import protocol as p
from simulator.framing import FramedLine, LineFramer, OversizedLine


def lines(events):
    return [e.data for e in events if isinstance(e, FramedLine)]


class FramerTests(unittest.TestCase):
    def test_rejects_bad_limits(self):
        for bad in (0, -1, True, 1.5, None):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                LineFramer(bad)

    def test_single_complete_line(self):
        self.assertEqual(LineFramer(100).feed(b"abc\n"), [FramedLine(b"abc")])

    def test_partial_line_waits_for_newline(self):
        framer = LineFramer(100)
        self.assertEqual(framer.feed(b"ab"), [])
        self.assertEqual(framer.feed(b"c"), [])
        self.assertEqual(framer.feed(b"d\n"), [FramedLine(b"abcd")])

    def test_one_byte_at_a_time(self):
        framer = LineFramer(100)
        events = []
        for byte in b"one\ntwo\n":
            events += framer.feed(bytes([byte]))
        self.assertEqual(lines(events), [b"one", b"two"])

    def test_several_lines_in_one_read_keep_order(self):
        events = LineFramer(100).feed(b"a\nb\nc\n")
        self.assertEqual(lines(events), [b"a", b"b", b"c"])

    def test_complete_lines_then_partial_tail(self):
        framer = LineFramer(100)
        self.assertEqual(lines(framer.feed(b"a\nb\nc")), [b"a", b"b"])
        self.assertEqual(lines(framer.feed(b"d\n")), [b"cd"])

    def test_empty_line_is_reported(self):
        self.assertEqual(LineFramer(100).feed(b"\n"), [FramedLine(b"")])

    def test_crlf_keeps_carriage_return_for_decoder(self):
        events = LineFramer(100).feed(b'{"type":"approved_command","vx":1,"vy":2}\r\n')
        self.assertEqual(lines(events), [b'{"type":"approved_command","vx":1,"vy":2}\r'])
        self.assertEqual(p.classify_line_on_connection_a(events[0].data).kind, p.LineKind.COMMAND)

    def test_split_inside_multibyte_character(self):
        raw = '{"type":"approved_command","vx":0.1,"vy":0.0,"n":"é"}\n'.encode("utf-8")
        split = raw.index("é".encode("utf-8")) + 1  # between the two bytes of é
        framer = LineFramer(200)
        self.assertEqual(framer.feed(raw[:split]), [])
        events = framer.feed(raw[split:])
        self.assertEqual(len(events), 1)
        result = p.classify_line_on_connection_a(events[0].data)
        self.assertEqual(result.kind, p.LineKind.COMMAND)

    def test_line_at_exact_limit_is_accepted(self):
        self.assertEqual(LineFramer(5).feed(b"12345\n"), [FramedLine(b"12345")])

    def test_line_one_over_limit_is_oversized(self):
        self.assertEqual(LineFramer(5).feed(b"123456\n"), [OversizedLine()])

    def test_oversized_line_then_valid_line_in_one_read(self):
        events = LineFramer(5).feed(b"123456789\nok\n")
        self.assertEqual(events, [OversizedLine(), FramedLine(b"ok")])

    def test_oversized_line_spanning_reads_is_reported_once_and_resyncs(self):
        framer = LineFramer(5)
        events = framer.feed(b"123")
        events += framer.feed(b"4567")  # now over the limit, no newline yet
        events += framer.feed(b"89012")  # still inside the same line
        self.assertEqual(events, [OversizedLine()])
        self.assertEqual(framer.feed(b"tail\nok\n"), [FramedLine(b"ok")])

    def test_buffer_never_exceeds_limit(self):
        framer = LineFramer(8)
        for _ in range(1000):
            framer.feed(b"xxxxxxxxxxxx")
            self.assertLessEqual(len(framer._buf), 8)

    def test_two_oversized_lines_are_each_reported(self):
        events = LineFramer(3).feed(b"aaaaaa\nbbbbbb\nok\n")
        self.assertEqual(events, [OversizedLine(), OversizedLine(), FramedLine(b"ok")])

    def test_malformed_line_does_not_block_following_valid_command(self):
        framer = LineFramer(200)
        raw = b'not json\n{"type":"approved_command","vx":0.1,"vy":0.0}\n'
        kinds = [p.classify_line_on_connection_a(e.data).kind for e in framer.feed(raw)]
        self.assertEqual(kinds, [p.LineKind.INVALID, p.LineKind.COMMAND])

    def test_encoded_messages_frame_back_to_one_line_each(self):
        stream = p.encode_telemetry(0, 0.0, 0.0, 72, 98) + p.encode_telemetry(10, 0.1, 0.0, 72, 98)
        events = LineFramer(200).feed(stream)
        self.assertEqual([p.decode_telemetry(e.data).t_ms for e in events], [0, 10])


if __name__ == "__main__":
    unittest.main()
