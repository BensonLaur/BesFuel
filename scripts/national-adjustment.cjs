"use strict";
const assert = require("node:assert/strict");
const { chinaToday, isValidDate } = require("./date-utils.cjs");
const { holidaySource, nextWindowAfter, isWorkday } = require("./next-window.cjs");
const { checkForecast } = require("./read-market-forecast.cjs");
const { failureResult, requestError } = require("./source-errors.cjs");

const indexUrl = "https://www.ndrc.gov.cn/xwdt/xwfb/";
const ruleUrl = "https://www.ndrc.gov.cn/xxgk/zcfb/tz/201601/W020190905506573420251.pdf";
const compact = html => html.replace(/<script\b[^>]*>[\s\S]*?<\/script>|<!--[\s\S]*?-->/gi, "")
  .replace(/<[^>]*>|&nbsp;|\s/g, "");

async function fetchOfficial(url) {
  const start = Date.now();
  try {
    const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status });
    return await response.text();
  } catch (error) { throw requestError(error, url, Date.now() - start); }
}

function latestNotice(html, today) {
  const list = html.match(/<ul class="u-list">([\s\S]*?)<\/ul>/i)?.[1];
  assert.ok(list, "国家发改委新闻发布列表缺失");
  const entries = [];
  for (const [, row] of list.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi)) {
    if (!/^\d{4}年.*成品油价格/.test(compact(row))) continue;
    const match = row.match(/<a\b([^>]*)>([^<]+)<\/a>\s*<span>(\d{4}\/\d{2}\/\d{2})<\/span>/i);
    assert.ok(match, "国家油价公告列表结构变化");
    const [, attrs, title, stamp] = match;
    const date = stamp.replaceAll("/", "-");
    const [year, month, day] = date.split("-").map(Number);
    assert.ok(isValidDate(date) && date <= today && title.startsWith(`${year}年${month}月${day}日`) &&
      attrs.match(/\btitle="([^"]+)"/)?.[1] === title, "国家油价公告标题或日期不符");
    const href = attrs.match(/\bhref="([^"]+)"/)?.[1];
    const digits = date.replaceAll("-", "");
    assert.ok(/^\.\/\d{6}\/t\d{8}_\d+\.html$/.test(href) && href.startsWith(`./${digits.slice(0, 6)}/t${digits}_`),
      "国家油价公告链接与列表日期不符");
    entries.push({ date, title, url: new URL(href, indexUrl).href });
  }
  entries.sort((a, b) => b.date.localeCompare(a.date));
  assert.ok(entries.length && entries[0].date !== entries[1]?.date, "国家油价公告缺失或最新日期不唯一");
  return entries[0];
}

