"use strict";
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { makeReader, chinaDate } = require("./update-regions.cjs");
const { isValidDate } = require("./date-utils.cjs");
const { collectSinopec } = require("./sinopec.cjs");
const { provinces } = require("./sinopec-areas.cjs");
const { collectGovernments } = require("./regional-tables.cjs");
const { failureResult } = require("./source-errors.cjs");

// The extension is independently versioned. During a rolling deployment an
// absent extension triggers direct collection, never implicit verification.
function digest() {
  const hash = crypto.createHash("sha256");
  for (const file of ["national-sources.cjs", "sinopec.cjs", "sinopec-areas.cjs", "regional-tables.cjs",
    "liaoning-retail.cjs", "price-periods.cjs", "../data/verified/hubei.json", "../data/verified/gansu.json"]) {
    hash.update(file + "\n" + fs.readFileSync(path.join(__dirname, file), "utf8").replace(/\r\n/g, "\n"));
  }
  return hash.digest("hex");
}

const xjIndex = "https://xjdrc.xinjiang.gov.cn/xjfgw/c108396/common_list.shtml";
const xjURL = /^https:\/\/xjdrc\.xinjiang\.gov\.cn\/xjfgw\/c108396\/\d{6}\/[a-f0-9]{32}\.shtml$/;
function xinjiangTable(html, url) {
  const compact = s => s.replace(/<[^>]*>|\s|&(?:nbsp|ensp);/gi, "").normalize("NFKC");
  const when = compact(html).match(/自(\d{4})年(\d{1,2})月(\d{1,2})日24时起执行/);
  assert.ok(when && xjURL.test(url), "新疆执行日期或来源异常");
  const date = [when[1], when[2].padStart(2, "0"), when[3].padStart(2, "0")].join("-");
  assert.ok(isValidDate(date) && url.includes("/" + date.slice(0, 7).replace("-", "") + "/"), "新疆公告日期无效");
  const tables = [...html.matchAll(/<table\b[^>]*>([\s\S]*?)<\/table>/gi)]
    .filter(m => compact(m[1]).includes("自治区汽柴油最高批发、零售价格表(单位:元/吨)"));
  assert.equal(tables.length, 1, "新疆政府吨价表缺失或重复");
  const rows = [...tables[0][1].matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)].map(m =>
    [...m[1].matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)].map(c => compact(c[1])));
  function amount(fuel, grade) {
    const start = rows.findIndex(r => r[0] === "油品名称" && r[1]?.startsWith(fuel));
    const header = rows[start + 1];
    const row = rows[start + 3];
    const column = header.indexOf(grade);
    assert.ok(start >= 0 && column >= 0 && header.lastIndexOf(grade) === column &&
      row[0] === "最高零售价" && row.length === header.length + 1 && /^\d{4,5}$/.test(row[column + 1]),
    "新疆零售吨价列变化 " + grade);
    return Number(row[column + 1]);
  }
  return { url, date, tonnes: { 92: amount("汽油", "92#"), 95: amount("汽油", "95#"), diesel: amount("柴油", "0#") } };
}

async function xinjiang(today, reader = makeReader(["xjdrc.xinjiang.gov.cn"])) {
  try {
    const html = await reader.getText(xjIndex);
    const links = [...html.matchAll(/<a\b[^>]*href=["']([^"']+)["'][^>]*>\s*我区成品油价格调整\s*<\/a>/gi)];
    const notices = [];
    for (const match of links.slice(0, 3)) {
      const url = new URL(match[1], xjIndex).href;
      assert.ok(xjURL.test(url), "新疆公告来源变化");
      const notice = xinjiangTable(await reader.getText(url), url);
      if (notice.date < today) notices.push(notice);
      if (notices.length === 2) break;
    }
    assert.ok(notices.length === 2 && notices[0].date > notices[1].date, "新疆缺少两期已生效公告");
    return { id: "xinjiang", ok: true, notices };
  } catch (error) { return failureResult("xinjiang", error); }
}

async function collectNational(bundle) {
  const today = chinaDate(new Date(bundle.startedAt));
  const [operator, governments, xinjiangResult] = await Promise.all([
    collectSinopec(), collectGovernments(today), xinjiang(today)
  ]);
  return { version: 1, digest: digest(), today, operator, governments, xinjiang: xinjiangResult };
}

function validateNational(bundle) {
  const value = bundle.nationalSources;
  if (value === undefined) return null;
  assert.ok(value.version === 1 && value.digest === digest() &&
    value.today === chinaDate(new Date(bundle.startedAt)), "全国补充采集规则或日期不匹配");
  for (const [rows, ids] of [[value.operator.results, Object.keys(provinces)],
    [value.governments, ["hubei", "gansu"]], [[value.xinjiang], ["xinjiang"]]]) {
    assert.deepEqual(rows.map(r => r.id).sort(), ids.sort(), "全国补充采集缺项或重复");
    assert.ok(rows.every(r => typeof r.ok === "boolean" && (r.ok || typeof r.error === "string")), "缺少采集状态");
  }
  return value;
}
module.exports = { digest, xinjiangTable, xinjiang, xjURL, collectNational, validateNational };
