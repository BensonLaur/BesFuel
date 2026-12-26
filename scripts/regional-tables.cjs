"use strict";
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { isValidDate } = require("./date-utils.cjs");
const { shift, requiredRounds } = require("./price-periods.cjs");
const { makeReader, mergeRegion, validateNotices } = require("./update-regions.cjs");
const { failureResult } = require("./source-errors.cjs");

const records = { hubei: require("../data/verified/hubei.json"), gansu: require("../data/verified/gansu.json") };
const hbIndex = "https://fgw.hubei.gov.cn/fbjd/zc/zcwj/qtgk.json";
const gsIndex = "https://www.gsei.com.cn/html/1668/";
const strip = html => html.replace(/<!--[\s\S]*?-->|<[^>]+>|&(?:nbsp|ensp|emsp|#160);|[\s\u200b]/gi, "").normalize("NFKC");
const cn = date => date.split("-").map(Number).map((n, i) => n + "年月日"[i]).join("");
const sha = bytes => crypto.createHash("sha256").update(bytes).digest("hex");

function hubeiLinks(text, today) {
  const rows = JSON.parse(text).data;
  assert.ok(Array.isArray(rows) && rows.length <= 10000, "湖北公告索引异常");
  return rows.filter(r => r.channel === "公告" && /湖北成品油价格/.test(r.FILENAME) && r.PUBDATE < today)
    .sort((a, b) => b.PUBDATE.localeCompare(a.PUBDATE)).slice(0, 24).map(r => {
      const date = r.PUBDATE;
      const url = r.URL.replace(/^http:/, "https:");
      assert.ok(isValidDate(date) && r.PUBLISHER === "价格管理处" && r.EFFECTIVESTATE === "有效" &&
        strip(r.FILENAME).startsWith(cn(date) + "24时起湖北成品油价格") &&
        /^https:\/\/fgw\.hubei\.gov\.cn\/fbjd\/zc\/zcwj\/gg\/\d{6}\/t\d{8}_\d+\.shtml$/.test(url) &&
        url.includes("/t" + date.replaceAll("-", "") + "_"), "湖北公告来源或日期不符");
      return { url, publishedDate: date, effectiveDate: shift(date, 1) };
    });
}

function hubeiTable(entry, html) {
  const { publishedDate: date } = entry;
  const text = strip(html);
  assert.ok(text.includes("湖北省发展和改革委员会") && text.includes("发布机构:价格管理处") &&
    text.includes("自" + cn(date) + "24时起") && text.includes(cn(date) + "24时起湖北成品油价格"),
  "湖北公告机构或生效时间不符");
  // Desktop and mobile copies must agree. Locate the retail column by
  // both header levels, never take the last number from arbitrary prose.
  const values = [...html.matchAll(/<table\b[^>]*>([\s\S]*?)<\/table>/gi)]
    .filter(m => strip(m[1]).includes("92号汽油")).map(m => {
      const rows = [...m[1].matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)].map(row =>
        [...row[1].matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)].map(cell => strip(cell[1])));
      assert.equal(rows[0]?.join("|"), "品名规格|品质比率|最高批发价|最高零售价", "湖北主表头变化");
      assert.equal(rows[1]?.join("|"), "送货|不送货|吨价|升价", "湖北吨升列变化");
      function retail(grade) {
        const matches = rows.filter(r => r[0]?.split("(")[0] === grade);
        assert.ok(matches.length === 1 && matches[0].length === 6 && /^\d{4,5}$/.test(matches[0][4]) &&
          /^\d{1,2}\.\d{1,2}$/.test(matches[0][5]), "湖北升价缺失或重复 " + grade);
        return Number(matches[0][5]);
      }
      return { 92: retail("92号汽油"), 95: retail("95号汽油"), diesel: retail("0号柴油") };
    });
  assert.ok(values.length && values.length <= 3, "湖北未找到升价表");
  for (const prices of values) assert.deepEqual(prices, values[0], "湖北多份表格冲突");
  return { ...entry, prices: values[0] };
}

function gansuLinks(html, today) {
  const list = [];
  for (const match of html.matchAll(/<a\b([^>]+)>([\s\S]*?)<\/a>/gi)) {
    if (!/成品油.*最高.*零售价格/.test(strip(match[2]))) continue;
    const href = match[1].match(/href=["']([^"']+)["']/i)?.[1];
    assert.ok(href, "甘肃公告链接缺失");
    const url = new URL(href, gsIndex).href;
    const date = /^https:\/\/www\.gsei\.com\.cn\/html\/1668\/(\d{4}-\d\d-\d\d)\/content-\d+\.html$/.exec(url)?.[1];
    assert.ok(isValidDate(date), "甘肃公告地址变化");
    if (date <= today) list.push({ url, date });
  }
  return list.sort((a, b) => b.date.localeCompare(a.date));
}

function checkPdf(url) {
  assert.ok(/^https:\/\/(?:www\.gsei\.com\.cn\/attachment\/cms\/item\/\d{4}_\d{2}\/\d\d_\d\d\/[a-f0-9]+|fzgg\.gansu\.gov\.cn\/fzgg\/zfdj\/\d{6}\/\d+\/files\/[a-f0-9]+)\.pdf$/.test(url),
    "甘肃附件来源异常");
}

