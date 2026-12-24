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

async function run(initial, day = today, fixtures = fixture, monitors = []) {
  const result = { data: structuredClone(initial), monitors };
  await updateNortheast(result, initial, { reader: reader(fixtures), today: day });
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
  assert.match(problem(ln).detail, /仍缺官方升价/);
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
