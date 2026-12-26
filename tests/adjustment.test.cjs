const assert = require("node:assert/strict");
const test = require("node:test");
const { isWorkday, nextWindowAfter } = require("../scripts/next-window.cjs");
const { parseHome, verifyArticle, checkForecast, readCheckReport } = require("../scripts/read-market-forecast.cjs");
const { planAlerts, deliver } = require("../scripts/review-alerts.cjs");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

test("2026 holiday and makeup day move the ten-workday window to October 15", () => {
  assert.equal(isWorkday("2026-09-25"), false);
  assert.equal(isWorkday("2026-10-10"), true);
  assert.equal(nextWindowAfter("2026-09-24", "2026-09-28"), "2026-10-15");
  assert.equal(nextWindowAfter("2026-09-24", "2026-10-16"), "2026-10-29");
  assert.equal(nextWindowAfter("2026-12-31", "2026-12-31"), "2027-01-15");
});

test("the 2027 calendar includes all holiday periods and makeup weekends and stops before 2028", () => {
  for (const day of ["01-31", "02-14", "05-08", "09-26", "10-09"]) assert.ok(isWorkday(`2027-${day}`));
  for (const day of ["01-01", "02-05", "02-12", "04-05", "05-05", "06-09", "09-15", "10-07"]) {
    assert.equal(isWorkday(`2027-${day}`), false);
  }
  assert.equal(Array.from({ length: 365 }, (_, i) => new Date(Date.UTC(2027, 0, i + 1)).toISOString().slice(0, 10))
    .filter(isWorkday).length, 248);
  let anchor = "2026-12-24";
  for (const day of ["01-08", "01-22", "02-04", "02-25", "03-11", "03-25", "04-09", "04-23", "05-11", "05-25",
    "06-08", "06-23", "07-07", "07-21", "08-04", "08-18", "09-01", "09-16", "09-29", "10-19", "11-02", "11-16",
    "11-30", "12-14", "12-28"]) {
    assert.equal(nextWindowAfter(anchor, anchor), `2027-${day}`);
    anchor = `2027-${day}`;
  }
  assert.equal(nextWindowAfter(anchor, anchor), null);
  assert.equal(nextWindowAfter("2026-12-24", "2028-01-01"), null);
  assert.equal(nextWindowAfter("2027-02-29", "2027-03-01"), null);
});

test("unchanged official rounds provide the next-window anchor just like price changes", () => {
  assert.equal(nextWindowAfter("2026-10-15", "2026-10-16"), "2026-10-29");
  assert.equal(nextWindowAfter("2026-10-29", "2026-10-30"), "2026-11-12");
});

const home = `<table><tr><td>原油变化率</td><td>下轮油价预测</td><td>工作日</td><td>当前计算日</td></tr>
<tr><td><b>-4.70%</b></td><td><b><font>降0.18元/升</font></b></td><td>1</td>
<td><a href="/yuanyou/bianhualv/814.html">2026年9月28日</a></td></tr></table>
<div>下次调价：2026-10-15</div>`;
const article = `<title>2026年9月28日最新三地原油变化率</title>
<meta name="description" content="9月28日，国内第1个工作日，折合成油价下调0.18元升，调价详细时间为2026年10月15日24时开启。">`;

test("market estimate is tied to its article, calculation day and current window", () => {
  const forecast = parseHome(home, "2026-10-15", "2026-09-28");
  assert.equal(forecast.description, "预计下调约 0.18 元/升");
  assert.equal(forecast.workday, 1);
  assert.equal(forecast.sourceUrl, "https://www.tuanyou.net/yuanyou/bianhualv/814.html");
  assert.deepEqual(verifyArticle(article, forecast), forecast);
  assert.throws(() => parseHome(home, "2026-10-29", "2026-09-28"), /do not match/);
  assert.deepEqual(parseHome(home, "2026-10-15", "2026-10-06"), forecast);
  assert.throws(() => parseHome(home, "2026-10-15", "2026-09-27"), /safe bounds/);
  assert.throws(() => parseHome(home, "2026-10-15", "2026-10-16"), /safe bounds/);
  assert.throws(() => verifyArticle(article.replace("0.18", "0.81"), forecast), /disagrees/);
});

