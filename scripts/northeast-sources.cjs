"use strict";
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const path = require("node:path");
const { isValidDate } = require("./date-utils.cjs");
const heilongjiang = require("./monitors/heilongjiang-south.cjs");
const liaoning = require("./monitors/liaoning.cjs");

const PRICE = "b7cc7a3d659240c7a92b07e66eff9824";
const COEFFICIENT = "a9c2826b67764beca4854d7daff3256f";
const DRC = "https://drc.hlj.gov.cn";
const LN = "https://fgw.ln.gov.cn";
const compact = html => html.replace(/<[^>]+>|&(?:ensp|nbsp|thinsp);|&#(?:160|8194|8201);|\s/gi, "").normalize("NFKC");

async function table(reader, province, notice) {
  const address = notice.imageUrl || notice.url;
  const { buffer, url } = await reader.getBuffer(address);
  assert.equal(url, address, "价表下载地址与原公告不符");
  const png = province === "heilongjiang";
  assert.ok(png ? buffer.length <= 1_000_000 && buffer.subarray(0, 8).toString("hex") === "89504e470d0a1a0a" :
    buffer.length <= 2_000_000 && buffer.subarray(0, 5).toString() === "%PDF-", "价表附件格式或大小异常");
  // Pass original bytes over stdin. The parser never follows URLs and leaves
  // no temporary price tables behind on the publishing runner.
  const child = spawnSync(process.env.BESFUEL_PYTHON || "python",
    [path.join(__dirname, "read-northeast.py"), province, notice.publishedDate],
    { input: buffer, encoding: "utf8", windowsHide: true, timeout: 20000, maxBuffer: 10000 });
  if (child.error) throw child.error;
  if (child.status !== 0) throw new Error("官方吨价表核验失败 " + child.stderr.trim());
  return { ...notice, retailPerTonne: JSON.parse(child.stdout),
    attachmentSha256: createHash("sha256").update(buffer).digest("hex") };
}

// The provincial portal publishes the commission's channels under the same
// identifiers. Only accept links back to the corresponding commission column.
async function channel(reader, id) {
  const json = await reader.getText("https://www.hlj.gov.cn/common/search/" + id +
    "?_isAgg=false&sort=publishedTime&_isJson=true&_pageSize=20&_template=index&_rangeTimeGte=&_channelName=&page=1");
  const { data } = JSON.parse(json);
  assert.ok(data?.channelId === id && Array.isArray(data.results) && data.results.length > 0 &&
    data.results.length <= 20, "黑龙江省政府目录异常");
  const column = id === PRICE ? "c111486" : "c111433";
  return data.results.filter(row => id === PRICE ? row.title.includes("成品油价格") :
    row.title.includes("成品油吨升折算系数")).map(row => {
    const date = row.publishedTimeStr.slice(0, 10);
    assert.ok(isValidDate(date) && row.channelId === id && row.channelCodeName === column &&
      /^\/drc\/c\d+\/\d{6}\/c00_\d+\.shtml$/.test(row.url) &&
      row.url.startsWith("/drc/" + column + "/" + date.slice(0, 7).replace("-", "") + "/"),
    "黑龙江省政府目录栏目或公告日期不符");
    return { row, date, url: DRC + row.url };
  });
}

function bodyText(html) {
  const body = html.match(/class="article_content" id="zoomcon"[^>]*>([\s\S]*?)<!--正文 end-->/);
  assert.ok(body, "黑龙江缺少公告正文");
  return compact(body[1]);
}

async function heilongjiangPrices(reader, dates, today) {
  const entries = (await channel(reader, PRICE)).filter(entry => entry.date < today && entry.date >= dates[0]);
  assert.deepEqual(entries.map(entry => entry.date).reverse(), dates, "黑龙江价格公告与调价窗口不一致");
  const results = [];
  for (const { row, url } of entries.reverse()) {
    const html = await reader.getText(url);
    // Reuse the FC parser's title, publication time, effective time and image
    // binding checks for each real portal row, including backfilled issues.
    const notice = await heilongjiang.collect({ today, getText: async target => {
      if (target === url) return html;
      assert.equal(new URL(target).pathname, "/common/search/" + PRICE);
      return JSON.stringify({ data: { results: [row] } });
    } });
    const body = bodyText(html);
    const benchmarks = [...body.matchAll(/89号汽油最高零售价格为每吨(\d+)元,0号柴油最高零售价格为每吨(\d+)元/g)];
    assert.ok(benchmarks.length === 1 && body.includes("黑龙江省成品油最高零售价格表(单位:元/吨)"),
      "黑龙江正文吨价基准或单位不明");
    const { publishedDate, effectiveDate, imageUrl } = notice;
    const item = await table(reader, "heilongjiang", { publishedDate, effectiveDate, url, imageUrl });
    assert.ok(item.retailPerTonne["89"] === Number(benchmarks[0][1]) &&
      item.retailPerTonne.diesel === Number(benchmarks[0][2]), "黑龙江图片与正文基准吨价冲突");
    results.push(item);
  }
  return results;
}

function season(date) {
  const y = Number(date.slice(0, 4)), m = Number(date.slice(5, 7));
  const year = m < 5 ? y - 1 : y;
  return m >= 5 && m <= 10 ?
    { from: year + "-05-01", through: year + "-10-31", label: year + "年5月至" + year + "年10月" } :
    { from: year + "-11-01", through: (year + 1) + "-04-30", label: year + "年11月至" + (year + 1) + "年4月" };
}

function parseCoefficients(html, url, period) {
  const title = compact(html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/)?.[1] || "");
  const body = bodyText(html);
  const published = html.match(/<span class="date">日期：<b>(\d{4}-\d{2}-\d{2})\s/);
  const start = period.from.split("-").map(Number);
  assert.ok(published && isValidDate(published[1]) && published[1] <= period.from &&
    url.includes("/" + published[1].slice(0, 7).replace("-", "") + "/"), "黑龙江折算公告日期异常");
  assert.ok(title === "关于公布全省" + period.label + "成品油吨升折算系数的通知" &&
    body.includes(period.label + "成品油吨升折算系数。") &&
    body.includes("本通知自" + start[0] + "年" + start[1] + "月1日零时起执行。"), "黑龙江折算系数适用期不符");
  const result = { url, validFrom: period.from, validThrough: period.through };
  for (const [zone, name] of [["south", "南区"], ["north", "北区"]]) {
    const parts = body.split(name + ":");
    const match = parts[1]?.match(/^E92汽油(\d{4}\.\d{2}),E95汽油(\d{4}\.\d{2}),0号柴油(\d{4}\.\d{2}),-35号柴油/);
    assert.ok(parts.length === 2 && match, "黑龙江" + name + "系数缺失或重复");
    const [regular, premium, diesel] = match.slice(1).map(Number);
    assert.ok(regular > premium && premium > 1200 && regular < 1500 && diesel > 1050 && diesel < 1250,
      "黑龙江" + name + "折算系数异常");
    result[zone] = { "92": regular, "95": premium, diesel };
  }
  return result;
}

