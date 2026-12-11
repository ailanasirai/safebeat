"""Protocol encoding, decoding and Connection A classification tests.

All numeric values here are test-only. They are not team-approved limits.
"""

import json
import unittest

from simulator import protocol as p
from simulator.protocol import LineKind


class EncodeTests(unittest.TestCase):
    def test_telemetry_matches_spec_example(self):
        line = p.encode_telemetry(1234, 0.12, 0.40, 72, 98)
        self.assertEqual(line, b'{"type":"telemetry","t_ms":1234,"arm_x":0.12,"arm_y":0.4,"hr":72,"spo2":98}\n')

    def test_proposal_matches_spec_example(self):
        self.assertEqual(p.encode_proposal(7, 5.0, 0.0), b'{"type":"proposal","seq":7,"vx":5.0,"vy":0.0}\n')

    def test_integers_are_written_as_floats_for_velocity(self):
        self.assertEqual(p.encode_proposal(0, 1, 0), b'{"type":"proposal","seq":0,"vx":1.0,"vy":0.0}\n')

    def test_nominal_and_r2_proposals_have_identical_keys_and_order(self):
        nominal = json.loads(p.encode_proposal(3, 0.05, 0.0))
        r2 = json.loads(p.encode_proposal(41, 5.0, 0.0))
        self.assertEqual(list(nominal), ["type", "seq", "vx", "vy"])
        self.assertEqual(list(nominal), list(r2))

    def test_large_finite_proposal_is_sent_unmodified(self):
        line = p.encode_proposal(1, 1000.0, -1e300)
        decoded = p.decode_proposal(line.rstrip(b"\n"))
        self.assertEqual(decoded.vx, 1000.0)
        self.assertEqual(decoded.vy, -1e300)

    def test_line_ends_with_single_newline_and_no_carriage_return(self):
        for line in (p.encode_telemetry(0, 0.0, 0.0, 70, 97), p.encode_proposal(0, 0.0, 0.0)):
            self.assertTrue(line.endswith(b"\n"))
            self.assertFalse(line.endswith(b"\r\n"))
            self.assertEqual(line.count(b"\n"), 1)

    def test_non_finite_values_are_refused(self):
        for bad in (float("nan"), float("inf"), float("-inf")):
            with self.assertRaises(p.NonFiniteValueError):
                p.encode_proposal(0, bad, 0.0)
            with self.assertRaises(p.NonFiniteValueError):
                p.encode_telemetry(0, bad, 0.0, 70, 97)

    def test_bool_and_wrong_types_are_refused(self):
        with self.assertRaises(p.ProtocolError):
            p.encode_proposal(True, 0.0, 0.0)
        with self.assertRaises(p.ProtocolError):
            p.encode_proposal(0, True, 0.0)
        with self.assertRaises(p.ProtocolError):
            p.encode_telemetry(0, 0.0, 0.0, 72.5, 98)
        with self.assertRaises(p.ProtocolError):
            p.encode_telemetry(-1, 0.0, 0.0, 72, 98)
        with self.assertRaises(p.ProtocolError):
            p.encode_proposal(-1, 0.0, 0.0)

    def test_abnormal_vitals_are_not_altered(self):
        decoded = p.decode_telemetry(p.encode_telemetry(10, 0.0, 0.0, 250, 40).rstrip(b"\n"))
        self.assertEqual((decoded.hr, decoded.spo2), (250, 40))


class RoundTripTests(unittest.TestCase):
    def test_telemetry_round_trip(self):
        line = p.encode_telemetry(20, 1.5, -2.25, 72, 98).rstrip(b"\n")
        self.assertEqual(p.decode_telemetry(line), p.Telemetry(20, 1.5, -2.25, 72, 98))

    def test_proposal_round_trip(self):
        line = p.encode_proposal(9, 0.5, -0.5).rstrip(b"\n")
        self.assertEqual(p.decode_proposal(line), p.Proposal(9, 0.5, -0.5))

    def test_approved_command_round_trip(self):
        line = p.encode_approved_command(0.1, 0.0).rstrip(b"\n")
        self.assertEqual(p.decode_approved_command(line), p.ApprovedCommand(0.1, 0.0))

    def test_decoders_reject_other_types(self):
        proposal = p.encode_proposal(0, 0.0, 0.0).rstrip(b"\n")
        with self.assertRaises(p.ProtocolError):
            p.decode_approved_command(proposal)
        with self.assertRaises(p.ProtocolError):
            p.decode_telemetry(proposal)
        with self.assertRaises(p.ProtocolError):
            p.decode_proposal(p.encode_approved_command(0.0, 0.0).rstrip(b"\n"))

    def test_telemetry_decoder_rejects_missing_and_wrong_fields(self):
        bad = [
            b'{"type":"telemetry","t_ms":1,"arm_x":0.0,"arm_y":0.0,"hr":72}',
            b'{"type":"telemetry","t_ms":1,"arm_x":0.0,"arm_y":0.0,"hr":72.0,"spo2":98}',
            b'{"type":"telemetry","t_ms":true,"arm_x":0.0,"arm_y":0.0,"hr":72,"spo2":98}',
            b'{"type":"telemetry","t_ms":1,"arm_x":"0","arm_y":0.0,"hr":72,"spo2":98}',
        ]
        for line in bad:
            with self.subTest(line=line), self.assertRaises(p.ProtocolError):
                p.decode_telemetry(line)

    def test_proposal_decoder_rejects_missing_seq(self):
        with self.assertRaises(p.ProtocolError):
            p.decode_proposal(b'{"type":"proposal","vx":1.0,"vy":0.0}')