test("older estimates still require matching article values and valid dates and workdays", () => {
  const forecast = parseHome(home, "2026-10-15", "2026-10-06");
  assert.equal(forecast.updatedAt, "2026-09-28");
  assert.deepEqual(verifyArticle(article, forecast), forecast);
  assert.throws(() => verifyArticle(article.replace("下调", "上调"), forecast), /disagrees/);
  assert.throws(() => parseHome(home.replace("9月28日", "9月31日"), "2026-10-15", "2026-10-06"), /safe bounds/);
  assert.throws(() => parseHome(home.replace("<td>1</td>", "<td>11</td>"), "2026-10-15", "2026-10-06"), /safe bounds/);
});

// Key fields captured from the 2026-10-27 response that the old parser rejected.
const risingHome = home.replaceAll("-4.70%", "7.66%").replace("降0.18", "涨0.29")
  .replace("<td>1</td>", "<td>8</td>").replace("814.html", "831.html")
  .replace("2026年9月28日", "2026年10月27日").replace("2026-10-15", "2026-10-29");
const risingArticle = `<title>2026年10月27日最新三地原油变化率_油价调整最新消息 - 团友</title>
<meta name="description" content="10月27日，国内第8个工作日综合原油品种变化率为7.66%，国内汽、柴油油价上涨360元/吨，折合成油价上涨0.29元升，调价详细时间为2026年10月29日24时开启。" />`;

test("rising source wording and metadata formatting preserve direction, cents and units", () => {
  const up = parseHome(risingHome, "2026-10-29", "2026-10-28");
  for (const word of ["上涨", "上调"]) {
    for (const unit of ["元升", "元/升"]) {
      assert.deepEqual(verifyArticle(risingArticle.replaceAll("上涨", word).replace("0.29元升", "0.29" + unit), up), up);
    }
  }
  const reformatted = risingArticle.replace('<meta name="description" content="', "<META content='")
    .replace('" />', "' NAME='description' />").replace("0.29元升", " 0.29&nbsp;元 / 升 ");
  assert.deepEqual(verifyArticle(reformatted, up), up);
  for (const word of ["下调", "下降", "下跌"]) {
    assert.deepEqual(verifyArticle(article.replace("下调", word), parseHome(home, "2026-10-15", "2026-09-28")),
      parseHome(home, "2026-10-15", "2026-09-28"));
  }
  const decimal = { ...up, amountPerLiter: 0.2 };
  assert.deepEqual(verifyArticle(risingArticle.replace("0.29", "0.20"), decimal), decimal);
  assert.deepEqual(verifyArticle(risingArticle.replace("0.29", "0.2"), decimal), decimal);
});

test("December's approximate per-litre wording must still match the exact summary and unit", () => {
  // Key fields from /yuanyou/bianhualv/867.html, 2026-12-16.
  const forecast = parseHome(home.replace('降0.18', '降0.27').replace('<td>1</td>', '<td>4</td>')
    .replace('814.html', '867.html').replace('2026年9月28日', '2026年12月16日').replace('2026-10-15', '2026-12-24'),
  '2026-12-24', '2026-12-17');
  const detail = `<title>2026年12月16日最新三地原油变化率</title>
    <meta name="description" content="12月16日，国内第4个工作日综合原油品种变化率为-7.25%，国内汽、柴油油价下跌340元/吨，折合成油价下调约0.27元/升，调价详细时间为2026年12月24日24时开启。">`;
  assert.deepEqual(verifyArticle(detail, forecast), forecast);
  for (const invalid of ["下调约0.28元/升", "上调约0.27元/升", "下调约0.27元/吨", "下调约0.27元/升或下调0.28元/升"]) {
    assert.throws(() => verifyArticle(detail.replace("下调约0.27元/升", invalid), forecast), /disagrees/);
  }
});

test("semantic comparison still rejects conflicting dates, workdays, direction, amount and tonne units", () => {
  const up = parseHome(risingHome, "2026-10-29", "2026-10-28");
  for (const [from, to, reason] of [
    ["2026年10月27日", "2026年10月26日", "计算日期"],
    ["10月27日，", "10月26日，", "计算日期"],
    ["2026年10月29日", "2026年11月12日", "调价窗口"],
    ["第8个工作日", "第7个工作日", "工作日"],
    ["上涨0.29", "下跌0.29", "涨跌方向"],
    ["0.29元升", "0.92元升", "每升调幅"],
    ["0.29元升", "0.29元/吨", "每升调幅"],
    ["0.29元升", "0.29元升或上调0.30元/升", "唯一的每升调幅"],
    ["0.29元升", "0.290元升", "每升调幅"]
  ]) assert.throws(() => verifyArticle(risingArticle.replace(from, to), up), new RegExp(reason));
  assert.throws(() => verifyArticle(risingArticle + risingArticle, up), /disagrees/);
});

