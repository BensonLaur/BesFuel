"""Read only the labelled wholesale and retail cells from official price tables."""

import io
import json
import re
import sys
import unicodedata
from hashlib import sha256
from itertools import groupby

from PIL import Image


# Reviewed on 2026-12-24 (c00_32007853). The transparent PNGs change size,
# but each trimmed label and digit has identical pixels in successive issues.
# Match all ink exactly. Never substitute the nearest glyph for an unknown one.
LABELS = {
    (0, 0): "2e60286d05c2822a3ce64c53",  # 项目
    (0, 1): "8358741d3a611cbb62d13218",  # 批发价
    (0, 2): "305baf4ff8d8ed7542b6846d",  # 零售价
    (1, 0): "d48f2bd53b8bb98c4b75c2e7",  # 汽油
    (2, 0): "7cd785f1b8c0535f96ef12ae",  # E89
    (3, 0): "3014b1810c228033ab1362be",  # E92
    (4, 0): "7521d94d1d294c5b98abe43a",  # E95
    (5, 0): "e7c520c1d936036aa1007450",  # 柴油
    (6, 0): "2cca761643316e36bd60c7f7",  # 0 号
}
DIGITS = {
    (6, "3048848484848484844830"): "0",
    (4, "20e0202020202020202070"): "1",
    (6, "70888404040810204084fc"): "2",
    (6, "78840408103804040408f0"): "3",
    (7, "040c1414244484fe040404"): "4",
    (6, "3c4040f0080404040408f0"): "5",
    (6, "1c204040b0c88484844830"): "6",
    (7, "7e82020404040808081010"): "7",
    (6, "7884848448304884848478"): "8",
    (6, "70488484844c34080830c0"): "9",
}


def spans(flags):
    """Return half-open runs of ink, excluding the whitespace between them."""
    runs = []
    for present, group in groupby(enumerate(flags), key=lambda item: item[1]):
        if present:
            positions = [index for index, _ in group]
            runs.append((positions[0], positions[-1] + 1))
    return runs


def grid(stream):
    with Image.open(stream, formats=["PNG"]) as image:
        width, height = image.size
        if not (500 <= width <= 1800 and 250 <= height <= 1200 and image.n_frames == 1):
            raise ValueError("黑龙江价表图像尺寸异常")
        white = Image.new("RGBA", image.size, "white")
        white.alpha_composite(image.convert("RGBA"))
        mask = white.convert("L").point(lambda p: 255 if p < 127 else 0)
    pixels = mask.load()
    xs = spans(sum(bool(pixels[x, y]) for y in range(height)) > height * .9
               for x in range(width))
    ys = spans(sum(bool(pixels[x, y]) for x in range(width)) > width * .9
               for y in range(height))
    if len(xs) != 4 or len(ys) != 12:
        raise ValueError("黑龙江价表行列不符")

    def cell(row, col):
        part = mask.crop((xs[col][1] + 2, ys[row][1] + 2, xs[col + 1][0] - 2, ys[row + 1][0] - 2))
        if not part.getbbox():
            raise ValueError("黑龙江价表缺少单元格")
        return part.crop(part.getbbox())
    return cell


def digits(part):
    for start, end in spans(part.crop((x, 0, x + 1, part.height)).getbbox() is not None
                            for x in range(part.width)):
        glyph = part.crop((start, 0, end, part.height))
        yield glyph.crop(glyph.getbbox())


def read_png(stream):
    cell = grid(stream)
    for position, fingerprint in LABELS.items():
        if sha256(cell(*position).tobytes()).hexdigest()[:24] != fingerprint:
            raise ValueError("黑龙江表头或油号未通过核验")

    def number(row, col):
        result = ""
        for glyph in digits(cell(row, col)):
            key = (glyph.width, glyph.convert("1").tobytes().hex())
            if glyph.height != 11 or key not in DIGITS:
                raise ValueError("黑龙江价表出现未知数字字形")
            result += DIGITS[key]
        return result

    return [[number(row, 1), number(row, 2)] for row in (2, 3, 4, 6)]


def compact(text):
    return re.sub(r"\s+", "", unicodedata.normalize("NFKC", text or ""))


def read_pdf(stream, date):
    import pdfplumber

    year, month, day = map(int, date.split("-"))
    with pdfplumber.open(stream) as pdf:
        if len(pdf.pages) != 2:
            raise ValueError("辽宁公告缺页或版式变化")
        body, notes = [compact(page.extract_text()) for page in pdf.pages]
        tables = pdf.pages[0].extract_tables()
    if (not body.startswith("辽宁省成品油价格调整公告")
            or re.findall(r"自(\d+年\d+月\d+日\d+时)起执行", body) != [f"{year}年{month}月{day}日24时"]
            or body.count("辽宁省成品油最高批发价格和零售价格表单位:元/吨") != 1
            or "元/升" in body + notes
            or "标准品分别为89号汽油和0号车用柴油" not in notes):
        raise ValueError("辽宁公告日期、计价单位或标准品定义变化，需复核")
    if len(tables) != 1:
        raise ValueError("辽宁价表不唯一")
    header, *rows = [[compact(value) for value in row] for row in tables[0]]
    if header != ["品名", "批发价格", "零售价格"]:
        raise ValueError("辽宁批零价格表头不符")
    prices = []
    for label in ("汽油标准品", "92号车用汽油", "95号车用汽油", "柴油标准品"):
        matches = [row[1:] for row in rows if row[0] == label]
        if len(matches) != 1 or len(matches[0]) != 2:
            raise ValueError("辽宁油号或价格列缺失、重复")
        prices.append(matches[0])
    return prices


def retail_prices(rows):
    # Check both columns and the gasoline quality differentials. Ratios are
    # consistency checks only, never replacements for unreadable cells.
    result = {}
    for grade, spread, pair in zip(("89", "92", "95", "diesel"), (300, 318, 336, 300), rows, strict=True):
        if not all(re.fullmatch(r"[1-9][0-9]{3,4}", value) for value in pair):
            raise ValueError("吨价不是四到五位整数")
        wholesale, retail = map(int, pair)
        if retail - wholesale != spread or not 3000 <= retail <= 25000:
            raise ValueError("批零价差或吨价范围异常")
        result[grade] = retail
    for grade, factor in (("92", 106), ("95", 112)):
        if result[grade] != (result["89"] * factor + 50) // 100:
            raise ValueError("汽油标号间吨价比例异常")
    return result


def main():
    province, date = sys.argv[1:]
    limit = {"heilongjiang": 1_000_000, "liaoning": 2_000_000}[province]
    raw = sys.stdin.buffer.read(limit + 1)
    if not raw or len(raw) > limit:
        raise ValueError("附件大小异常")
    stream = io.BytesIO(raw)
    rows = read_png(stream) if province == "heilongjiang" else read_pdf(stream, date)
    print(json.dumps(retail_prices(rows)))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        sys.stderr.buffer.write(str(error).encode("utf-8"))
        sys.exit(1)
