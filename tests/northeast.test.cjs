"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createSnapshot } = require("./helpers/snapshot.cjs");
const { updateNortheast, validateTonnes, perLitre } = require("../scripts/automatic-northeast.cjs");
const { coefficients, parseCoefficients, season, liaoningPrices } = require("../scripts/northeast-sources.cjs");
const { problem } = require("../scripts/review-alerts.cjs");
const { requiredAfter } = require("../scripts/price-periods.cjs");
const fixture = require("./fixtures/northeast/notices.json");
const sinopec = require("./fixtures/northeast/sinopec.json");
const { parseSinopec, readSinopec, validateRetail, sourceUrl } = require("../scripts/liaoning-retail.cjs");
const south = "heilongjiang-south", north = "heilongjiang-north";
const today = "2026-12-25";

function snapshot(day = today) {
  const data = createSnapshot(south, north);
  data.checkedAt = day;
  data.nationalAdjustment.unchangedNotices = [
    { date: "2026-10-15", kind: "unchanged", url: "https://www.ndrc.gov.cn/xwdt/xwfb/202610/t20261015_1408170.html" },
    { date: "2026-12-10", kind: "unchanged", url: "https://www.ndrc.gov.cn/xwdt/xwfb/202612/t20261210_1410525.html" }
  ].filter(item => item.date <= day);
  if (day >= "2026-11-27") data.officialTonnes = { liaoning: {
    unit: "元/吨", checkedAt: "2026-11-27", notices: [structuredClone(fixture.lnPrior)]
  } };
  return data;
}

// Trimmed official article bodies and index rows, with the original image/PDF
// bytes. Nothing in these tests reads the mutable live price snapshot.
function reader(fixtures) {
  const urls = new Map(fixture.price.data.results.map(row =>
    ["https://drc.hlj.gov.cn" + row.url, "hl" + row.publishedTimeStr.slice(5, 10).replace("-", "")]));
  return hosts => ({
    async getText(url) {
      assert.ok(hosts.includes(new URL(url).hostname));
      if (url.includes(fixture.price.data.channelId)) return JSON.stringify(fixtures.price);
      if (url.includes(fixture.coeff.data.channelId)) return JSON.stringify(fixtures.coeff);
      if (url.endsWith("/c00_31936584.shtml")) return fixtures.hlsum;
      if (url.endsWith("/c00_31989630.shtml")) return fixtures.hlwin;
      if (url.endsWith("/tzgg/index.shtml")) return fixtures.ln;
      assert.ok(urls.has(url), url);
      return fixtures[urls.get(url)];
    },
    async getBuffer(url) {
      assert.ok(hosts.includes(new URL(url).hostname));
      let file = url.endsWith(".pdf") ? "ln1224.pdf" : undefined;
      for (const [address, name] of urls) {
        if (url.startsWith(address.replace(/c00_(\d+)\.shtml$/, "$1/images/"))) file = name + ".png";
      }
      assert.ok(file, url);
      return { url, buffer: fs.readFileSync(path.join(__dirname, "fixtures/northeast", file)) };
    }
  });
}

function retailSample() {
  const { page, provinceCheck, current, history } = structuredClone(sinopec);
  const province = { provinceCheck, provinceData: current, area: [] };
  const toDay = "2026年12月25日";
  return { page, selection: { data: structuredClone(province) }, current: { data: province, toDay },
    history: { data: { provinceCheck: structuredClone(provinceCheck), provinceData: history, area: [] },
      toDay, provinceId: "21" } };
}

async function run(initial, day = today, fixtures = fixture, monitors = [], readRetail = retailSample) {
  const result = { data: structuredClone(initial), monitors };
  await updateNortheast(result, initial, { reader: reader(fixtures), today: day, readRetail });
  return result;
}