const reader = (summary = risingHome, detail = risingArticle) => async url => url.endsWith("/youjia/") ? summary : detail;
const alertReport = result => ({ version: 1, results: [result] });

// The source switched to an unpadded next-window date at the 2026/2027
// boundary. The prior round also occurs in the table, outside the target row.
const newYearHome = '<table><tr><td>下轮油价预测</td></tr><tr><td>1.60%</td><td>涨0.06元/升</td>' +
  '<td>1</td><td><a href="/yuanyou/bianhualv/874.html" target="_blank">2026年12月25日</a></td></tr>' +
  '<tr><td>2026年12月24日24时 原油变化率为-4.91% 油价下调约0.22元/升</td></tr></table>' +
  '<div class="xiaci">下次调价：2027-1-8</div>';
const newYearArticle = '<title>2026年12月25日最新三地原油变化率</title>' +
  '<meta name="description" content="12月25日，国内第1个工作日，折合成油价上涨约0.06元/升，调价详细时间为2027年1月8日24时开启。">';

test("New Year forecast agrees with its article across padded, local and inline date formats", async () => {
  for (const date of ["2027-1-8", "2027-01-8", "2027-1-08", "2027-01-08", "2027/1/08",
    "2027.01.8", "2027年1月8日24时", "２０２７－１－８", "<b>2027</b> - 1 - 8 24:00"]) {
    const summary = newYearHome.replace("下次调价：2027-1-8", "下次调价:&nbsp;" + date);
    const { forecast, result } = await checkForecast("2027-01-08", "2026-12-26",
      { readText: reader(summary, newYearArticle.replace("1月8日", "01月08日")) });
    assert.equal(result.ok, true, date);
    assert.equal(forecast.windowDate, "2027-01-08");
    assert.equal(forecast.updatedAt, "2026-12-25");
    assert.equal(forecast.workday, 1);
    assert.equal(forecast.description, "预计上调约 0.06 元/升");
  }
});

test("calculation day padding is independent of window padding, including leap days", () => {
  const summary = newYearHome.replace("2026年12月25日", "2027年01月04日");
  const detail = newYearArticle.replace("2026年12月25日", "2027年1月4日").replace("12月25日，", "01月04日，");
  const forecast = parseHome(summary, "2027-01-08", "2027-01-04");
  assert.equal(verifyArticle(detail, forecast).updatedAt, "2027-01-04");
  assert.throws(() => verifyArticle(detail.replace("01月04日，", "2026年01月04日，"), forecast), /计算日期/);
  const leap = newYearHome.replace("2027-1-8", "2028-2-29").replace("2026年12月25日", "2028年2月27日");
  assert.equal(parseHome(leap, "2028-02-29", "2028-02-28").windowDate, "2028-02-29");
});

test("date tolerance never accepts an invalid, partial, duplicate or contradictory window", async () => {
  for (const date of ["2027-01-080", "2027-2-29", "2027-1-8oops", "2027-1-824时", "2027-1/8", "2027-0-8", "2027-1-8 23:00",
    "2027-1-8 / 2027-1-9", "2027-1-9", "2027-1-8</div><div>下次调价：2027-01-08",
    "2027-1-8</div><div>下次调价：未知"]) {
    const { result, forecast } = await checkForecast("2027-01-08", "2026-12-26", {
      readText: reader(newYearHome.replace("2027-1-8", date), newYearArticle), grace: true, previousWindow: "2026-12-24"
    });
    assert.equal(result.ok, false, date);
    assert.equal(result.failure.category, "validation");
    assert.equal(forecast, undefined);
  }
  assert.throws(() => parseHome(newYearHome, "2027-1-8", "2026-12-26"), /invalid forecast dates/);
  const forecast = parseHome(newYearHome, "2027-01-08", "2026-12-26");
  assert.throws(() => verifyArticle(newYearArticle.replace("开启", "或2027年1月9日24时开启"), forecast), /调价窗口/);
  assert.throws(() => verifyArticle(newYearArticle.replace("1月8日", "1月9日"), forecast), /调价窗口/);
});

