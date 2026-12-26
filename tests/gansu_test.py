import datetime
import importlib.util
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location("gansu", Path(__file__).parents[1] / "scripts/read-gansu.py")
gansu = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gansu)


class GansuTest(unittest.TestCase):
    day = datetime.date(2026, 12, 25)

    def setUp(self):
        self.table = [
            ["价格", None, "品质比率", "最高批发价", "最高零售价", None, "备注"],
            [None, None, None, None, "吨价", "升价", None],
            ["汽油类", None, None, None, None, None, "表中价格从2026\n年12月25日零时\n起执行。"],
            ["92#汽油", "国VIB", "106", "9940", "10240", "7.79", None],
            ["95#汽油", "国VIB", "112", "10519", "10819", "8.32", None],
            ["0#柴油", "国VI", "100", "8355", "8655", "7.36", None],
            ["-10#柴油", "国VI", "106", "8874", "9174", "7.81", None],
        ]

    def test_retail_litre_column(self):
        self.assertEqual(gansu.parse_table(self.table, self.day), {"92": 7.79, "95": 8.32, "diesel": 7.36})

    def test_wrong_header_grade_date_or_amount(self):
        for row, col, value in [(0, 4, "最高批发价"), (1, 5, "吨价"), (2, 6, "2026年12月24日"),
                                (3, 5, "10240"), (5, 0, "-10#柴油"), (6, 0, "0#柴油")]:
            with self.subTest(value=value), self.assertRaises(ValueError):
                table = [line[:] for line in self.table]
                table[row][col] = value
                gansu.parse_table(table, self.day)
