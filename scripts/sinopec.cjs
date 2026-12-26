"use strict";
const assert = require("node:assert/strict");
const { isValidDate } = require("./date-utils.cjs");
const { shift } = require("./price-periods.cjs");
const { nextWindowAfter } = require("./next-window.cjs");
const { readSinopec, verifyPage, sourceUrl } = require("./liaoning-retail.cjs");
const { provinces, plans } = require("./sinopec-areas.cjs");
const { failureResult } = require("./source-errors.cjs");
const { makeReader } = require("./update-regions.cjs");

const grades = ["92", "95", "diesel"];
const cents = value => Math.round(value * 100);
const valid = value => Number.isFinite(value) && Math.abs(value * 100 - cents(value)) < 1e-8;
const compact = value => (value || "").normalize("NFKC").replace(/\s/g, "");
const columns = { "92": "GAS_92", "95": "GAS_95", diesel: "CHECHAI_0" };
function field(code, grade) {
  return code === "41" && grade !== "diesel" ? "E" + grade : columns[grade];
}

// Send only evidence needed for replay. Never persist sessions, provider
// employee metadata, premium grades or arbitrary page scripts.
function project({ selection, current, history }) {
  const fields = [...Object.values(columns), "E92", "E95"];
  const pick = (item, keys) => Object.fromEntries(keys.filter(k => Object.hasOwn(item, k)).map(k => [k, item[k]]));
  function info(c) {
    return pick(c, ["PROVINCE_ID", "PROVINCE_NAME", "AREA_ID", "AREA_LEVEL", "AREA_NAME", "AREA_DESC",
      "IS_DEL", "GAS_92", "GAS_95", "CHAI_0", "E92", "E95"]);
  }
  function prices(row) {
    if (row == null) return null;
    if (Array.isArray(row)) {
      assert.ok(row.length <= 100, "中石化期数异常");
      return row.map(prices);
    }
    return pick(row, ["AREA_ID", "PERIOD_ID", "PROVINCE_ID", "STATUS", "queryDate", "STR_START_DATE",
      "START_TIME", "END_TIME", ...fields, ...fields.map(f => f + "_STATUS")]);
  }
  function view({ data, toDay, provinceId }) {
    return { toDay, provinceId, data: {
      provinceCheck: info(data.provinceCheck), provinceData: prices(data.provinceData),
      area: data.area.map(a => ({ areaCheck: info(a.areaCheck), areaData: prices(a.areaData) }))
    } };
  }
  return { selection: view(selection), current: view(current), history: view(history) };
}

function pageEvidence(html) {
  return [...html.matchAll(/<li\b[^>]*>[\s\S]*?<\/li>/gi)]
    .filter(m => /oliprice\.(?:GAS_9[25]|E9[25]|CHECHAI_0)\}\}/.test(m[0]))
    .map(m => m[0]).join("");
}

async function collectSinopec(codes = Object.keys(provinces), read = readSinopec) {
  const deadline = Date.now() + 150000;
  let page;
  try {
    page = pageEvidence(await makeReader(["cx.sinopecsales.com"]).getText(sourceUrl));
    verifyPage(page);
    assert.ok(page.length <= 40000, "中石化单位说明异常");
  } catch (error) {
    return { results: codes.map(code => failureResult(code, error)) };
  }
  const results = [];
  // Each choice sets a province-specific cookie. Two isolated workers bound
  // traffic, and a provider outage cannot consume the entire FC time budget.
  const queue = codes.slice();
  async function worker() {
    while (queue.length) {
      const code = queue.shift();
      try {
        if (Date.now() >= deadline) throw Object.assign(new Error("中石化采集超时"),
          { details: { category: "timeout", url: sourceUrl } });
        const quote = project(await read(undefined, code, page));
        results.push({ id: code, ok: true, quote });
      } catch (error) {
        results.push(failureResult(code, error));
      }
    }
  }
  await Promise.all([worker(), worker()]);
  return { page, results: results.sort((a, b) => a.id.localeCompare(b.id)) };
}

function verifyAreas(code, { provinceCheck, provinceData, area }) {
  const spec = provinces[code];
  const check = (meta, config, level) => {
    assert.ok(meta.PROVINCE_ID === Number(code) && meta.PROVINCE_NAME === spec.name &&
      meta.AREA_ID === config.area && meta.AREA_LEVEL === level && meta.IS_DEL === "N" &&
      compact(meta.AREA_NAME) === compact(config.name) && compact(meta.AREA_DESC) === compact(config.scope),
    "中石化省份或价区适用范围变化 " + spec.name);
  };
  check(provinceCheck, { area: Number(code) * 1000, scope: spec.scope }, "1");
  assert.equal(area.length, spec.areas?.length || 0, "中石化价区数量变化");
  const map = new Map();
  if (!spec.areas) map.set(provinceCheck.AREA_ID, { meta: provinceCheck, rows: provinceData });
  for (const { areaCheck, areaData } of area) {
    const config = spec.areas.find(item => item.area === areaCheck.AREA_ID);
    assert.ok(config && !map.has(config.area), "中石化未知或重复价区");
    check(areaCheck, config, "2");
    map.set(config.area, { meta: areaCheck, rows: areaData });
  }
  return map;
}

