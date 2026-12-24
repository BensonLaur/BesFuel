"""Read the displayed retail/litre prices without recalculating workbook formulas."""
import datetime
import decimal
import json
import re
import sys
import zipfile


def extract(book, date):
    day = datetime.date.fromisoformat(date)
    if book.nsheets != 1:
        raise ValueError("湖南价格表工作表数量变化")
    sheet = book.sheet_by_index(0)
    if sheet.nrows > 100 or sheet.ncols != 6:
        raise ValueError("湖南价格表列数或范围变化")
    cells = []
    for row in range(sheet.nrows):
        cell = sheet.cell(row, 3)
        fmt = book.format_map[book.xf_list[cell.xf_index].format_key].format_str
        cells.append((cell.value, cell.ctype == 2, fmt))
    return extract_rows([sheet.row_values(i) for i in range(sheet.nrows)], cells, day)


def extract_xlsx(file, date):
    import openpyxl

    # Parse only the short provincial table. Avoid macros, external links,
    # hidden secondary sheets, unbounded expansions and misleading dimensions.
    with zipfile.ZipFile(file) as archive:
        names = archive.namelist()
        if (len(names) > 120 or len(names) != len(set(names)) or
                sum(item.file_size for item in archive.infolist()) > 8_000_000 or
                any("externalLinks/" in name or name.endswith(".bin") for name in names)):
            raise ValueError("湖南 XLSX 文件结构或大小异常")
    with open(file, "rb") as stream:
        book = openpyxl.load_workbook(stream, read_only=True, data_only=True, keep_links=False)
        try:
            if len(book.sheetnames) != 1 or len(book.worksheets) != 1:
                raise ValueError("湖南价格表工作表数量变化")
            sheet = book.worksheets[0]
            if sheet.sheet_state != "visible" or sheet.max_column != 6 or not 1 <= sheet.max_row <= 100:
                raise ValueError("湖南价格表列数或范围变化")
            rows, cells = [], []
            sheet.reset_dimensions()
            for row in sheet.iter_rows():
                if len(rows) >= 100 or len(row) > 6:
                    raise ValueError("湖南价格表超出声明范围")
                rows.append([cell.value or "" for cell in row])
                cell = row[3] if len(row) > 3 else None
                cells.append((cell.value, cell.data_type == "n" and type(cell.value) in (int, float),
                              cell.number_format) if cell else (None, False, None))
            return extract_rows(rows, cells, datetime.date.fromisoformat(date))
        finally:
            book.close()


def extract_rows(values, cells, day):
    compact = lambda value: re.sub(r"\s+", "", str(value))
    rows = [[compact(value) for value in row] for row in values]
    expected = ["品名型号", "品质比率", "零售最高价（元/吨）", "零售最高价（元/升）",
                "对零售企业批发最高价（元/吨）", "对民营批发企业供应最高价（元/吨）"]
    if sum(row == expected for row in rows) != 1:
        raise ValueError("湖南零售元/升列标题变化")
    text = "".join("".join(row) for row in rows)
    if "湖南省成品油销售价格表" not in text or (
        f"此表价格为全省统一价，从{day.year}年{day.month}月{day.day}日24时起执行" not in text
    ):
        raise ValueError("湖南表内地域或生效时间不符")
    prices = {}
    for grade, label in [("92", "92号汽油（VIB）"), ("95", "95号汽油（VIB）"), ("diesel", "0号车用柴油（VI)")]:
        matches = [i for i, row in enumerate(rows) if row and row[0] == label]
        if len(matches) != 1:
            raise ValueError(f"湖南 {grade} 价格行缺失或重复")
        value, numeric, fmt = cells[matches[0]]
        # Both formats may store extra precision behind a two-decimal display.
        if not numeric or fmt not in ("0.00", "0.00_ ") or not 1 <= value <= 30:
            raise ValueError(f"湖南 {grade} 数值类型或显示精度异常")
        prices[grade] = float(decimal.Decimal(str(value)).quantize(decimal.Decimal("0.01"), rounding=decimal.ROUND_HALF_UP))
    return prices


if __name__ == "__main__":
    import xlrd
    try:
        if zipfile.is_zipfile(sys.argv[1]):
            result = extract_xlsx(sys.argv[1], sys.argv[2])
        else:
            result = extract(xlrd.open_workbook(sys.argv[1], formatting_info=True), sys.argv[2])
        print(json.dumps(result))
    except Exception as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
