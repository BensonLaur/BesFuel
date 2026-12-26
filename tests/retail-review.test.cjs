"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const sample = require("./fixtures/northeast/sinopec.json");
const { provinces, plans, pilot } = require("../scripts/sinopec-areas.cjs");
const { parseProvince, project, grades } = require("../scripts/sinopec.cjs");
const { digest, validateNational, xinjiangTable } = require("../scripts/national-sources.cjs");
const { compareNational, checkPeers, validateComparisons, assess } = require("../scripts/retail-review.cjs");
const { hubeiTable, hubeiLinks, decodeNotice, gansuFile, gansuLinks } = require("../scripts/regional-tables.cjs");

const today = "2026-12-26";
const prices = { 92: 7.86, 95: 8.4, diesel: 7.35 };
const page = sample.page + "<li>E92号汽油{{oliprice.E92}}(元/升)</li><li>E95号汽油{{oliprice.E95}}(元/升)</li>";

// Use the committed public data shape with synthetic common prices so the
// tests remain independent of today's production snapshot and network.
function input(code) {
  const spec = provinces[code];
  function info(area, name = "", scope = "", level = "1") {
    return { ...sample.provinceCheck, PROVINCE_ID: Number(code), PROVINCE_NAME: spec.name, AREA_ID: area,
      AREA_NAME: name, AREA_DESC: scope, AREA_LEVEL: level, ...(code === "41" ?
        { GAS_92: "N", GAS_95: "N", E92: "Y", E95: "Y" } : {}) };
  }
  function data(history) {
    function rows(area) {
      const values = (history ? sample.history.slice(0, 2) : [sample.current]).map(row => {
        const copy = { ...row, PROVINCE_ID: Number(code), AREA_ID: area };
        if (code === "41") {
          for (const key of ["92", "95", "92_STATUS", "95_STATUS"]) {
            copy["E" + key] = copy["GAS_" + key];
            delete copy["GAS_" + key];
          }
        }
        return copy;
      });
      return history ? values : values[0];
    }
    const n = Number(code) * 1000;
    return { provinceCheck: info(n, "", spec.scope), provinceData: spec.areas ? null : rows(n),
      area: (spec.areas || []).map(({ area, name, scope }) =>
        ({ areaCheck: info(area, name, scope, "2"), areaData: rows(area) })) };
  }
  const toDay = "2026年12月26日";
  return { page, selection: { data: data(false) }, current: { data: data(false), toDay },
    history: { provinceId: code, data: data(true), toDay } };
}

function region(date, values) {
  return { name: "测试", effectiveLabel: date === "2026-12-25" ? "2026-12-24 24:00 起" : "2026-11-26 24:00 起",
    grades: Object.fromEntries(grades.map(g => [g, { price: values[g], history: [{ price: values[g], date }] }])) };
}
function scenario() {
  const raw = Object.fromEntries(Object.keys(provinces).map(code => [code, input(code)]));
  const regions = Object.fromEntries(Object.keys(provinces).flatMap(plans).filter(p =>
    !["liaoning", "xinjiang-urumqi"].includes(p.id)).map(p => [p.id, region("2026-12-25", prices)]));
  const data = { regions, checkedAt: today, nationalAdjustment: {
    nextAdjustment: { notice: { kind: "adjusted", date: "2026-12-24" } },
    unchangedNotices: [{ date: "2026-12-10", kind: "unchanged" }] },
  retailReferences: { liaoning: { checkedAt: today, periods: [{ prices }] } } };
  const tonnes = { id: "xinjiang", ok: true, notices: [
    { url: "https://xjdrc.xinjiang.gov.cn/xjfgw/c108396/202612/cb4df4c210634b4b9edd797abc25272f.shtml", date: "2026-12-24", tonnes: { 92: 10022, 95: 10590, diesel: 8530 } },
    { url: "https://xjdrc.xinjiang.gov.cn/xjfgw/c108396/202611/caf3f0ae07994ad686b4c8d4d4731714.shtml",
      date: "2026-11-26", tonnes: { 92: 10314, 95: 10898, diesel: 8800 } }
  ] };
  return { result: { data }, evidence: { raw, tonnes } };
}