test("province portal recovers both zones after FC 403 and verifies all intervening rounds", async () => {
  const initial = snapshot();
  const result = await run(initial, today, fixture, [{ id: north, ok: false, failure: { status: 403 } }]);
  assert.deepEqual(result.monitors.map(item => item.error), [undefined, undefined, undefined]);
  const northReport = result.monitors.find(item => item.id === north);
  assert.equal(northReport.fc.failure.status, 403);
  assert.equal(problem(northReport), null);
  const { data } = result;
  const history = data.regions[south].grades["92"].history.slice(-5);
  assert.deepEqual(history.map(p => [p.date, p.price]), [
    ["2026-10-30", 8.85], ["2026-11-01", 8.92], ["2026-11-13", 8.4],
    ["2026-11-27", 8.05], ["2026-12-25", 7.82]
  ]);
  assert.equal(history[0].sourceUrl, history[1].sourceUrl);
  assert.equal(data.regions[north].grades["92"].price, 7.86);
  assert.equal(data.regions[north].grades["95"].price, 8.4);
  assert.equal(data.regions[north].grades.diesel.price, 7.32);
  assert.equal(data.regions[south].priceValidThrough, "2027-04-30");
  assert.equal(data.regions[south].grades["98"].price, null);
  assert.equal(data.regions.liaoning, undefined);
  const ln = result.monitors.find(item => item.id === "liaoning");
  assert.equal(ln.automatic, true);
  assert.equal(problem(ln), null);
  assert.equal(ln.needsReview, false);
  assert.deepEqual(ln.retail.prices, { 92: 7.86, 95: 8.40, diesel: 7.35 });
  assert.equal(ln.retail.validThrough, "2027-01-08");
  assert.deepEqual(data.retailReferences.liaoning.periods.map(item => item.kind),
    ["adjusted", "unchanged", "adjusted"]);
  validateRetail(data);
  assert.deepEqual(ln.latest.retailPerTonne, { 89: 9675, 92: 10256, 95: 10836, diesel: 8635 });
  const again = await run(data);
  assert.ok(again.monitors.every(item => item.ok));
  assert.deepEqual(again.data, data);
  const changed = structuredClone(data);
  changed.officialTonnes.liaoning.notices.at(-1).prices = { 92: 7.82 };
  assert.throws(() => validateTonnes(changed), /只允许/);
  changed.officialTonnes.liaoning = data.officialTonnes.liaoning;
  changed.officialTonnes.heilongjiang.notices.at(-1).retailPerTonne[92] += 100;
  assert.throws(() => validateTonnes(changed), /与吨价/);
  const alteredHistory = structuredClone(data);
  alteredHistory.regions[north].grades.diesel.history.at(-4).price -= 0.01;
  assert.throws(() => validateTonnes(alteredHistory), /与吨价/);
});

test("season-only switch, future notices and the next actual adjustment window", async () => {
  const day = "2026-10-31";
  const before = await run(snapshot(day), day);
  assert.equal(before.data.regions[south].grades["92"].price, 8.85);
  const tomorrow = "2026-11-01";
  const after = await run(before.data, tomorrow);
  assert.equal(after.data.regions[south].effectiveLabel, "2026-11-01 00:00 起");
  assert.equal(after.data.regions[south].grades["92"].price, 8.92);
  assert.equal(after.data.regions[north].grades["92"].price, 8.97);
  assert.equal(after.data.officialTonnes.heilongjiang.notices.length, 1);
  const missing = await run(before.data, tomorrow, { ...fixture, hlwin: fixture.hlsum });
  assert.deepEqual(missing.data.regions, before.data.regions);
  const atWindow = await run(after.data, "2026-11-12");
  assert.equal(atWindow.data.regions[north].grades["92"].price, 8.97);
  const newPeriod = await run(after.data, "2026-11-13");
  assert.equal(newPeriod.data.regions[north].grades["92"].price, 8.44);
  assert.deepEqual(requiredAfter(after.data, "2026-10-29", "2026-11-13"), ["2026-11-12"]);
});

test("a missing issue or contradictory evidence never refreshes either zone", async () => {
  const day = "2026-11-13";
  const initial = snapshot(day);
  for (const alter of [
    f => { f.price.data.results.splice(2, 1); },
    f => { f.price.data.results[2].url = "https://other.invalid/price.shtml"; },
    f => { f.hl1029 = f.hl1029.replace("11035", "11036"); },
    f => { f.hl1029 = f.hl1029.replace("元/吨", "元/升"); },
    f => { f.hlwin = f.hlwin.replace("北区：", "南区："); }
  ]) {
    const f = structuredClone(fixture);
    alter(f);
    const result = await run(initial, day, f);
    assert.equal(result.monitors[0].ok, false);
    assert.deepEqual(result.data.regions, initial.regions);
  }
  const conflict = await run(initial, day, fixture, [{ id: south, ok: true, latest: {
    publishedDate: "2026-11-12", effectiveDate: day, url: "https://drc.hlj.gov.cn/other.shtml" } }]);
  assert.match(conflict.monitors[0].error, /冲突/);
  assert.deepEqual(conflict.data.regions, initial.regions);
});

