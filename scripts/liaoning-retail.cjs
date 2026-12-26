"use strict";
const assert = require("node:assert/strict");
const { isValidDate } = require("./date-utils.cjs");
const { shift } = require("./price-periods.cjs");
const { nextWindowAfter } = require("./next-window.cjs");
const { requestError } = require("./source-errors.cjs");
const { fetchOfficial } = require("./source-transport.cjs");

const root = "https://cx.sinopecsales.com/yjkqiantai/";
const sourceUrl = root + "core/initCpb";
const fields = {
  "92": { label: "92号汽油", price: "GAS_92", flag: "GAS_92" },
  "95": { label: "95号汽油", price: "GAS_95", flag: "GAS_95" },
  diesel: { label: "0号柴油", price: "CHECHAI_0", flag: "CHAI_0" }
};
const grades = Object.keys(fields);
const cents = value => Math.round(value * 100);
const validAmount = value => Number.isFinite(value) && Math.abs(value * 100 - cents(value)) < 1e-8;

// Select one province anonymously using the public site's province picker. Keep the
// resulting region preference in memory for the two same-origin reads only.
async function readSinopec(fetcher = fetchOfficial, provinceId = "21", sharedPage) {
  let session;
  async function read(path, post = false) {
    const headers = session ? { Cookie: session } : {};
    const options = { headers, redirect: "error", signal: AbortSignal.timeout(15000) };
    if (post) {
      headers["Content-Type"] = "application/json";
      options.method = "POST";
      options.body = JSON.stringify({ provinceId });
    }
    const start = Date.now();
    let response, text;
    try {
      response = await fetcher(root + path, options);
      if (!response.ok) {
        await response.body?.cancel();
        throw Object.assign(new Error("中石化公开油价 HTTP " + response.status), { status: response.status });
      }
      const chunks = [];
      let bytes = 0;
      for await (const chunk of response.body) {
        bytes += chunk.length;
        assert.ok(bytes <= 500000, "中石化响应超出大小限制");
        chunks.push(chunk);
      }
      text = Buffer.concat(chunks).toString("utf8");
    } catch (error) {
      if (error.code === "ERR_ASSERTION") throw error;
      throw requestError(error, sourceUrl, Date.now() - start);
    }
    if (post) {
      session = response.headers.getSetCookie().map(value => value.split(";")[0])
        .find(value => /^SESSION=[a-zA-Z0-9._%+=/-]+$/.test(value));
      assert.ok(session, "中石化未建立价区会话");
    }
    if (path === "core/initCpb") return text;
    try { return JSON.parse(text); }
    catch { throw new Error("中石化油价响应格式异常"); }
  }
  const page = sharedPage ?? await read("core/initCpb");
  const selection = await read("data/switchProvince", true);
  const current = await read("data/initMainData");
  const history = await read("data/initOilPrice");
  return { page, selection, current, history };
}

function verifyPage(page, ethanol = false) {
  const cells = [...page.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi)].map(item =>
    item[1].replace(/<[^>]*>|\s/g, "").normalize("NFKC"));
  for (const [grade, field] of Object.entries(fields)) {
    const { label, price } = ethanol && grade !== "diesel" ?
      { label: "E" + field.label, price: "E" + grade } : field;
    const matches = cells.filter(cell => cell.startsWith(label) && cell.includes("oliprice." + price + "}}"));
    assert.ok(matches.length === 1 && matches[0].includes("(元/升)") && !matches[0].includes("元/吨"),
      "中石化油号或元/升单位未通过核验 " + label);
  }
}

function verifyArea(data) {
  const area = data?.provinceCheck;
  assert.ok(area?.PROVINCE_ID === 21 && area.PROVINCE_NAME === "辽宁" && area.AREA_ID === 21000 &&
    area.AREA_LEVEL === "1" && area.IS_DEL === "N" && !area.AREA_NAME && !area.AREA_DESC &&
    Array.isArray(data.area) && data.area.length === 0, "中石化辽宁省份或价区划分变化");
  assert.ok(Object.values(fields).every(field => area[field.flag] === "Y") &&
    area.E92 === "N" && area.E95 === "N", "中石化辽宁油号口径变化");
  return data.provinceData;
}