test("31 selectors map to 44 government comparisons plus two enterprise references", () => {
  const { result, evidence } = scenario();
  const government = structuredClone(result.data.regions);
  const checks = compareNational(result, evidence, today);
  assert.deepEqual(checks.filter(i => !i.ok), []);
  assert.equal(Object.keys(evidence.raw).length, 31);
  assert.equal(new Set(checks.map(r => r.id)).size, 46);
  assert.equal(checks.filter(r => r.mode === "matched").length, 44);
  assert.equal(checks.filter(r => r.mode === "reference").length, 2);
  const { quotes } = result.data.sinopec;
  assert.equal(quotes["shaanxi-xian"].diesel, 61006);
  assert.equal(quotes["shaanxi-midnorth"].diesel, 61005);
  assert.equal(quotes["shaanxi-south"].gas, 61007);
  assert.equal(quotes["xinjiang-urumqi"].gas, 65000);
  for (const id of ["xinjiang-karamay-main", "xinjiang-dushanzi", "sichuan-zone3"]) assert.ok(!quotes[id]);
  assert.deepEqual(result.data.regions, government);
  assert.equal(pilot.length, 8);
});

test("switch and history must agree on price, province, period, date, unit and scope", () => {
  for (const edit of [
    x => x.page = x.page.replaceAll("元/升", "元/吨"),
    x => x.selection.data.provinceData.GAS_92++,
    x => x.current.data.provinceCheck.PROVINCE_ID = 21,
    x => x.current.data.provinceCheck.AREA_DESC = "",
    x => x.current.data.provinceCheck.CHAI_0 = "N",
    x => x.current.data.provinceData.CHECHAI_0 = undefined,
    x => x.history.data.provinceData[0].END_TIME = "2027-02-08 23:59:59",
    x => x.history.data.provinceData[1].GAS_95++,
    x => x.history.data.provinceData[0].PERIOD_ID++,
    x => x.history.toDay = "2026年12月25日"
  ]) {
    const view = input("65");
    edit(view);
    assert.throws(() => parseProvince("65", view, today));
  }
  const view = input("41");
  view.current.data.provinceData.GAS_92 = 99;
  assert.equal(parseProvince("41", view, today)[0].prices[92], prices[92]);
  view.selection.data.provinceCheck.E92 = "N";
  assert.throws(() => parseProvince("41", view, today));
});

test("same-day equal duplicates are collapsed, conflicting prices and broken year joins fail closed", () => {
  const view = input("34");
  const rows = view.history.data.provinceData;
  rows.push({ ...rows[1], GAS_92_STATUS: 0 });
  const [prior] = parseProvince("34", view, today);
  rows[2].GAS_92++;
  assert.throws(() => parseProvince("34", view, today), /同日/);
  rows.length = 1;
  assert.throws(() => parseProvince("34", view, today), /前期/);
  assert.deepEqual(parseProvince("34", view, today, { anhui: prior }), [prior]);
  prior.prices[92]++;
  assert.throws(() => parseProvince("34", view, today, { anhui: prior }), /同日/);
});

test("only a verified transition can bridge a government outage, and recovery removes the backup", () => {
  const { result, evidence } = scenario();
  const old = { 92: 8.08, 95: 8.64, diesel: 7.58 };
  const { regions } = result.data;
  for (const id of [...pilot, "hebei"]) regions[id] = region("2026-11-27", old);
  regions.shanghai.grades["92"].price++;
  const before = structuredClone(regions);
  const audits = compareNational(result, evidence, today);
  assert.equal(audits.filter(r => r.mode === "backup").length, 7);
  assert.equal(audits.find(r => r.id === "sinopec-hebei").mode, "unavailable");
  assert.ok(!audits.find(r => r.id === "sinopec-shanghai").ok);
  assert.deepEqual(regions, before);
  regions.beijing = region("2026-12-25", prices);
  compareNational(result, evidence, today);
  assert.equal(result.data.sinopec.quotes.beijing.mode, "matched");
  regions.beijing.grades["95"].price += .01;
  const conflict = compareNational(result, evidence, today).find(r => r.id === "sinopec-beijing");
  assert.match(conflict.error, /冲突/);
  assert.ok(!result.data.sinopec.quotes.beijing);
  assert.equal(regions.beijing.grades["95"].price, prices[95] + .01);
});