test("Liaoning keeps government tonnes during an operator outage and recovers without duplicate history", async () => {
  const initial = (await run(snapshot())).data;
  const outage = async () => { throw Object.assign(new Error("timeout"), { details: { category: "timeout" } }); };
  const failed = await run(initial, "2026-12-26", fixture, [], outage);
  const report = failed.monitors.find(row => row.id === "liaoning");
  assert.equal(report.ok, false);
  assert.equal(report.tonnesVerified, true);
  assert.equal(problem(report).type, "timeout");
  assert.equal(failed.data.officialTonnes.liaoning.checkedAt, "2026-12-26");
  assert.equal(failed.data.retailReferences.liaoning.checkedAt, today);
  assert.equal(failed.data.retailReferences.liaoning.suspended, true);
  validateRetail(failed.data);
  const recovered = await run(failed.data, "2026-12-26", fixture, [], () => {
    const sample = retailSample();
    sample.current.toDay = sample.history.toDay = "2026年12月26日";
    return sample;
  });
  assert.equal(recovered.data.retailReferences.liaoning.suspended, undefined);
  assert.equal(recovered.data.retailReferences.liaoning.checkedAt, "2026-12-26");
  assert.deepEqual(recovered.data.retailReferences.liaoning.periods, initial.retailReferences.liaoning.periods);
  assert.equal(problem(recovered.monitors.find(row => row.id === "liaoning")), null);
  const conflict = await run(initial, today, { ...fixture, ln: "" });
  assert.equal(conflict.data.retailReferences.liaoning.suspended, true);
  assert.equal(conflict.monitors.find(row => row.id === "liaoning").ok, false);
});

test("operator and government dates, grade labels, units and price changes must agree", () => {
  const data = snapshot();
  data.officialTonnes.liaoning.checkedAt = today;
  data.officialTonnes.liaoning.notices.push({ publishedDate: "2026-12-24", effectiveDate: today,
    retailPerTonne: { 92: 10256, 95: 10836, diesel: 8635 } });
  const parse = (input, old) => parseSinopec(input, data, today, old);
  const original = parse(retailSample());
  assert.equal(original.sourceUrl, sourceUrl);
  assert.equal(original.periods[0].effectiveDate, "2026-11-27");
  assert.equal(original.periods[1].kind, "unchanged");
  assert.deepEqual(parse(retailSample(), original), original);
  for (const change of [
    s => { s.page = s.page.replace("元/升", "元/吨"); },
    s => { s.page = s.page.replace("0号", "-10号"); },
    s => { s.current.data.area.push({}); },
    s => { s.history.data.provinceCheck.PROVINCE_NAME = "吉林"; },
    s => { s.history.data.provinceCheck.AREA_ID = 21001; },
    s => { s.current.data.provinceCheck.CHAI_0 = "N"; },
    s => { s.selection.data.provinceData.GAS_92 = 7.88; },
    s => { s.current.toDay = "2026年12月24日"; },
    s => { s.history.data.provinceData[0].START_TIME = "2026-12-24 00:00:00"; },
    s => { s.history.data.provinceData[0].END_TIME = "2027-01-09 23:59:59"; },
    s => { s.history.data.provinceData[0].STATUS = "N"; },
    s => { s.history.data.provinceData[0].GAS_95 += .01; },
    s => { s.history.data.provinceData[0].CHECHAI_0_STATUS *= -1; },
    s => { s.history.data.provinceData[0].GAS_92 = 0; },
    s => { s.history.data.provinceData[0].CHECHAI_0 = 8635; },
    s => { s.history.data.provinceData.splice(1, 1); },
    s => { s.history.data.provinceData.splice(1, 0, s.history.data.provinceData[0]); }
  ]) {
    const sample = retailSample();
    change(sample);
    assert.throws(() => parse(sample), /中石化|辽宁/);
  }
  const altered = structuredClone(original);
  altered.periods.at(-1).prices[92] += 0.01;
  assert.throws(() => parse(retailSample(), altered), /同日/);
  assert.throws(() => validateRetail({ ...data, retailReferences: { liaoning: altered } }), /调幅/);
  data.officialTonnes.liaoning.notices.at(-1).retailPerTonne.diesel = 9500;
  assert.throws(() => parse(retailSample()), /方向冲突/);
  data.nationalAdjustment.unchangedNotices = [];
  assert.throws(() => parse(retailSample()), /调价依据/);
});

