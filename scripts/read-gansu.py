"""Read only the highest retail per-litre column from the signed-off layout."""
import datetime
import io
import json
import re
import sys
import unicodedata

import pdfplumber


def compact(value):
    return "".join(unicodedata.normalize("NFKC", value or "").split())


def parse_table(table, day):
    rows = [[compact(cell) for cell in row] for row in table]
    if not all(len(row) == 7 for row in rows) or rows[0][3:6] != ["最高批发价", "最高零售价", ""]:
        raise ValueError("Gansu retail header changed")
    if rows[1][4:6] != ["吨价", "升价"]:
        raise ValueError("Gansu units changed")
    stamp = f"{day.year}年{day.month}月{day.day}日"
    notes = "".join(row[6] for row in rows[2:])
    if notes not in (f"表中价格从{stamp}零时起执行。", f"表中价格从{stamp}0时起执行。"):
        raise ValueError("Gansu effective date mismatch")
    prices = {}
    for key, label in (("92", "92#汽油"), ("95", "95#汽油"), ("diesel", "0#柴油")):
        matches = [row for row in rows[2:] if row[0] == label]
        if len(matches) != 1 or not re.fullmatch(r"\d{4,5}", matches[0][4]):
            raise ValueError("Missing or ambiguous grade " + key)
        value = matches[0][5]
        if not re.fullmatch(r"\d{1,2}\.\d{1,2}", value) or not 1 <= float(value) <= 30:
            raise ValueError("Invalid Gansu litre price " + key)
        prices[key] = float(value)
    if prices["95"] <= prices["92"]:
        raise ValueError("Gansu grade order")
    return prices


def parse_pdf(data, day):
    with pdfplumber.open(io.BytesIO(data)) as pdf:
        page, = pdf.pages
        text = compact(page.extract_text())
        if "甘肃省成品油最高批发、零售价格表" not in text or "单位:元/吨、元/升" not in text:
            raise ValueError("Gansu PDF title or units changed")
        table, = page.extract_tables()
        return parse_table(table, day)


if __name__ == "__main__":
    print(json.dumps(parse_pdf(sys.stdin.buffer.read(), datetime.date.fromisoformat(sys.argv[1]))))