test("a failed province, insufficient peers, or Xinjiang direction conflict cannot replace a government price", () => {
  const { result, evidence } = scenario();
  evidence.raw["11"] = { ok: false, error: "offline", failure: { category: "timeout" } };
  evidence.tonnes.notices[0].tonnes.diesel = 9000;
  const checks = compareNational(result, evidence, today);
  assert.equal(checks.filter(r => !r.ok).length, 2);
  const { quotes } = result.data.sinopec;
  assert.ok(!quotes.beijing && !quotes["xinjiang-urumqi"]);
  const q = quotes.shanghai;
  assert.equal(checkPeers(q, [q]), false);
  assert.throws(() => checkPeers({ ...q, changes: { ...q.changes, diesel: .81 } }, Object.values(quotes)), /调幅/);
  assert.throws(() => checkPeers({ ...q, changes: { ...q.changes, diesel: -.72 } }, Object.values(quotes)), /调幅/);
  q.mode = "backup";
  assert.throws(() => validateComparisons(result.data));
});

test("FC relay strips personal metadata and rejects mixed adapters, missing and duplicate provinces", () => {
  const raw = input("11");
  raw.current.data.provinceData.CREATE_BY = "private";
  raw.history.data.provinceData[0].AIPAO_GAS_98 = 15;
  assert.doesNotMatch(JSON.stringify(project(raw)), /private|AIPAO/);
  const value = { today, version: 1, digest: digest(),
    operator: { results: Object.keys(provinces).map(id => ({ id, ok: true })) },
    governments: [{ id: "hubei", ok: true }, { id: "gansu", ok: true }], xinjiang: { id: "xinjiang", ok: true } };
  const validate = () => validateNational({ startedAt: today + "T04:00:00Z", nationalSources: value });
  assert.equal(validate(), value);
  value.digest = "stale";
  assert.throws(validate);
  value.digest = digest();
  value.operator.results[1].id = "11";
  assert.throws(validate);
  value.operator.results.pop();
  assert.throws(validate);
});

test("Hubei indexes use live notices and require matching desktop/mobile retail litre columns", () => {
  const url = "https://fgw.hubei.gov.cn/fbjd/zc/zcwj/gg/202612/t20261224_6153247.shtml";
  const row = { channel: "公告", PUBLISHER: "价格管理处", EFFECTIVESTATE: "有效", URL: url,
    FILENAME: "2026年12月24日24时起 湖北成品油价格调整", PUBDATE: "2026-12-24" };
  const [entry] = hubeiLinks(JSON.stringify({ data: [row] }), today);
  const cells = [
    ["品名规格", "品质比率", "最高批发价", "最高零售价"],
    ["送货", "不送货", "吨价", "升价"],
    ["92号汽油（ⅥB）", 106, 9964, 9900, 10282, 7.81],
    ["95号汽油（ⅥB）", 112, 10528, 10461, 10864, 8.36],
    ["0号柴油（Ⅵ）", 100, 8360, 8300, 8660, 7.45],
    ["-10号柴油（Ⅵ）", 106, 8862, 8798, 9180, 7.95]
  ];
  const table = makeTable(cells);
  const header = "湖北省发展和改革委员会 发布机构：价格管理处 " + row.FILENAME + " 自2026年12月24日24时起";
  assert.deepEqual(hubeiTable(entry, header + table + table).prices, { 92: 7.81, 95: 8.36, diesel: 7.45 });
  for (const html of [table, header + table.replace("升价", "吨价"), header + table + table.replace("7.81", "7.91"),
    header + table.replace("0号柴油", "-20号柴油"), header.replace("自2026", "自2027") + table]) {
    assert.throws(() => hubeiTable(entry, html));
  }
  row.URL = "https://other.example.org/page";
  assert.throws(() => hubeiLinks(JSON.stringify({ data: [row] }), today));
});

function makeTable(cells) {
  return "<table>" + cells.map(row => "<tr><td>" + row.join("</td><td>") + "</td></tr>").join("") + "</table>";
}