function pricesOf(row) {
  assert.ok(row?.AREA_ID === 21000 && Number.isSafeInteger(row.PERIOD_ID) && row.PERIOD_ID > 0,
    "中石化辽宁价区或期号异常");
  const prices = {}, changes = {};
  for (const [grade, { price }] of Object.entries(fields)) {
    prices[grade] = row[price];
    changes[grade] = row[price + "_STATUS"];
    assert.ok(validAmount(prices[grade]) && prices[grade] >= 1 && prices[grade] <= 30 &&
      validAmount(changes[grade]), "中石化缺少有效的升价或调幅 " + grade);
  }
  assert.ok(prices["95"] > prices["92"], "中石化汽油标号价格异常");
  return { periodId: row.PERIOD_ID, prices, changes };
}

// STR_START_DATE is the decision day. START_TIME and queryDate define when
// that price actually takes effect. The provider's period IDs can have gaps.
function periodOf(row) {
  const publishedDate = row.STR_START_DATE;
  const effectiveDate = row.queryDate;
  const validThrough = nextWindowAfter(publishedDate, publishedDate);
  assert.ok(row.PROVINCE_ID === 21 && row.STATUS === "Y" && isValidDate(publishedDate) &&
    effectiveDate === shift(publishedDate, 1) && row.START_TIME === effectiveDate + " 00:00:00" &&
    validThrough && row.END_TIME === validThrough + " 23:59:59", "中石化辽宁调价日、生效日或有效期异常");
  return { publishedDate, effectiveDate, validThrough, ...pricesOf(row) };
}

function checkChange(item, previous) {
  assert.ok(previous.validThrough === item.publishedDate && item.periodId > previous.periodId,
    "中石化辽宁历史缺期或重复");
  for (const grade of grades) {
    assert.equal(cents(item.prices[grade]) - cents(previous.prices[grade]), cents(item.changes[grade]),
      "中石化辽宁调幅与前后两期升价不符 " + grade);
  }
}

// The provincial PDF verifies the round and direction, never the numerical
// per-litre price. Unchanged decisions must not create extra price points.
function checkDecision(data, item) {
  const notices = data.officialTonnes.liaoning.notices;
  const i = notices.findIndex(row => row.publishedDate === item.publishedDate);
  if (i < 0) {
    const unchanged = data.nationalAdjustment.unchangedNotices?.some(row =>
      row.date === item.publishedDate && row.kind === "unchanged");
    assert.ok(unchanged && grades.every(grade => item.changes[grade] === 0), "中石化升价缺少对应的调价依据");
    return "unchanged";
  }
  assert.equal(notices[i].effectiveDate, item.effectiveDate, "中石化与省发改委生效日不符");
  if (i > 0) {
    for (const grade of grades) {
      const delta = notices[i].retailPerTonne[grade] - notices[i - 1].retailPerTonne[grade];
      assert.ok(Math.sign(item.changes[grade]) === Math.sign(delta), "辽宁吨价与升价调价方向冲突 " + grade);
    }
  }
  return "adjusted";
}