function verifyNotice(html, entry) {
  const meta = key => html.match(new RegExp(`<meta name="${key}" content="([^"]+)"`, "i"))?.[1];
  const heading = html.match(/<h2 class="article_title">([^<]+)<\/h2>/i)?.[1];
  assert.ok(meta("ContentSource") === "价格司" && meta("ArticleTitle") === entry.title && heading === entry.title &&
    meta("PubDate")?.split(" ")[0] === entry.date, "国家油价公告发布单位、标题或日期冲突");
  const text = compact(html.match(/<div class=["']?TRS_Editor["']?>([\s\S]*?)<div class="attachment">/i)?.[1] || "");
  const [, month, day] = entry.date.split("-").map(Number);
  const unchanged = /本次汽、柴油价格不[作做]?调整[，。；]/.test(text);
  const adjusted = new RegExp(`自${month}月${day}日24时起，国内汽、柴油(?:（标准品）)?价格每吨分别` +
    "(?:上调|下调|上涨|降低)\\d+元[、和]\\d+元").test(text);
  if (/国内成品油价格不[作做]?调整$/.test(entry.title)) {
    assert.ok(unchanged && !/(?:上调|下调|上涨|降低)/.test(text), "国家不调价结论缺失或冲突");
    return "unchanged";
  }
  assert.ok(entry.title.endsWith("国内成品油价格调整") && adjusted && !unchanged, "国家调价结论或执行时点未核实");
  return "adjusted";
}

// An announcement can justify only the immediately following cycle. Don't
// extrapolate across a missed round or let the market provider choose a date.
async function readWindow(today, readText = fetchOfficial) {
  let url = indexUrl;
  try {
    const entry = latestNotice(await readText(url), today);
    url = entry.url;
    const kind = verifyNotice(await readText(url), entry);
    const date = nextWindowAfter(entry.date, entry.date);
    assert.ok(date, "全国调价窗口超出已核实的放假日历");
    assert.ok(date >= today, "全国调价公告已过期，需核实新一轮官方公告");
    return { date, dateLabel: `预计 ${date} 24:00`, sourceName: "国家发展改革委调价规则与国务院放假安排",
      sourceUrl: ruleUrl, holidaySourceUrl: holidaySource(date), notice: { ...entry, kind } };
  } catch (error) {
    error.details ||= { category: "validation", url };
    throw error;
  }
}

function workdayNumber(start, end) {
  let count = 0;
  for (let t = Date.parse(start) + 86400000; t <= Date.parse(end); t += 86400000) {
    if (isWorkday(new Date(t).toISOString().slice(0, 10))) count++;
  }
  return count;
}

async function updateNational(data, { today = chinaToday(), readOfficial, readMarket } = {}) {
  const old = data.nationalAdjustment;
  let next, windowResult;
  try {
    next = await readWindow(today, readOfficial);
    const prior = old.nextAdjustment?.notice;
    assert.ok(!prior || next.notice.date > prior.date || (next.notice.date === prior.date &&
      next.notice.url === prior.url && next.notice.kind === prior.kind), "国家公告回退或同日冲突");
    windowResult = { id: "national-window", ok: true, latest: next.notice };
  } catch (error) {
    windowResult = failureResult("national-window", error);
    windowResult.failure.url ||= indexUrl;
    // Preserve a previously verified, still current cycle during a transport outage.
    const previous = old.nextAdjustment;
    if (windowResult.failure.category === "validation" || !previous?.notice || previous.notice.date > today || previous.date < today ||
        previous.date !== nextWindowAfter(previous.notice.date, previous.notice.date)) {
      if (previous?.date && previous.date < today) data.nationalAdjustment = { nextAdjustment: {}, forecast: {} };
      return { windowResult, result: failureResult("market-forecast", new Error("未核实全国调价窗口，未采集市场估算")) };
    }
    next = previous;
  }
  const priorForecast = old.forecast?.windowDate === next.date ? old.forecast : {};
  const checked = await checkForecast(next.date, today, { readText: readMarket,
    previousWindow: next.notice.date, grace: workdayNumber(next.notice.date, today) <= 1 && !priorForecast.description });
  const candidate = checked.forecast;
  let forecast = priorForecast;
  if (candidate) {
    const reject = message => {
      checked.result = failureResult("market-forecast", Object.assign(new Error(message),
        { details: { category: "validation", url: candidate.sourceUrl } }));
    };
    if (candidate.updatedAt <= next.notice.date || !isWorkday(candidate.updatedAt) ||
        workdayNumber(next.notice.date, candidate.updatedAt) !== candidate.workday) {
      reject("估算计算日或工作日与本轮官方日历不符");
    } else if (candidate.updatedAt < priorForecast.updatedAt) {
      reject("市场来源计算日期回退，保留本轮较新估算");
    } else if (candidate.updatedAt === priorForecast.updatedAt && (priorForecast.direction !== candidate.direction ||
        priorForecast.amountPerLiter !== candidate.amountPerLiter)) {
      reject("市场来源同日估算冲突，保留已核实估算");
    } else {
      forecast = candidate;
    }
  }
  // Keep audited no-change rounds for recovery. A date without an official
  // decision is never evidence that the previous price was unchanged.
  const unchanged = new Map((old.unchangedNotices || []).map(item => [item.date, item]));
  for (const notice of [old.nextAdjustment?.notice, next.notice]) {
    if (notice?.kind === "unchanged") unchanged.set(notice.date, notice);
  }
  data.nationalAdjustment = { nextAdjustment: next, forecast };
  if (unchanged.size) data.nationalAdjustment.unchangedNotices = [...unchanged.values()].slice(-12);
  // The top-level snapshot bounds all dates, but regional check dates never change here.
  if (next.notice.date > data.checkedAt) data.checkedAt = next.notice.date;
  if (forecast.updatedAt > data.checkedAt) data.checkedAt = forecast.updatedAt;
  return { windowResult, result: checked.result };
}

module.exports = { readWindow, updateNational };