async function coefficientEntries(reader) {
  try {
    return await channel(reader, COEFFICIENT);
  } catch (error) {
    // The commission's static announcements page is independent of the
    // provincial search service. Never hide contradictory index metadata.
    if (!["network", "timeout", "dns", "http"].includes(error.details?.category)) throw error;
    const html = await reader.getText(DRC + "/drc/c111433/common_list.shtml");
    const links = /<a\b[^>]*href="(\/drc\/c111433\/\d{6}\/c00_\d+\.shtml)"\s+title="([^"]*成品油吨升折算系数[^"]*)"/g;
    return [...html.matchAll(links)].map(([, path, title]) => ({ url: DRC + path, row: { title } }));
  }
}

async function coefficients(reader, dates, previous) {
  const entries = await coefficientEntries(reader);
  const periods = [];
  for (const { from, through, label } of dates.map(season)) {
    if (periods.at(-1)?.validFrom === from) continue;
    const matches = entries.filter(entry => compact(entry.row.title).includes(label));
    // A long-lived notice can roll off the first page. Re-read its original
    // official article and revalidate its period, never carry its numbers over.
    const stored = previous.find(item => item.validThrough === through);
    const url = matches[0]?.url || stored?.url;
    assert.ok(matches.length <= 1 && /^https:\/\/drc\.hlj\.gov\.cn\/drc\/c111433\/\d{6}\/c00_\d+\.shtml$/.test(url) &&
      (!stored || stored.url === url), "黑龙江缺少唯一的当季折算公告 " + label);
    const html = await reader.getText(url);
    if (matches[0]?.date) assert.ok(html.includes("日期：<b>" + matches[0].date + " "), "黑龙江系数目录与正文日期冲突");
    const notice = parseCoefficients(html, url, { from, through, label });
    if (stored?.south) assert.deepEqual(notice, stored, "黑龙江同季系数与已核实版本冲突");
    periods.push(notice);
  }
  return periods;
}

async function liaoningPrices(reader, dates, today) {
  let url = LN + "/fgw/index/tzgg/index.shtml";
  let html = "";
  for (let page = 1; page <= 4; page++) {
    const text = await reader.getText(url);
    html += "\n" + text;
    const days = [...text.matchAll(/<span class="datetime">(\d{4}-\d{2}-\d{2})<\/span>/g)];
    if (days.some(match => match[1] <= dates[0])) break;
    const next = text.match(/tagname="(\/fgw\/index\/tzgg\/[a-f0-9]+-(\d+)\.shtml)"[^>]*>下一页/);
    assert.ok(next && Number(next[2]) === page + 1, "辽宁缺少连续公告分页");
    url = LN + next[1];
  }
  // The existing adapter checks the viewer host, PDF path, file date and
  // ordering. Walk its latest-in-force result backwards to catch extra rounds.
  const entries = [];
  let until = today;
  while (until > dates[0]) {
    const notice = await liaoning.collect({ today: until, getText: async () => html });
    assert.equal(notice.publishedDate, dates[dates.length - 1 - entries.length], "辽宁调价公告缺期或日期不匹配");
    entries.push(notice);
    until = notice.publishedDate;
  }
  const results = [];
  for (const item of entries.reverse()) results.push(await table(reader, "liaoning", item));
  return results;
}

module.exports = { heilongjiangPrices, liaoningPrices, coefficients, season, parseCoefficients };
