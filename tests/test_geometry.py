"""Segment-versus-closed-rectangle tests. Test-only coordinates."""

import unittest

from simulator.geometry import KeepOutObserver, KeepOutRect, segment_intersects_rect

RECT = KeepOutRect(x_min=1.0, x_max=2.0, y_min=0.0, y_max=1.0)


def hit(a, b, rect=RECT):
    return segment_intersects_rect(a, b, rect)


class SegmentRectangleTests(unittest.TestCase):
    def test_both_endpoints_outside_and_segment_passes_through(self):
        a, b = (-1.0, 0.5), (3.0, 0.5)
        self.assertFalse(RECT.contains(*a))
        self.assertFalse(RECT.contains(*b))
        self.assertTrue(hit(a, b))

    def test_both_endpoints_outside_passing_through_diagonally(self):
        self.assertTrue(hit((0.0, -1.0), (3.0, 2.0)))  # crosses the interior

    def test_both_endpoints_outside_and_segment_misses(self):
        self.assertFalse(hit((-1.0, 2.0), (3.0, 2.0)))  # passes above
        self.assertFalse(hit((-1.0, -0.5), (3.0, -0.5)))  # passes below
        self.assertFalse(hit((0.0, 3.0), (3.0, 0.5)))  # slopes down but stays above the corner

    def test_segment_stopping_short_of_the_rectangle(self):
        self.assertFalse(hit((-1.0, 0.5), (0.9, 0.5)))
        self.assertFalse(hit((3.0, 0.5), (2.1, 0.5)))

    def test_start_outside_end_inside(self):
        self.assertTrue(hit((0.0, 0.5), (1.5, 0.5)))

    def test_start_inside_end_outside(self):
        self.assertTrue(hit((1.5, 0.5), (5.0, 5.0)))

    def test_both_endpoints_inside(self):
        self.assertTrue(hit((1.2, 0.2), (1.8, 0.8)))

    def test_boundary_and_corner_touch_count_as_inside(self):
        self.assertTrue(hit((0.0, 0.5), (1.0, 0.5)))  # ends on the left edge
        self.assertTrue(hit((1.0, -1.0), (1.0, 2.0)))  # runs along the left edge
        self.assertTrue(hit((0.0, 2.0), (1.0, 1.0)))  # ends exactly on the corner (1, 1)
        self.assertTrue(hit((0.0, 2.0), (2.0, 0.0)))  # diagonal through the corner

    def test_horizontal_vertical_and_zero_length_segments(self):
        self.assertTrue(hit((1.5, -5.0), (1.5, 5.0)))  # vertical through
        self.assertFalse(hit((0.5, -5.0), (0.5, 5.0)))  # vertical beside
        self.assertTrue(hit((1.5, 0.5), (1.5, 0.5)))  # point inside
        self.assertFalse(hit((0.5, 0.5), (0.5, 0.5)))  # point outside
        self.assertTrue(hit((1.0, 1.0), (1.0, 1.0)))  # point on the corner

    def test_direction_of_the_segment_does_not_matter(self):
        for a, b in (((-1.0, 0.5), (3.0, 0.5)), ((0.0, 2.0), (1.0, 1.0)), ((-1.0, 2.0), (3.0, 2.0))):
            self.assertEqual(hit(a, b), hit(b, a))

    def test_degenerate_rectangle(self):
        line = KeepOutRect(1.0, 1.0, 0.0, 1.0)
        self.assertTrue(hit((0.0, 0.5), (2.0, 0.5), line))
        self.assertFalse(hit((0.0, 2.0), (2.0, 2.0), line))

    def test_large_finite_coordinates(self):
        self.assertTrue(hit((-1e300, 0.5), (1e300, 0.5)))
        self.assertFalse(hit((-1e300, 5.0), (1e300, 5.0)))

    def test_rectangle_validation(self):
        for args in ((2.0, 1.0, 0.0, 1.0), (1.0, 2.0, 1.0, 0.0), (float("nan"), 2.0, 0.0, 1.0), (True, 2.0, 0.0, 1.0)):
            with self.subTest(args=args), self.assertRaises(ValueError):
                KeepOutRect(*args)

    def test_non_finite_segment_is_refused(self):
        with self.assertRaises(ValueError):
            hit((float("nan"), 0.0), (1.0, 1.0))


class ObserverTests(unittest.TestCase):
    def test_records_the_first_intersecting_cycle_only(self):
        observer = KeepOutObserver(RECT)
        self.assertFalse(observer.observe(0, (-2.0, 0.5), (-1.0, 0.5)))
        self.assertIsNone(observer.first_entry_cycle)
        self.assertTrue(observer.observe(1, (-1.0, 0.5), (3.0, 0.5)))  # tunnelling
        self.assertTrue(observer.observe(2, (3.0, 0.5), (1.5, 0.5)))
        self.assertEqual(observer.first_entry_cycle, 1)
        self.assertTrue(observer.last_segment_intersects)

    def test_instances_are_independent(self):
        planned, actual = KeepOutObserver(RECT), KeepOutObserver(RECT)
        planned.observe(0, (0.0, 0.5), (1.5, 0.5))
        self.assertEqual(planned.first_entry_cycle, 0)
        self.assertIsNone(actual.first_entry_cycle)


if __name__ == "__main__":
    unittest.main()
