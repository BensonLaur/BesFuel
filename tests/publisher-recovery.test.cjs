"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createSnapshot } = require("./helpers/snapshot.cjs");
const { recoverFailed, supports } = require("../scripts/recover-regions.cjs");
const { loadModules } = require("../scripts/cloud-bundle.cjs");
const { GROUPS } = require("../scripts/cloud-evidence.cjs");
const { AUTOMATIC_MONITORS, IMAGE_MONITORS, recoverableRelayFailure, sharedReader } = require("../scripts/recovery-policy.cjs");
const { planAlerts } = require("../scripts/review-alerts.cjs");
const { prepareNational } = require("../scripts/retail-review.cjs");
const { digest } = require("../scripts/national-sources.cjs");
const { provinces } = require("../scripts/sinopec-areas.cjs");
const { validateSnapshot } = require("../scripts/validate-data.cjs");

const today = "2026-12-26";
const list = "https://fgw.weihai.gov.cn/col/col53887/index.html";
const article = "https://fgw.weihai.gov.cn/art/2026/12/24/art_53887_6836346.html";
const prices = { 92: 7.76, 95: 8.32, diesel: 7.37 };

// Reduced from the 2026-12-26 FC failure and the corresponding Weihai
// bulletin. Keep both the no-change gap and the competing winter grade.
function offline(id) {
  return { id, ok: false, error: "fetch failed: ENETUNREACH", failure: { category: "network",
    status: null, causes: [{ code: "ENETUNREACH", message: "connect ENETUNREACH" }] } };
}
function shandong() {
  const data = createSnapshot("shandong");
  const region = data.regions.shandong;
  const url = "https://fgw.weihai.gov.cn/art/2026/11/26/art_53887_6770765.html";
  region.checkedAt = data.checkedAt = "2026-12-24";
  region.effectiveLabel = "2026-11-26 24:00 起";
  region.source.url = url;
  for (const [grade, price] of Object.entries({ 92: 7.98, 95: 8.56, diesel: 7.60 })) {
    region.grades[grade] = { price, history: [{ price, date: "2026-11-27", sourceUrl: url }] };
  }
  data.nationalAdjustment.unchangedNotices = [{ date: "2026-12-10", kind: "unchanged",
    url: "https://www.ndrc.gov.cn/xwdt/xwfb/202612/t20261210_1410525.html" }];
  return validateSnapshot(data);
}
function shandongReader(change = html => html) {
  const title = "2026年12月24日24时起，我省成品油价格按机制下调";
  const body = `<meta name="ArticleTitle" content="${title}"><meta name="PubDate" content="2026-12-24 15:26">
    自2026年12月24日24时起 山东省成品油最高批发价格和零售价格表
    <table><tr><td>品种</td><td>最高零售价格</td><td>最高批发价格</td></tr>
    <tr><td>元/升</td><td>合同约定配送的</td><td>合同未约定配送的</td></tr>
    <tr><td>92号</td><td>7.76</td><td>9966</td><td>9915</td></tr>
    <tr><td>95号</td><td>8.32</td><td>10547</td><td>10493</td></tr>
    <tr><td>0号</td><td>7.37</td><td>8345</td><td>8302</td></tr>
    <tr><td>－10号</td><td>7.79</td><td>8864</td><td>8818</td></tr></table>`;
  return () => ({ async getText(url) {
    if (url === list) return change(`价格信息<a href="${article}">${title}</a><span>2026-12-24</span>`);
    assert.equal(url, article);
    return change(body);
  } });
}
async function repair(data, reader, date = today) {
  const item = offline("shandong");
  item.failure.url = list;
  const bundle = { monitors: [structuredClone(item)] };
  const result = { data, sources: [], monitors: [item], direct: [] };
  await recoverFailed(result, bundle, date, reader);
  assert.equal(bundle.monitors[0].ok, false, "original relay evidence stays intact");
  return result;
}

test("Shandong ENETUNREACH recovers the three official grades once and clears the alert streak", async () => {
  const initial = shandong();
  const previous = planAlerts({ version: 1, results: [offline("shandong")] }, undefined, "1");
  const result = await repair(initial, shandongReader());
  const [report] = result.monitors;
  assert.ok(report.ok && report.automatic && !report.needsReview);
  assert.equal(report.transport, "GitHub");
  assert.equal(report.recovery.failure.causes[0].code, "ENETUNREACH");
  assert.equal(report.failure, undefined);
  assert.equal(report.latest.url, article);
  assert.deepEqual(report.latest.prices, prices);
  assert.equal(result.data.regions.shandong.checkedAt, today);
  assert.equal(initial.regions.shandong.checkedAt, "2026-12-24");
  assert.equal(result.data.regions.shandong.grades.diesel.history.length, 2);
  const repeat = await repair(result.data, shandongReader());
  assert.deepEqual(repeat.data, result.data);
  assert.equal(repeat.monitors[0].recovery.notices.length, 0);
  const after = planAlerts({ version: 1, results: [report] }, previous.state, "2");
  assert.equal(after.state.entries.shandong.consecutive, 0);
  assert.deepEqual(after.summary.active, []);
});

