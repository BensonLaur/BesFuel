"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createSnapshot } = require("./helpers/snapshot.cjs");
const { mergeHistory, recoverFailed } = require("../scripts/recover-regions.cjs");
const { checkRegionalCoverage, checkContinuity } = require("../scripts/price-periods.cjs");
const { validateSnapshot } = require("../scripts/validate-data.cjs");
const { importVerified } = require("../scripts/import-verified.cjs");
const { readHistory, sichuanTitle } = require("../scripts/notice-format.cjs");

const today = "2026-12-25";
const hebei = require("../data/verified/hebei-20261224.json");
function snapshot(id = "hebei") {
  const data = createSnapshot(id);
  data.checkedAt = today;
  data.nationalAdjustment.unchangedNotices = [
    { kind: "unchanged", date: "2026-10-15", url: "https://www.ndrc.gov.cn/xwdt/xwfb/202610/t20261015_1408170.html" },
    { kind: "unchanged", date: "2026-12-10", url: "https://www.ndrc.gov.cn/xwdt/xwfb/202612/t20261210_1410525.html" },
  ];
  return data;
}

test("multi-round repair needs all adjusted periods and audited no-change decisions", () => {
  const data = snapshot();
  const before = structuredClone(data);
  const complete = mergeHistory(data, hebei, hebei.notices, today);
  assert.deepEqual(complete, importVerified(data, hebei));
  assert.deepEqual(mergeHistory(complete, hebei, hebei.notices, today), complete);
  for (let i = 0; i < hebei.notices.length; i++) {
    assert.throws(() => mergeHistory(data, hebei, hebei.notices.filter((_, index) => i !== index), today), /补齐/);
  }
  assert.deepEqual(data, before);
  data.nationalAdjustment.unchangedNotices.pop();
  assert.throws(() => mergeHistory(data, hebei, hebei.notices, today), /补齐/);
  data.nationalAdjustment.unchangedNotices[0].url = "https://example.org/bulletin";
  assert.throws(() => validateSnapshot(data), /no-change source/);
});

test("no rollback, unaudited substitution, future publication or partial merge", () => {
  const data = snapshot();
  const before = structuredClone(data);
  for (const change of [
    row => { row.prices.diesel = null; },
    row => { row.url = "https://example.org/table"; },
    row => { row.requiresManualLiterReview = true; },
    row => { row.effectiveDate = "2026-12-26"; },
    row => { row.effectiveDate = "2026-11-28"; },
  ]) {
    const rows = structuredClone(hebei.notices);
    change(rows[2]);
    assert.throws(() => mergeHistory(data, hebei, rows, today));
    assert.deepEqual(data, before);
  }
  const first = mergeHistory(data, hebei, hebei.notices, today);
  const altered = structuredClone(hebei.notices);
  altered.at(-1).prices["92"] += 0.01;
  assert.throws(() => mergeHistory(first, hebei, altered, today), /冲突/);
});

test("a delayed single bulletin is accepted only if the calendar proves no missing adjustment", () => {
  const data = snapshot();
  assert.doesNotThrow(() => checkContinuity(data, "hebei", "2026-10-29", "2026-11-03"));
  assert.throws(() => checkContinuity(data, "hebei", "2026-11-12", "2026-11-13"), /中断/);
  data.nationalAdjustment.unchangedNotices = [];
  assert.throws(() => checkContinuity(data, "hebei", "2026-10-29", "2026-11-03"), /中断/);
});

test("stale official lists cannot make the previous round look freshly verified", () => {
  const initial = snapshot();
  const data = structuredClone(initial);
  data.nationalAdjustment.nextAdjustment.notice = { kind: "adjusted", date: "2026-12-24" };
  data.regions.hebei.checkedAt = today;
  const result = { data, sources: [], monitors: [{ id: "hebei", ok: true }], direct: [] };
  checkRegionalCoverage(result, initial, "2026-12-24");
  assert.equal(result.monitors[0].pending, undefined);
  checkRegionalCoverage(result, initial, today);
  assert.equal(result.monitors[0].pending, true);
  assert.equal(data.regions.hebei.checkedAt, initial.regions.hebei.checkedAt);
  checkRegionalCoverage(result, initial, "2026-12-26");
  assert.equal(result.monitors[0].ok, false);
});

test("backfill does not fetch future, previously reviewed or duplicate announcements", async () => {
  const entries = [...hebei.notices].reverse();
  const urls = [];
  const load = list => readHistory(list, async url => urls.push(url), "2026-10-30", "2026-11-27", (_, item) => item);
  assert.deepEqual(await load(entries), hebei.notices.slice(1, 3));
  assert.deepEqual(urls, hebei.notices.slice(1, 3).map(n => n.url));
  await assert.rejects(load([...entries, entries[1]]), /重复/);
  assert.ok(sichuanTitle("四川省发展和改革委员会关于降低成品油价格的通知（川发改价格〔２０２６〕531号）"));
  assert.equal(sichuanTitle("其他部门关于降低成品油价格的通知（川发改价格〔2026〕531号）"), null);
});

