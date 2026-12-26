"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { readWindow, updateNational } = require("../scripts/national-adjustment.cjs");
const { validateSnapshot } = require("../scripts/validate-data.cjs");
const { createSnapshot } = require("./helpers/snapshot.cjs");

const base = "https://www.ndrc.gov.cn/xwdt/xwfb/";
const today = "2026-12-17";
const title = "2026年12月10日国内成品油价格不作调整";
const row = `<li><a href="./202612/t20261210_1410525.html" target="_blank" title="${title}">${title}</a><span>2026/12/10</span></li>`;
const article = `<meta name="ArticleTitle" content="${title}"><meta name="PubDate" content="2026-12-10 10:51:10">
  <meta name="ContentSource" content="价格司"><h2 class="article_title">${title}</h2>
  <div class=TRS_Editor><div>11月26日国内成品油价格调整以来，本次汽、柴油价格不作调整，未调金额纳入下次调价时累加或冲抵。</div></div>
  <div class="attachment"></div>`;
const official = (rows = row, detail = article) => async url => url === base ? `<ul class="u-list">${rows}</ul>` : detail;
const readOfficial = official();
function market(day = 16, workday = 4, amount = "0.27") {
  return async url => url.endsWith("/youjia/") ? `<table>下轮油价预测 -7.25% 降${amount}元/升 ${workday}
    <a href="/yuanyou/bianhualv/867.html">2026年12月${day}日</a></table>下次调价：2026-12-24` :
    `<title>2026年12月${day}日最新三地原油变化率</title><meta name="description"
      content="12月${day}日，国内第${workday}个工作日，折合成油价下调约${amount}元/升，2026年12月24日24时开启。">`;
}
const readMarket = market();
const offline = async () => { throw Object.assign(new Error("timeout"), { details: { category: "timeout" } }); };

test("an unchanged national round advances independently of a failed Guangdong check", async () => {
  const data = createSnapshot(), prior = structuredClone(data.regions);
  const report = await updateNational(data, { today, readOfficial, readMarket });
  assert.ok(report.result.ok && report.windowResult.ok);
  assert.deepEqual(data.regions, prior);
  const { nextAdjustment: next, forecast } = data.nationalAdjustment;
  assert.equal(next.notice.url, base + "202612/t20261210_1410525.html");
  assert.equal(next.notice.kind, "unchanged");
  assert.equal(next.date, "2026-12-24");
  assert.equal(forecast.updatedAt, "2026-12-16");
  assert.equal(forecast.amountPerLiter, 0.27);
  assert.doesNotThrow(() => validateSnapshot(data));
});

test("the adjusted round validates execution time, then rolls into the correct calendar year", async () => {
  const adjust = str => str.replaceAll("不作调整，未调金额纳入下次调价时累加或冲抵", "调整")
    .replaceAll("本次汽、柴油价格调整", "自12月24日24时起，国内汽、柴油（标准品）价格每吨分别下调440元、425元")
    .replaceAll("不作调整", "调整").replaceAll("12月10日", "12月24日").replaceAll("20261210", "20261224")
    .replaceAll("2026/12/10", "2026/12/24").replaceAll("2026-12-10", "2026-12-24");
  const reader = official(adjust(row), adjust(article));
  const next = await readWindow("2026-12-24", reader);
  assert.equal(next.date, "2027-01-08");
  assert.equal(next.notice.kind, "adjusted");
  assert.equal(next.holidaySourceUrl, "https://www.gov.cn/zhengce/zhengceku/202611/content_7085102.htm");
  await assert.rejects(readWindow("2026-12-24", official(adjust(row), adjust(article).replace("24时起", "23时起"))), /执行时点/);
  const data = createSnapshot();
  await updateNational(data, { today, readOfficial, readMarket });
  const result = await updateNational(data, { today: "2026-12-25", readOfficial: reader, readMarket: offline });
  assert.ok(result.windowResult.ok && !result.result.ok);
  assert.deepEqual(data.nationalAdjustment.forecast, {});
  assert.doesNotThrow(() => validateSnapshot(data));

  // Recover on the first verified source update, even if the new window is in
  // the next calendar year. Keep the calculation date across the weekend.
  const firstDay = async url => url.endsWith("/youjia/") ?
    '<table>下轮油价预测 1.60% 涨0.06元/升 1 <a href="/yuanyou/bianhualv/874.html">2026年12月25日</a></table>下次调价：2027-1-8' :
    '<title>2026年12月25日最新三地原油变化率</title><meta name="description" content="12月25日，国内第1个工作日，油价上涨约0.06元/升，2027年1月8日24时开启。">';
  const recovered = await updateNational(data, { today: "2026-12-26", readOfficial: reader, readMarket: firstDay });
  assert.ok(recovered.result.ok && recovered.windowResult.ok);
  assert.equal(data.nationalAdjustment.forecast.windowDate, next.date);
  assert.equal(data.nationalAdjustment.forecast.updatedAt, "2026-12-25");
  assert.equal(data.nationalAdjustment.forecast.description, "预计上调约 0.06 元/升");
  assert.doesNotThrow(() => validateSnapshot(data));
});