test("a missing round, untrusted title/host, wrong unit, absent grade, future or same-day conflict stays atomic", async () => {
  const current = (await repair(shandong(), shandongReader())).data;
  for (const edit of [s => s.replace("元/升", "元/吨"), s => s.replace("0号", "1号"),
    s => s.replace("7.37", "7.38"), s => s.replace("fgw.weihai.gov.cn", "example.org"),
    s => s.replace("成品油价格按机制下调", "成品油价格待定")]) {
    const result = await repair(structuredClone(current), shandongReader(edit));
    assert.equal(result.monitors[0].ok, false);
    assert.equal(result.monitors[0].failure.category, "validation");
    assert.deepEqual(result.data, current);
  }
  const gap = shandong();
  delete gap.nationalAdjustment.unchangedNotices;
  const missed = await repair(structuredClone(gap), shandongReader());
  assert.match(missed.monitors[0].error, /需补齐/);
  assert.deepEqual(missed.data, gap);
  const early = await repair(shandong(), shandongReader(), "2026-12-24");
  assert.equal(early.monitors[0].ok, false);
  assert.deepEqual(early.data, shandong());
});

test("only transient transport failures use a publisher retry and failed retries do not refresh dates", async () => {
  for (const failure of [{ category: "http", status: 403 }, { category: "http", status: 429 },
    { category: "validation" }, { category: "tls" }, { category: "network", causes: [{ code: "CERT_HAS_EXPIRED" }] }]) {
    const item = { ...offline("shandong"), failure };
    const initial = shandong();
    await recoverFailed({ sources: [], direct: [], monitors: [item], data: initial }, { monitors: [item] }, today,
      () => { throw new Error("no request allowed"); });
    assert.equal(item.recovery, undefined);
    assert.deepEqual(initial, shandong());
  }
  for (const failure of [{ category: "http", status: 503 }, { category: "dns" }, { category: "timeout" }]) {
    assert.equal(recoverableRelayFailure({ ok: false, failure }), true);
  }
  let calls = 0;
  const failed = await repair(shandong(), () => ({ async getText() {
    calls++;
    throw Object.assign(new Error("offline"), { details: { category: "timeout" } });
  } }));
  assert.equal(calls, 1);
  assert.equal(failed.monitors[0].recovery.retryError, "offline");
  assert.equal(failed.monitors[0].failure.category, "network");
  assert.deepEqual(failed.data, shandong());
});

test("all reviewed source families have an explicit route and unknown IDs cannot load adapters", () => {
  const specialized = new Set([...IMAGE_MONITORS, ...Object.values(GROUPS).flat(),
    "heilongjiang-north", "heilongjiang-south", "liaoning"]);
  for (const source of loadModules("sources")) assert.ok(supports(source.id), source.id);
  for (const id of AUTOMATIC_MONITORS) assert.ok(supports(id), id);
  for (const { id } of loadModules("monitors")) assert.ok(supports(id) || specialized.has(id), id);
  for (const id of ["hainan", "jiangxi"]) assert.ok(supports(id));
  for (const id of ["new-province", "../monitors/shandong", "hebei", "liaoning"]) assert.ok(!supports(id));
});

test("publisher cache is scoped to a hostname grant, shares failures and separates bytes from text", async () => {
  let calls = 0;
  const read = sharedReader(() => ({ getText() { calls++; return "text"; },
    getBuffer() { calls++; throw new Error("network"); } }));
  const a = read(["a", "b"]);
  const b = read(["b", "a"]);
  await Promise.all([a.getText("same"), b.getText("same")]);
  await assert.rejects(a.getBuffer("same"));
  await assert.rejects(b.getBuffer("same"));
  await read(["a"]).getText("same");
  assert.equal(calls, 3);
});

test("Hainan temporary failure reuses the retail column and surcharge checks", async () => {
  const last = require("../data/verified/hainan.json").notices.at(-1);
  const article = fs.readFileSync(path.join(__dirname, "fixtures/automatic/hainan.html"), "utf8");
  for (const changed of [false, true]) {
    const data = createSnapshot("hainan");
    data.regions.hainan.checkedAt = "2026-09-25";
    const result = { data, sources: [], monitors: [], direct: [offline("hainan")] };
    await recoverFailed(result, { monitors: [] }, "2026-09-26", () => ({ async getText(url) {
      if (url === last.url) return changed ? article.replace("1.05", "1.10") : article;
      return '<a href="' + last.url + '">海南省成品油价格按机制调整</a>';
    } }));
    assert.equal(result.direct[0].ok, !changed, result.direct[0].error);
    assert.equal(result.data.regions.hainan.checkedAt, changed ? "2026-09-25" : "2026-09-26");
  }
});

test("supplemental FC refusals are reported without re-fetching or trusting them", async () => {
  const refused = id => ({ id, ok: false, error: "access denied", failure: { category: "http", status: 403 } });
  const result = { data: createSnapshot(), direct: [] };
  const bundle = { startedAt: today + "T01:45:00Z", nationalSources: { today, version: 1, digest: digest(),
    governments: ["hubei", "gansu"].map(refused), xinjiang: refused("xinjiang"),
    operator: { results: Object.keys(provinces).map(refused) } } };
  const evidence = await prepareNational(result, bundle, today);
  assert.deepEqual(evidence.retried, []);
  assert.equal(evidence.tonnes.failure.status, 403);
  assert.equal(evidence.raw["37"].failure.status, 403);
  assert.deepEqual(result.direct.map(i => i.failure.status), [403, 403]);
});