test("a short new-year list must join the verified period without gaps or a recalculated price", () => {
  const input = retailSample();
  const data = snapshot();
  const tonnes = data.officialTonnes.liaoning;
  tonnes.checkedAt = today;
  tonnes.notices.push({ publishedDate: "2026-12-24", effectiveDate: today,
    retailPerTonne: { 92: 10256, 95: 10836, diesel: 8635 } });
  const previous = parseSinopec(input, data, today);
  tonnes.checkedAt = "2027-01-09";
  data.nationalAdjustment.unchangedNotices.push({ date: "2027-01-08", kind: "unchanged" });
  input.history.toDay = input.current.toDay = "2027年1月9日";
  input.history.data.provinceData = [input.history.data.provinceData[0]];
  const row = input.history.data.provinceData[0];
  Object.assign(row, { PERIOD_ID: 179, STR_START_DATE: "2027-01-08", queryDate: "2027-01-09",
    START_TIME: "2027-01-09 00:00:00", END_TIME: "2027-01-22 23:59:59",
    GAS_92_STATUS: 0, GAS_95_STATUS: 0, CHECHAI_0_STATUS: 0 });
  input.selection.data.provinceData = input.current.data.provinceData = row;
  const result = parseSinopec(input, data, tonnes.checkedAt, previous);
  assert.equal(result.periods.at(-1).kind, "unchanged");
  assert.deepEqual(result.periods.at(-1).prices, previous.periods.at(-1).prices);
  assert.throws(() => parseSinopec(input, data, tonnes.checkedAt), /调幅基准/);
  row.GAS_92 += .01;
  assert.throws(() => parseSinopec(input, data, tonnes.checkedAt, previous), /调幅/);
});

test("Sinopec uses a fresh public province selection, rejects redirects and keeps session data out of the snapshot", async () => {
  const sample = retailSample();
  const calls = [];
  const fetcher = async (url, options) => {
    assert.equal(new URL(url).origin, "https://cx.sinopecsales.com");
    assert.equal(options.redirect, "error");
    const name = url.split("/").at(-1);
    calls.push(name);
    if (name === "initCpb") return new Response(sample.page);
    if (name === "switchProvince") {
      assert.equal(options.method, "POST");
      assert.deepEqual(JSON.parse(options.body), { provinceId: "21" });
      assert.equal(options.headers.Cookie, undefined);
      return Response.json(sample.selection, { headers: { "set-cookie": "SESSION=test-region; Path=/; Secure" } });
    }
    assert.equal(options.headers.Cookie, "SESSION=test-region");
    return Response.json(name === "initMainData" ? sample.current : sample.history);
  };
  const input = await readSinopec(fetcher);
  assert.deepEqual(input, sample);
  assert.deepEqual(calls, ["initCpb", "switchProvince", "initMainData", "initOilPrice"]);
  assert.doesNotMatch(JSON.stringify(input), /test-region/);
  await assert.rejects(readSinopec(async () => new Response("denied", { status: 403 })), /403/);
});

test("calendar bounds and exact half-up cents", () => {
  assert.equal(season("2027-04-30").from, "2026-11-01");
  assert.equal(season("2027-05-01").through, "2027-10-31");
  assert.throws(() => parseCoefficients(fixture.hlwin, "https://drc.hlj.gov.cn/drc/c111433/202610/c00_31989630.shtml",
    season("2027-05-01")), /适用期/);
  const prices = perLitre({ 92: 9606, 95: 9600, diesel: 9599 }, { 92: 1200, 95: 1200, diesel: 1200 });
  assert.deepEqual(prices, { 92: 8.01, 95: 8, diesel: 8 });
});

test("commission announcements recover a failed coefficient search but never a conflicting result", async () => {
  const direct = { async getText(url) {
    if (url.includes("/common/search/")) throw Object.assign(new Error("403"), { details: { category: "http" } });
    if (url.endsWith("common_list.shtml")) return '<a target="_blank" href="/drc/c111433/202610/c00_31989630.shtml" ' +
      'title="关于公布全省2026年11月至2027年4月<br>成品油吨升折算系数的通知">';
    return fixture.hlwin;
  } };
  const [period] = await coefficients(direct, [today], []);
  assert.equal(period.north.diesel, 1179.29);
  assert.equal(period.south[92], 1310.72);
  const altered = structuredClone(fixture);
  altered.coeff.data.results[0].publishedTimeStr = "2026-10-31 10:05:00";
  await assert.rejects(coefficients(reader(altered)(["www.hlj.gov.cn", "drc.hlj.gov.cn"]), [today], [period]), /冲突/);
});

test("Liaoning validates linked pagination and rejects a missing price window", async () => {
  const paged = reader(fixture)(["fgw.ln.gov.cn"]);
  paged.getText = async url => url.endsWith("index.shtml") ?
    '<a tagname="/fgw/index/tzgg/97102a86-2.shtml">下一页</a>' : fixture.ln;
  const items = await liaoningPrices(paged, ["2026-12-24"], today);
  assert.equal(items[0].retailPerTonne.diesel, 8635);
  await assert.rejects(liaoningPrices(paged, ["2026-12-10", "2026-12-24"], today), /分页|日期|生效/);
});