test("Gansu binds the government article to one allowlisted PDF and checks byte integrity before extraction", async () => {
  const url = "https://www.gsei.com.cn/attachment/cms/item/2026_12/25_09/dbea842ac18f449b.pdf";
  const title = "我省按国家规定调整成品油最高批发价格和最高零售价格";
  const [entry] = gansuLinks('<a href="https://www.gsei.com.cn/html/1668/2026-12-25/content-724559.html">' + title + "</a>", today);
  const article = title + ' 时间：2026-12-25 来源：价格处 自2026年12月25日零时起<a href="' +
    url + '">甘肃省成品油最高批发、零售价格表.pdf</a>';
  const reader = { getText: async () => article, getBuffer: async () => ({ buffer: Buffer.from("%PDF-1.7") }) };
  const notice = await gansuFile(entry, reader);
  assert.equal(notice.effectiveDate, "2026-12-25");
  assert.equal(notice.publishedDate, "2026-12-24");
  assert.throws(() => decodeNotice("gansu", { ...notice, sha256: "x" }), /校验失败/);
  for (const wrong of [article.replace("价格处", "未知"), article.replace("25日", "23日"),
    article.replace("www.gsei.com.cn", "other.example.org"), article + article]) {
    await assert.rejects(gansuFile(entry, { ...reader, getText: async () => wrong }));
  }
});

test("Xinjiang reads only the labelled retail tonne rows and does not infer a city price", () => {
  const title = "自治区汽柴油最高批发、零售价格表（单位：元/吨）";
  const html = "自2026年12月24日24时起执行" + makeTable([[title], ["油品名称", "汽油（国ⅥA）"],
    ["89#", "92#", "95#"], ["品质比率"], ["最高零售价", 9455, 10022, 10590],
    ["油品名称", "柴油（国Ⅵ）"], ["0#", "+5#", "-10#"], ["品质比率"], ["最高零售价", 8530, 8359, 9042]]);
  const url = "https://xjdrc.xinjiang.gov.cn/xjfgw/c108396/202612/cb4df4c210634b4b9edd797abc25272f.shtml";
  assert.deepEqual(xinjiangTable(html, url).tonnes, { 92: 10022, 95: 10590, diesel: 8530 });
  assert.throws(() => xinjiangTable(html.replace("元/吨", "元/升"), url));
  assert.throws(() => xinjiangTable(html.replace("最高零售价", "最高批发价"), url));
  assert.throws(() => xinjiangTable(html.replace("0#", "-20#"), url));
});

test("no-change periods use the last verified government decision and never invent a price point", () => {
  const { result, evidence } = scenario();
  const q = parseProvince("11", evidence.raw["11"], today)[0];
  const old = region("2026-11-27", prices);
  result.data.regions.beijing = old;
  result.data.nationalAdjustment.unchangedNotices.push({ date: "2026-12-24", kind: "unchanged" });
  q.changes = { 92: 0, 95: 0, diesel: 0 };
  assert.equal(assess(result.data, q, today, "unchanged", true), "matched");
  assert.equal(old.grades[92].history.length, 1);
});

test("outage disables current references, preserves only audit anchors and recovers after history rollover", () => {
  const { result, evidence } = scenario();
  compareNational(result, evidence, today);
  const previous = structuredClone(result.data.sinopec.urumqiHistory);
  const retry = structuredClone(evidence);
  evidence.raw["65"] = { ok: false, error: "connection timeout" };
  compareNational(result, evidence, today);
  assert.ok(!result.data.sinopec.quotes["xinjiang-urumqi"]);
  assert.ok(result.data.sinopec.anchors["xinjiang-urumqi"]);
  assert.deepEqual(result.data.sinopec.urumqiHistory, previous);
  retry.raw["65"].history.data.provinceData.length = 1;
  compareNational(result, retry, today);
  assert.equal(result.data.sinopec.quotes["xinjiang-urumqi"].mode, "reference");
  assert.deepEqual(result.data.sinopec.urumqiHistory, previous);
  assert.ok(!result.data.sinopec.anchors);
});

test("detected exceptions do not supply the last peer needed to enable a backup", () => {
  const { result, evidence } = scenario();
  const included = ["11", "12", "13", "14", "15", "21", "22", "23", "31", "32", "33"];
  for (const code of Object.keys(evidence.raw)) {
    if (!included.includes(code)) evidence.raw[code] = { ok: false, error: "offline" };
  }
  result.data.regions.beijing = region("2026-11-27", { 92: 8.08, 95: 8.64, diesel: 7.58 });
  result.data.regions.zhejiang.grades[92].price += .01;
  compareNational(result, evidence, today);
  assert.equal(result.data.sinopec.quotes.beijing.mode, "unavailable");
  assert.equal(result.data.sinopec.quotes.zhejiang, undefined);
});