test("a new image still needs approval, and a replaced government image never refreshes its date", async () => {
  const audited = require("../data/verified/hebei-20261224.json").notices.at(-1);
  for (const changed of [true, false]) {
    const data = createSnapshot("hebei");
    const before = structuredClone(data);
    const result = { data, monitors: [offline("hebei")], sources: [], direct: [] };
    const title = "关于调整成品油价格的公告（2026年第22号）";
    const day = changed ? audited.publishedDate : "2026-12-23";
    const url = changed ? audited.url : audited.url.replace("20261224", "20261223");
    const image = changed ? audited.imageUrl : audited.imageUrl.replace("20261224", "20261223");
    const list = `<li><a href="${url}" title="${title}">${title}</a><span class="date">${day}</span></li>`;
    const page = `<div class="my_conbox"><h1>${title}</h1>
      <p class="sjly13s">来源：能源价格处 时间：${day} 15:46</p>
      <div class="my_conboxzw songti" id="zoom"><img src="${image}"/></div><div class="rgtbar_erji_link"></div>`;
    await recoverFailed(result, { monitors: [] }, today, () => ({
      getText: async u => u === url ? page : list, getBuffer: async () => ({ buffer: Buffer.from("changed bytes") })
    }));
    const [item] = result.monitors;
    if (changed) {
      assert.equal(item.ok, false);
      assert.match(item.error, /图片已替换/);
    } else {
      assert.ok(item.ok && item.needsReview && !item.automatic, item.error);
    }
    assert.deepEqual(result.data, before);
  }
});

test("shared Yunnan PDF is rediscovered once, pinned to successful siblings and parsed into separate grades", async () => {
  const { applyDocuments } = require("../scripts/automatic-documents.cjs");
  const { collectEvidence } = require("../scripts/cloud-evidence.cjs");
  const fixture = require("./helpers/recovery.cjs");
  const day = "2026-10-31";
  const initial = createSnapshot(...Object.values(GROUPS).flat());
  initial.checkedAt = "2026-10-29";
  initial.nationalAdjustment.unchangedNotices = [{ date: "2026-10-15", kind: "unchanged",
    url: "https://www.ndrc.gov.cn/xwdt/xwfb/202610/t20261015_1408170.html" }];
  const all = Object.values(GROUPS).flat();
  const monitors = await Promise.all(all.map(async id => {
    if (!GROUPS.yunnan.includes(id) || id === "yunnan-zone3") return offline(id);
    const latest = await require("../scripts/monitors/" + id + ".cjs").collect({ ...fixture.reader(), today: day });
    return { id, latest, ok: true };
  }));
  const bundle = { startedAt: day + "T08:00:00Z", monitors };
  bundle.evidence = await collectEvidence(bundle, () => fixture.reader());
  let pdfReads = 0;
  const retryReader = hosts => {
    if (hosts[0] !== "yndrc.yn.gov.cn") throw new Error("unrelated group");
    const reader = fixture.reader();
    return { ...reader, getBuffer: async url => {
      if (url.endsWith(".pdf")) pdfReads++;
      return reader.getBuffer(url);
    } };
  };
  const replay = async input => applyDocuments(input, initial, structuredClone(initial), input.monitors, {
    retryReader, parse: async (group, doc) => {
      assert.equal(group, "yunnan");
      assert.equal(doc.url, monitors.find(m => m.ok).latest.pdfUrl);
      return Object.fromEntries(GROUPS.yunnan.map(id =>
        [id, require("../data/verified/" + id + "-20261029.json").notices.at(-1).prices]));
    }
  });
  const success = await replay(bundle);
  for (const id of GROUPS.yunnan) {
    const row = success.monitors.find(m => m.id === id);
    assert.ok(row.ok && row.automatic && row.recovery.attempted && row.transport === "GitHub", row.error);
    assert.equal(row.failure, undefined);
    assert.equal(success.data.regions[id].checkedAt, day);
    assert.equal(success.data.regions[id].grades[92].price,
      require("../data/verified/" + id + "-20261029.json").notices.at(-1).prices[92]);
  }
  assert.equal(pdfReads, 1);
  const conflict = structuredClone(bundle);
  conflict.monitors.find(m => m.ok).latest.pdfUrl += "?other";
  const failed = await replay(conflict);
  assert.match(failed.monitors.find(m => m.id === "yunnan-zone3").error, /不一致/);
  assert.deepEqual(failed.data, initial);
  const refused = structuredClone(bundle);
  refused.monitors.find(m => m.id === "yunnan-zone3").failure = { category: "http", status: 403 };
  const count = pdfReads;
  const blocked = await replay(refused);
  assert.equal(pdfReads, count);
  assert.deepEqual(blocked.data, initial);
});