test("untrusted or refused requests are never retried through the publisher", async () => {
  let reads = 0;
  for (const failure of [{ category: "validation" }, { category: "tls" },
    { category: "http", status: 403 }, { category: "http", status: 429 }]) {
    const initial = snapshot("henan");
    const item = { id: "henan", ok: false, failure, error: "同日价格冲突" };
    const result = { data: structuredClone(initial), sources: [], monitors: [item], direct: [] };
    await recoverFailed(result, { monitors: [item] }, today, () => { reads++; }, true);
    assert.deepEqual(result.data, initial);
  }
  assert.equal(reads, 0);
});

test("reviewed image supplements keep distinct zone and fuel mappings", () => {
  const expected = {
    hebei: [7.79, 8.23, 7.46],
    "guizhou-zone1": [7.93, 8.37, 7.56], "guizhou-zone2": [7.96, 8.41, 7.59], "guizhou-zone3": [7.99, 8.44, 7.62],
    "qinghai-zone1": [7.75, 8.31, 7.38], "qinghai-zone2": [7.84, 8.41, 7.47], "qinghai-zone3": [7.95, 8.52, 7.58],
    "shaanxi-xian": [7.68, 8.11, 7.35], "shaanxi-midnorth": [7.68, 8.11, 7.52], "shaanxi-south": [7.76, 8.20, 7.52],
  };
  for (const [id, prices] of Object.entries(expected)) {
    const record = require("../data/verified/" + id + "-20261224.json");
    let data = snapshot(id);
    if (id === "qinghai-zone1" || id === "qinghai-zone2") {
      data = importVerified(data, require("../data/verified/" + id + "-20261029.json"));
    }
    const completed = mergeHistory(data, record, record.notices, today);
    assert.deepEqual(completed, importVerified(data, record));
    assert.deepEqual(["92", "95", "diesel"].map(k => completed.regions[id].grades[k].price), prices);
    for (const row of record.notices) {
      assert.match(row.imageSha256, /^[a-f0-9]{64}$/);
      if (id.startsWith("guizhou")) assert.match(row.dieselImageSha256, /^[a-f0-9]{64}$/);
    }
  }
});

test("publisher rediscovers missing Henan periods atomically and checks the latest FC prices", async () => {
  const data = snapshot("henan");
  const days = ["2026-10-29", "2026-11-12", "2026-11-26", "2026-12-24"];
  const pages = new Map();
  const entries = days.map((day, i) => {
    const url = "https://fgw.henan.gov.cn/2026/" + day.slice(5) + "/" + (3400000 + i) + ".html";
    const label = Number(day.slice(5, 7)) + "月" + Number(day.slice(8)) + "日";
    const line = (grade, base) => grade + "价格下调0.10元/升，由" + (base - i * 0.1).toFixed(2) +
      "元/升调整为" + (base - (i + 1) * 0.1).toFixed(2) + "元/升。";
    pages.set(url, '<p class="yTit">我省成品油价格调整</p><span>时间：' + day +
      ' 18:08</span><span>来源：价管处</span><div class="conBox">自2026年' + label +
      "24时起，我省国VIB车用乙醇汽油和国VI车用柴油最高零售价格和批发价格如下：最高零售价格：" +
      line("92号汽油", 8.62) + line("95号汽油", 9.21) + line("0号柴油", 8.29) + "最高批发价格：另附。</div>");
    return { url, day };
  });
  const latest = { url: entries.at(-1).url, publishedDate: days.at(-1), prices: { "92": 8.22, "95": 8.81, diesel: 7.89 } };
  const bundle = { monitors: [{ id: "henan", ok: true, latest }] };
  const tryRepair = async list => {
    const item = { id: "henan", ok: false, failure: { category: "validation" }, error: "公告检查中断，需补齐期间历史" };
    const result = { sources: [], direct: [], data: structuredClone(data), monitors: [item] };
    const reader = () => ({ async getText(url) {
      if (pages.has(url)) return pages.get(url);
      assert.equal(url, "https://fgw.henan.gov.cn/xwzx/tzgg/cpydj/");
      return '<div class="news-list">' + list.map(n => '<li><a href="' + n.url +
        '" target="_blank">我省成品油价格调整</a><span>' + n.day + '</span></li>').join("") + '<div id="pageArea">';
    } });
    return recoverFailed(result, bundle, today, reader, false);
  };
  const ok = await tryRepair(entries);
  assert.equal(ok.monitors[0].recovery.notices.length, 4);
  assert.equal(ok.data.regions.henan.grades.diesel.price, 7.89);
  const missing = await tryRepair(entries.slice(1));
  assert.deepEqual(missing.data, data);
  assert.match(missing.monitors[0].error, /补齐/);
  latest.prices.diesel = 7.99;
  const conflict = await tryRepair(entries);
  assert.deepEqual(conflict.data, data);
  assert.match(conflict.monitors[0].error, /冲突/);
});

test("matching article URLs cannot conceal changed, reordered or incomplete image tables", async () => {
  const { verifyReviewedImages } = require("../scripts/check-monitors.cjs");
  const record = require("../data/verified/guizhou-zone2-20261224.json");
  const { url, publishedDate, imageUrl, dieselImageUrl } = record.notices.at(-1);
  const check = imageUrls => verifyReviewedImages(record, { url, publishedDate, imageUrls },
    { getBuffer: async () => ({ buffer: Buffer.from("replacement") }) });
  await assert.rejects(check([imageUrl]), /数量/);
  await assert.rejects(check([dieselImageUrl, imageUrl]), /顺序/);
  await assert.rejects(check([imageUrl, dieselImageUrl]), /图片已替换/);
});