async function gansuFile(entry, reader) {
  const html = await reader.getText(entry.url);
  const text = strip(html);
  assert.ok(text.includes("来源:价格处") && text.includes("时间:" + entry.date) &&
    text.includes("成品油最高批发价格和最高零售价格"), "甘肃公告署名或日期异常");
  const when = text.match(/自(\d{4})年(\d{1,2})月(\d{1,2})日(零时|0时|24时)起/);
  assert.ok(when, "甘肃执行日期缺失");
  const date = [when[1], when[2].padStart(2, "0"), when[3].padStart(2, "0")].join("-");
  assert.ok(isValidDate(date), "甘肃执行日期无效");
  const effectiveDate = when[4] === "24时" ? shift(date, 1) : date;
  const publishedDate = shift(effectiveDate, -1);
  assert.ok([publishedDate, effectiveDate].includes(entry.date), "甘肃公告与执行日期冲突");
  const links = [...html.matchAll(/<a\b[^>]*href=["']([^"']+\.pdf)["'][^>]*>([\s\S]*?)<\/a>/gi)]
    .filter(m => /甘肃省成品油最高批发、零售价格表/.test(strip(m[2])));
  assert.equal(links.length, 1, "甘肃附件缺失或重复");
  const url = new URL(links[0][1], entry.url).href;
  checkPdf(url);
  const { buffer } = await reader.getBuffer(url);
  assert.ok(buffer.length <= 450000 && buffer.toString("ascii", 0, 5) === "%PDF-", "甘肃附件非有效 PDF");
  return { url, publishedDate, effectiveDate, article: entry.url, base64: buffer.toString("base64"), sha256: sha(buffer) };
}

// FC fetches only the current bulletin. The publisher knows the trusted
// history, so only it can decide how far back a catch-up must go.
async function collectProvince(id, today, after, reader = makeReader(records[id].allowedHostnames)) {
  const hubei = id === "hubei";
  const links = hubei ? hubeiLinks(await reader.getText(hbIndex), today) :
    gansuLinks(await reader.getText(gsIndex), today);
  const date = item => item.effectiveDate || item.date;
  assert.ok(links.length && new Set(links.map(date)).size === links.length, id + " 公告索引为空或日期重复");
  const targets = after ? links.filter(item => date(item) > after) : links.slice(0, 1);
  assert.ok(targets.length && targets.length <= 24, id + " 缺少可用公告");
  const notices = [];
  for (const entry of targets.reverse()) {
    const notice = hubei ? hubeiTable(entry, await reader.getText(entry.url)) : await gansuFile(entry, reader);
    if (notice.effectiveDate <= today) notices.push(notice);
  }
  assert.ok(notices.length, "政府公告尚未生效");
  return notices;
}

async function collectGovernments(today) {
  return Promise.all(Object.keys(records).map(async id => {
    try { return { id, ok: true, notices: await collectProvince(id, today) }; }
    catch (error) { return failureResult(id, error); }
  }));
}

function decodeNotice(id, notice) {
  const { url, effectiveDate, publishedDate } = notice;
  assert.ok(isValidDate(publishedDate) && shift(publishedDate, 1) === effectiveDate, id + " 价表生效日异常");
  if (id === "hubei") {
    assert.ok(/^https:\/\/fgw\.hubei\.gov\.cn\/fbjd\/zc\/zcwj\/gg\/\d{6}\/t\d{8}_\d+\.shtml$/.test(url) &&
      url.includes("/t" + publishedDate.replaceAll("-", "") + "_"), "湖北价表地址异常");
    return { url, publishedDate, effectiveDate, prices: notice.prices };
  }
  checkPdf(url);
  assert.ok(typeof notice.base64 === "string" && notice.base64.length <= 600000, "甘肃附件过大");
  const bytes = Buffer.from(notice.base64, "base64");
  assert.ok(bytes.toString("base64") === notice.base64 && sha(bytes) === notice.sha256, "甘肃附件校验失败");
  const file = require("node:path").join(__dirname, "read-gansu.py");
  const prices = JSON.parse(require("node:child_process").execFileSync(
    process.platform === "win32" ? "python" : "python3", [file, effectiveDate],
    { input: bytes, timeout: 20000, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] }));
  return { url, publishedDate, effectiveDate, prices };
}

async function updateGovernments(result, today, relay, collect = collectProvince) {
  for (const [id, record] of Object.entries(records)) {
    try {
      const old = result.data.regions[id];
      assert.ok(!old || old.checkedAt <= today, "政府核对日期回退");
      const required = old ? requiredRounds(result.data, id, today) : [];
      const previous = old?.grades["92"].history.at(-1).date;
      const delivered = relay?.find(r => r.id === id);
      const fromCloud = delivered?.ok && required.length <= 1;
      const rows = fromCloud ? delivered.notices : await collect(id, today, required.length > 1 ? previous : undefined);
      const notices = rows.map(row => decodeNotice(id, row));
      validateNotices(record, notices, today);
      const latest = notices.at(-1);
      if (old && latest.effectiveDate !== previous) {
        assert.deepEqual(notices.filter(n => n.effectiveDate > previous).map(n => n.publishedDate), required,
          id + " 政府历史缺期或出现非调价日");
      }
      const next = structuredClone(result.data);
      mergeRegion(next, record, notices, today);
      result.data = next;
      result.direct.push({ id, ok: true, automatic: true, latest, transport: fromCloud ? "FC" : "GitHub" });
    } catch (error) {
      result.direct.push(failureResult(id, error));
    }
  }
}

module.exports = { records, hubeiLinks, hubeiTable, gansuLinks, gansuFile, collectProvince,
  collectGovernments, decodeNotice, updateGovernments };