test("only a unique linked forecast row is used and an unpadded previous period still gets grace", async () => {
  const row = newYearHome.match(/<tr><td>1.60%.*?<\/tr>/)[0];
  const duplicate = newYearHome.replace(row, row + row);
  const unrelated = newYearHome.replace(/<a .*?<\/a>/,
    '2026年12月25日 <a href="/yuanyou/bianhualv/874.html">2026年12月26日</a>');
  for (const page of [duplicate, unrelated, newYearHome + newYearHome]) {
    assert.throws(() => parseHome(page, "2027-01-08", "2026-12-26"), /预测行|原文链接|多个预测表/);
  }
  const old = await checkForecast("2027-01-22", "2027-01-09", {
    readText: reader(newYearHome, newYearArticle), previousWindow: "2027-01-08", grace: true
  });
  assert.equal(old.result.pending, true);
  assert.equal(old.forecast, undefined);
});

test("market validation failures alert once and a verified collection resolves the alert", async () => {
  const bad = await checkForecast("2026-10-29", "2026-10-28", { readText: reader(risingHome, risingArticle.replace("0.29", "0.30")) });
  assert.equal(bad.forecast, undefined);
  assert.equal(bad.result.failure.url, "https://www.tuanyou.net/yuanyou/bianhualv/831.html");
  const plan = planAlerts(alertReport(bad.result), undefined, "1");
  assert.equal(plan.actions[0].kind, "alert");
  assert.equal(planAlerts(alertReport(bad.result), plan.state, "2").actions.length, 0);
  const good = await checkForecast("2026-10-29", "2026-10-28", { readText: reader() });
  assert.equal(good.forecast.amountPerLiter, 0.29);
  assert.deepEqual(planAlerts(alertReport(good.result), plan.state, "3").actions.map(a => a.kind), ["resolve"]);
  let posted;
  await deliver(plan, { token: "test", repository: "owner/repo", fetcher: async (url, options) => {
    if (options.method === "POST") posted = JSON.parse(options.body);
    return new Response(JSON.stringify(options.method === "GET" ? [] : { number: 1 }), { status: 200 });
  } });
  assert.match(posted.body, /全国市场估算/);
  assert.match(posted.body, /第三方来源/);
  assert.doesNotMatch(posted.body, /\[官方依据\]|该地区/);
});

test("temporary market network failures use the existing three-run threshold and stale estimates stay dated", async () => {
  const failed = await checkForecast("2026-10-29", "2026-10-28", { readText: async () => {
    throw Object.assign(new Error("timed out"), { details: { category: "timeout", url: "https://www.tuanyou.net/youjia/" } });
  } });
  let state;
  for (let run = 1; run <= 3; run++) {
    const plan = planAlerts(alertReport(failed.result), state, String(run));
    assert.equal(plan.actions.length, run === 3 ? 1 : 0);
    state = plan.state;
  }
  const old = await checkForecast("2026-10-15", "2026-10-06", { readText: reader(home, article) });
  assert.equal(old.forecast.updatedAt, "2026-09-28");
  assert.equal(old.result.ok, false);
  assert.match(old.result.error, /超过两天/);
});

test("missing, malformed and previous-run market reports cannot silently count as a healthy check", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "besfuel-market-report-"));
  const file = path.join(directory, "report.json");
  try {
    assert.equal(readCheckReport(file, "2026-10-28")[0].ok, false);
    for (const content of ["invalid", JSON.stringify({ version: 1, checkedAt: "2026-10-27", results: [{ id: "market-forecast", ok: true }] }),
      JSON.stringify({ version: 1, checkedAt: "2026-10-28", results: [{ id: "guangdong", ok: true }] })]) {
      fs.writeFileSync(file, content);
      assert.equal(readCheckReport(file, "2026-10-28")[0].ok, false);
    }
    const result = { id: "market-forecast", ok: true };
    fs.writeFileSync(file, JSON.stringify({ version: 1, checkedAt: "2026-10-28", results: [result] }));
    assert.deepEqual(readCheckReport(file, "2026-10-28"), [result]);
  } finally {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith("besfuel-market-report-"));
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("only a recognizable previous forecast cycle can wait on rollover", async () => {
  const options = { previousWindow: "2026-10-15", grace: true, readText: async () => home };
  const check = opts => checkForecast("2026-10-29", "2026-10-16", opts);
  const waiting = await check(options);
  assert.equal(waiting.result.pending, true);
  assert.equal(waiting.forecast, undefined);
  assert.equal((await check({ ...options, grace: false })).result.ok, false);
  assert.equal((await check({ ...options, previousWindow: "2026-09-24" })).result.ok, false);
  assert.equal((await check({ ...options, readText: async () => home.replace("降0.18", "未知") })).result.ok, false);
});