function verifyPrice(prices, changes) {
  assert.ok(prices["95"] > prices["92"] && grades.every(g =>
    valid(prices[g]) && prices[g] >= 1 && prices[g] <= 30 && valid(changes[g])),
  "中石化标号、升价或调幅异常");
}

function gradeRows(code, entry, area, grade, historical) {
  const key = field(code, grade);
  const flag = grade === "diesel" ? "CHAI_0" : key;
  assert.equal(entry.meta[flag], "Y", "中石化油号缺少有效标记 " + grade);
  if (grade !== "diesel") {
    assert.equal(entry.meta[(code === "41" ? "GAS_" : "E") + grade], "N", "中石化汽油口径冲突");
  }
  const rows = historical ? entry.rows : [entry.rows];
  assert.ok(Array.isArray(rows) && rows.length && rows.length <= 100, "中石化历史记录缺失");
  const list = [];
  for (const row of rows) {
    assert.ok(row?.AREA_ID === area && Number.isSafeInteger(row.PERIOD_ID) && row.PERIOD_ID > 0, "中石化价区或期号不符");
    const value = { price: row[key], change: row[key + "_STATUS"], periodId: row.PERIOD_ID };
    assert.ok(valid(value.price) && valid(value.change), "中石化缺少报价或调幅 " + grade);
    if (!historical) return value;
    const date = row.STR_START_DATE;
    assert.ok(row.PROVINCE_ID === Number(code) && row.STATUS === "Y" && isValidDate(date) &&
      row.queryDate === shift(date, 1) && row.START_TIME === row.queryDate + " 00:00:00" &&
      row.END_TIME === nextWindowAfter(date, date) + " 23:59:59", "中石化生效日或有效期异常");
    const item = { ...value, date, end: row.END_TIME.slice(0, 10) };
    const prev = list.at(-1);
    if (prev?.date === date) {
      // Duplicate same-price rows occur in 安徽. Ignore stale historical
      // status flags only when the price and the period agree.
      assert.ok(prev.price === item.price && prev.periodId === item.periodId, "中石化同日价格冲突");
      continue;
    }
    if (list.length === 2) break;
    list.push(item);
  }
  return list;
}

function parseProvince(code, raw, today, prior = {}) {
  const { selection, current, history, page } = raw;
  verifyPage(page, code === "41");
  assert.ok(isValidDate(today) && history.provinceId === code, "中石化查询省份异常");
  for (const response of [current, history]) {
    const parts = response.toDay?.match(/^(\d{4})年(\d{1,2})月(\d{1,2})日$/);
    assert.ok(parts && [parts[1], parts[2].padStart(2, "0"), parts[3].padStart(2, "0")].join("-") === today,
      "中石化查询日期过期或超前");
  }
  const [selectionMap, currentMap, historyMap] = [selection, current, history].map(v => verifyAreas(code, v.data));
  return plans(code).map(({ id, gas, diesel }) => {
    const old = prior[id];
    const prices = {}, changes = {}, previous = {};
    let period;
    for (const grade of grades) {
      const area = grade === "diesel" ? diesel : gas;
      const values = (map, historical = false) => gradeRows(code, map.get(area), area, grade, historical);
      const picked = values(selectionMap);
      assert.deepEqual(picked, values(currentMap), "中石化切换省份与当前报价不符");
      const [latest, last] = values(historyMap, true);
      const { date, end, ...quote } = latest;
      assert.deepEqual(quote, picked, "中石化历史首期与当日报价不符");
      const stamp = { publishedDate: date, effectiveDate: shift(date, 1), validThrough: end, periodId: quote.periodId };
      assert.deepEqual(stamp, period || stamp, "中石化油号跨期");
      period = stamp;
      const anchor = last || (old?.validThrough === date ?
        { end: old.validThrough, price: old.prices[grade], periodId: old.periodId } : null);
      if (!anchor && old?.publishedDate === date) {
        // The public history can restart at New Year. A previously checked
        // same-round quote retains its independently verified predecessor.
        previous[grade] = old.previous[grade];
      } else {
        assert.ok(anchor?.end === date && anchor.periodId < stamp.periodId, "中石化缺少连续的前期报价");
        previous[grade] = anchor.price;
      }
      prices[grade] = quote.price;
      changes[grade] = quote.change;
      assert.equal(cents(prices[grade]) - cents(previous[grade]), cents(changes[grade]), "中石化相邻期调幅冲突");
    }
    verifyPrice(prices, changes);
    verifyPrice(previous, changes);
    assert.ok(period.effectiveDate <= today && today <= period.validThrough, "中石化报价未生效或已过期");
    const result = { id, code, gas, diesel, ...period, prices, changes, previous };
    if (old?.effectiveDate === result.effectiveDate) {
      assert.deepEqual(old.prices, prices, "中石化同日已核价记录变更");
      assert.deepEqual(old.previous, previous, "中石化历史报价变更");
    } else if (old?.validThrough === result.publishedDate) {
      assert.deepEqual(old.prices, previous, "中石化前期已核价记录变更");
    }
    return result;
  });
}

module.exports = { sourceUrl, grades, cents, verifyPrice, parseProvince, collectSinopec, project, pageEvidence };