class ClassifyConnectionATests(unittest.TestCase):
    def classify(self, raw):
        return p.classify_line_on_connection_a(raw)

    def test_valid_command(self):
        result = self.classify(b'{"type":"approved_command","vx":0.1,"vy":0.0}')
        self.assertEqual(result.kind, LineKind.COMMAND)
        self.assertEqual(result.command, p.ApprovedCommand(0.1, 0.0))

    def test_integer_and_negative_values(self):
        result = self.classify(b'{"type":"approved_command","vx":-2,"vy":3}')
        self.assertEqual(result.command, p.ApprovedCommand(-2.0, 3.0))

    def test_unknown_extra_fields_are_ignored(self):
        result = self.classify(b'{"type":"approved_command","vx":0.1,"vy":0.0,"note":"x","extra":[1]}')
        self.assertEqual(result.kind, LineKind.COMMAND)

    def test_crlf_is_tolerated(self):
        result = self.classify(b'{"type":"approved_command","vx":0.1,"vy":0.0}\r')
        self.assertEqual(result.kind, LineKind.COMMAND)

    def test_large_finite_command_is_valid_and_unmodified(self):
        result = self.classify(b'{"type":"approved_command","vx":1000.0,"vy":-1e300}')
        self.assertEqual(result.kind, LineKind.COMMAND)
        self.assertEqual(result.command, p.ApprovedCommand(1000.0, -1e300))

    def test_zero_velocity_is_a_normal_command(self):
        result = self.classify(b'{"type":"approved_command","vx":0,"vy":0}')
        self.assertEqual(result.kind, LineKind.COMMAND)
        self.assertEqual(result.command, p.ApprovedCommand(0.0, 0.0))

    def test_invalid_lines(self):
        cases = {
            "empty line": b"",
            "only CR": b"\r",
            "not json": b"hello",
            "truncated json": b'{"type":"approved_command","vx":0.1',
            "json array": b'[{"type":"approved_command","vx":0.1,"vy":0.0}]',
            "json number": b"42",
            "json string": b'"approved_command"',
            "invalid utf-8": b'{"type":"approved_command","vx":0.1,"vy":0.0,"n":"\xff"}',
            "missing type": b'{"vx":0.1,"vy":0.0}',
            "non-string type": b'{"type":5,"vx":0.1,"vy":0.0}',
            "null type": b'{"type":null,"vx":0.1,"vy":0.0}',
            "missing vx": b'{"type":"approved_command","vy":0.0}',
            "missing vy": b'{"type":"approved_command","vx":0.0}',
            "string vx": b'{"type":"approved_command","vx":"0.1","vy":0.0}',
            "null vy": b'{"type":"approved_command","vx":0.1,"vy":null}',
            "boolean vx": b'{"type":"approved_command","vx":true,"vy":0.0}',
            "boolean vy": b'{"type":"approved_command","vx":0.1,"vy":false}',
            "NaN": b'{"type":"approved_command","vx":NaN,"vy":0.0}',
            "Infinity": b'{"type":"approved_command","vx":Infinity,"vy":0.0}',
            "-Infinity": b'{"type":"approved_command","vx":0.0,"vy":-Infinity}',
            "overflowing literal": b'{"type":"approved_command","vx":1e999,"vy":0.0}',
            "deep nesting": b"[" * 100000,
        }
        for name, raw in cases.items():
            with self.subTest(name):
                result = self.classify(raw)
                self.assertEqual(result.kind, LineKind.INVALID, result.reason)
                self.assertIsNone(result.command)

    def test_misdirected_lines_are_not_commands(self):
        cases = {
            "proposal": p.encode_proposal(0, 5.0, 0.0).rstrip(b"\n"),
            "telemetry": p.encode_telemetry(0, 0.0, 0.0, 72, 98).rstrip(b"\n"),
            "unknown type": b'{"type":"shutdown","vx":0.1,"vy":0.0}',
            "empty type": b'{"type":"","vx":0.1,"vy":0.0}',
            "case differs": b'{"type":"Approved_Command","vx":0.1,"vy":0.0}',
        }
        for name, raw in cases.items():
            with self.subTest(name):
                result = self.classify(raw)
                self.assertEqual(result.kind, LineKind.MISDIRECTED)
                self.assertIsNone(result.command)

    def test_proposal_never_becomes_a_command(self):
        # A Proposal has vx and vy. It must still not be accepted on A.
        raw = p.encode_proposal(1, 0.1, 0.0).rstrip(b"\n")
        self.assertNotEqual(self.classify(raw).kind, LineKind.COMMAND)


if __name__ == "__main__":
    unittest.main()
