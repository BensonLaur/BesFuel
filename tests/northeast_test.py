import io
import runpy
import unittest
from pathlib import Path
from unittest.mock import patch

from PIL import Image


root = Path(__file__).resolve().parents[1]
parser = runpy.run_path(root / "scripts" / "read-northeast.py")
fixtures = root / "tests" / "fixtures" / "northeast"


class PriceTableTests(unittest.TestCase):
    def test_reference_tables_are_independent_and_all_four_grades_are_read(self):
        expected = {"89": 9675, "92": 10256, "95": 10836, "diesel": 8635}
        png = parser["read_png"](fixtures / "hl1224.png")
        pdf = parser["read_pdf"](fixtures / "ln1224.pdf", "2026-12-24")
        self.assertEqual(parser["retail_prices"](png), expected)
        self.assertEqual(parser["retail_prices"](pdf), expected)
        self.assertEqual(png[1], ["9938", "10256"])

    def test_reject_unknown_label_or_number_even_when_other_cells_are_valid(self):
        original = parser["grid"](fixtures / "hl1224.png")
        for position in [(0, 2), (4, 0), (3, 2)]:
            def changed(row, col):
                image = original(row, col)
                if (row, col) == position:
                    image.putpixel((0, 0), 255 - image.getpixel((0, 0)))
                return image

            with self.subTest(position=position), patch.dict(parser["read_png"].__globals__, grid=lambda _: changed):
                with self.assertRaisesRegex(ValueError, "表头|未知数字"):
                    parser["read_png"](None)

    def test_reject_wrong_grid_and_mislabeled_pdf_date(self):
        blank = io.BytesIO()
        Image.new("RGB", (800, 500), "white").save(blank, format="PNG")
        with self.assertRaisesRegex(ValueError, "行列"):
            parser["read_png"](blank)
        with self.assertRaisesRegex(ValueError, "日期"):
            parser["read_pdf"](fixtures / "ln1224.pdf", "2026-12-23")

    def test_never_reconstruct_missing_cells_from_other_prices(self):
        for pair in [["", "10256"], ["10256", "9938"], ["9939", "10257"], ["9938", "10255"]]:
            with self.subTest(pair=pair), self.assertRaises(ValueError):
                parser["retail_prices"]([["9375", "9675"], pair, ["10500", "10836"], ["8335", "8635"]])


if __name__ == "__main__":
    unittest.main()