function parseSinopec({ page, selection, current, history }, data, today, previous) {
  verifyPage(page);
  assert.ok(isValidDate(today) && data.officialTonnes.liaoning.checkedAt === today &&
    (!previous || previous.checkedAt <= today), "辽宁两来源核对日不符");
  for (const response of [current, history]) {
    const date = response.toDay?.match(/^(\d{4})年(\d{1,2})月(\d{1,2})日$/);
    assert.ok(date && [date[1], date[2].padStart(2, "0"), date[3].padStart(2, "0")].join("-") === today,
      "中石化辽宁查询日期过期或超前");
  }
  const selected = pricesOf(verifyArea(selection.data));
  const quote = pricesOf(verifyArea(current.data));
  const rows = verifyArea(history.data);
  assert.deepEqual(selected, quote, "中石化切换省份与当日报价冲突");
  assert.ok(history.provinceId === "21" && Array.isArray(rows) && rows.length >= 1 && rows.length <= 100,
    "中石化历史价表缺失或省份不符");

  // Recheck the previous endpoint, then append only consecutive rounds. Older
  // verified history may already have rolled off the live site's list.
  const old = previous?.periods || [];
  const last = old.at(-1);
  const anchor = last?.publishedDate || data.officialTonnes.liaoning.notices[0].publishedDate;
  const end = rows.findIndex(row => row.STR_START_DATE === anchor);
  let pending;
  let prior;
  if (!last) {
    assert.ok(end >= 0 && end + 1 < rows.length, "中石化辽宁历史未覆盖初次核价或缺少调幅基准");
    pending = rows.slice(0, end + 1);
    prior = periodOf(rows[end + 1]);
  } else {
    // At a year boundary the history can restart with one row. Accept it
    // only when its predecessor was verified and the dates and deltas join.
    if (end >= 0) {
      const overlap = periodOf(rows[end]);
      assert.deepEqual({ ...overlap, kind: checkDecision(data, overlap) }, last, "中石化辽宁同日已核价记录变更");
    }
    pending = end < 0 ? rows.slice() : rows.slice(0, end);
    prior = last;
  }
  const periods = old.slice();
  for (const row of pending.reverse()) {
    const item = periodOf(row);
    checkChange(item, prior);
    item.kind = checkDecision(data, item);
    periods.push(item);
    prior = item;
  }
  assert.ok(prior.effectiveDate <= today && today <= prior.validThrough, "中石化辽宁当期升价尚未生效或已过期");
  assert.deepEqual(pricesOf(rows[0]), quote, "中石化今日油价与历史表冲突");
  const latest = data.officialTonnes.liaoning.notices.at(-1);
  assert.equal(periods.findLast(item => item.kind === "adjusted")?.publishedDate, latest.publishedDate,
    "中石化辽宁升价未覆盖最新省发改委价表");
  return { sourceUrl, areaId: 21000, unit: "元/升", checkedAt: today, periods };
}

function validateRetail(data) {
  const reference = data.retailReferences?.liaoning;
  if (!reference) return;
  const tonnes = data.officialTonnes.liaoning;
  assert.ok(reference.sourceUrl === sourceUrl && reference.areaId === 21000 && reference.unit === "元/升" &&
    isValidDate(reference.checkedAt) && reference.checkedAt <= tonnes.checkedAt &&
    Array.isArray(reference.periods) && reference.periods.length, "辽宁中石化参考价来源或单位不符");
  let previous;
  for (const item of reference.periods) {
    assert.ok(isValidDate(item.publishedDate) && item.effectiveDate === shift(item.publishedDate, 1) &&
      item.validThrough === nextWindowAfter(item.publishedDate, item.publishedDate) &&
      Number.isSafeInteger(item.periodId) && item.periodId > 0, "辽宁升价期号或日期不符");
    assert.ok(!Object.hasOwn(item.prices, "98") && item.prices["95"] > item.prices["92"] &&
      grades.every(grade => validAmount(item.prices[grade]) && item.prices[grade] >= 1 &&
        item.prices[grade] <= 30 && validAmount(item.changes[grade])), "辽宁升价或调幅异常");
    if (previous) checkChange(item, previous);
    if (item.kind === "unchanged") {
      // Old national decisions roll out of the limited live archive.
      assert.ok(previous && grades.every(grade => item.changes[grade] === 0), "辽宁不调价期间升价变化");
    } else {
      assert.ok(item.kind === "adjusted" && checkDecision(data, item) === "adjusted", "辽宁升价缺少省级公告");
    }
    previous = item;
  }
  assert.ok(previous.effectiveDate <= reference.checkedAt && reference.checkedAt <= previous.validThrough,
    "辽宁升价核对日不在当期");
  const lastPrice = reference.periods.findLast(item => item.kind === "adjusted");
  if (!reference.suspended) {
    assert.ok(reference.checkedAt === tonnes.checkedAt &&
      lastPrice.effectiveDate === tonnes.notices.at(-1).effectiveDate, "辽宁升价、吨价期次不符");
  }
}

module.exports = { sourceUrl, verifyPage, readSinopec, parseSinopec, validateRetail };