test("ambiguous, future, expired, non-official and contradictory notices fail closed", async () => {
  for (const [rows, body, error] of [
    [row + row, article, /不唯一/],
    [row.replace("./202612/", "https://example.org/"), article, /链接/],
    [row.replace("t20261210", "t20261211"), article, /链接/],
    [row.replace("2026/12/10", "2026/12/11"), article, /日期/],
    [row, article.replace("价格司", "未知"), /发布单位/],
    [row, article.replace("2026-12-10", "2026-12-11"), /日期/],
    [row, article.replace("本次汽、柴油价格", "拟议"), /结论/],
    [row, article.replace("冲抵。", "冲抵。本次汽油价格上调。"), /冲突/]
  ]) await assert.rejects(readWindow(today, official(rows, body)), error);
  await assert.rejects(readWindow("2026-12-09", readOfficial), /日期/);
  await assert.rejects(readWindow("2026-12-25", readOfficial), /过期/);
});

test("absent or expired evidence never counts as a market success, nor triggers price changes", async () => {
  const data = createSnapshot(), regions = structuredClone(data.regions);
  let calls = 0;
  const failed = await updateNational(data, { today, readOfficial: offline, readMarket: () => { calls++; } });
  assert.equal(calls, 0);
  assert.ok(!failed.windowResult.ok && !failed.result.ok);
  assert.deepEqual(data.nationalAdjustment, { nextAdjustment: {}, forecast: {} });
  assert.deepEqual(data.regions, regions);
  assert.doesNotThrow(() => validateSnapshot(data));
});

test("only an unexpired verified round survives network failure; validation errors do not fetch market data", async () => {
  const data = createSnapshot();
  await updateNational(data, { today, readOfficial, readMarket: offline });
  const result = await updateNational(data, { today, readOfficial: offline, readMarket });
  assert.equal(result.windowResult.ok, false);
  assert.equal(result.result.ok, true);
  let count = 0;
  const noCall = async () => { count++; };
  await updateNational(data, { today, readOfficial: official(row + row), readMarket: noCall });
  await updateNational(data, { today: "2026-12-25", readOfficial: offline, readMarket: noCall });
  assert.equal(count, 0);
  assert.deepEqual(data.nationalAdjustment.forecast, {});
});

test("a stale estimate stays dated; rollback, bad workdays, conflicts and timeouts cannot replace a trusted estimate", async () => {
  const data = createSnapshot();
  const stale = await updateNational(data, { today, readOfficial, readMarket: market(14, 2) });
  assert.match(stale.result.error, /超过两天/);
  assert.equal(data.nationalAdjustment.forecast.updatedAt, "2026-12-14");
  await updateNational(data, { today, readOfficial, readMarket });
  const verified = structuredClone(data.nationalAdjustment.forecast);
  for (const reader of [market(15, 3), market(16, 4, "0.28"), market(17, 6), market(12, 1), offline]) {
    const check = await updateNational(data, { today, readOfficial, readMarket: reader });
    assert.equal(check.result.ok, false);
    assert.deepEqual(data.nationalAdjustment.forecast, verified);
  }
});
