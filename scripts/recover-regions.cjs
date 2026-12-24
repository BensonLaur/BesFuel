"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { shift, requiredRounds } = require("./price-periods.cjs");
const { validateNotices, mergeRegion } = require("./update-regions.cjs");
const { validateSnapshot } = require("./validate-data.cjs");
const { readHunan } = require("./automatic-hunan.cjs");
const { parseBinary, parseZhejiang } = require("./automatic-documents.cjs");
const { collectTable } = require("./automatic-tables.cjs");
const { failureResult } = require("./source-errors.cjs");

const monitors = new Set(["henan", "hunan", "xinjiang-dushanzi", "xinjiang-karamay-main", "zhejiang"]);
// The deployed FC predates these specific format changes. During the
// transition, re-run the upgraded official adapter only for its known failure.
const legacyErrors = {
  guangxi: /公告列表缺失/,
  henan: /生效日或适用油品|标题、日期或来源/,
  hunan: /未知油价公告标题|XLS 价格表链接缺失/,
  jiangsu: /公告标题或发布单位/,
  "sichuan-zone1": /未知油价公告标题/,
  "sichuan-zone2": /未知油价公告标题|列表中未找到成品油/,
  "sichuan-zone3": /未知油价公告标题/,
  "xinjiang-dushanzi": /双价区表不符/,
  "xinjiang-karamay-main": /升价表、单位/,
  zhejiang: /栏目、来源或日期|不调整结论或落款/,
};
const sources = new Set(["guangxi", "jiangsu", "sichuan-zone1", "sichuan-zone3"]);

// A long interruption is safe to repair only when each intervening round is
// accounted for. Missing dates, even when the two endpoints agree, are not
// evidence of unchanged prices. Never advance the old check date to pass a guard.
function mergeHistory(initial, record, rows, today) {
  const old = initial.regions[record.id];
  assert.ok(old && old.checkedAt <= today, "历史核价日期回退");
  const after = old.grades["92"].history.at(-1).date;
  validateSnapshot(initial);
  validateNotices(record, rows, today);
  const fresh = rows.filter(row => row.effectiveDate > after);
  const required = requiredRounds(initial, record.id, today);
  assert.deepEqual(fresh.map(row => row.publishedDate), required, record.id + "：需补齐期间历史 " + required.join("、"));
  for (const row of rows) {
    assert.equal(row.effectiveDate, shift(row.publishedDate, 1), "历史公告未在当日24时生效");
    assert.ok(!row.requiresManualLiterReview && !row.requiresManualCoefficientReview, "附件或折算尚未核实");
  }
  const next = structuredClone(initial);
  mergeRegion(next, record, rows, today);
  validateSnapshot(next);
  return next;
}

async function documentRows(id, src, after, today) {
  const adapter = require("./monitors/" + id + ".cjs");
  let history = await adapter.history({ ...src, after, today });
  if (!history.length) history = await adapter.history({ ...src, after: shift(after, -1), today });
  const rows = [];
  for (const notice of history) {
    if (id === "hunan") {
      rows.push(await readHunan(notice, src));
    } else if (id === "zhejiang") {
      const parsed = parseZhejiang(await src.getText(notice.url), notice);
      if (parsed.unchanged) {
        const previous = rows.at(-1)?.effectiveDate || after;
        assert.equal(shift(parsed.unchanged, 1), previous, "浙江不调整公告与此前价格不符");
        rows.latestNotice = { kind: "unchanged", date: notice.publishedDate, title: notice.title,
          sourceUrl: notice.url, priceSourceUrl: rows.at(-1)?.url };
        continue;
      }
      delete rows.latestNotice;
      rows.push({ ...notice, prices: parsed.prices, requiresManualLiterReview: false });
    } else {
      rows.push(notice);
    }
  }
  return rows;
}

async function sichuanRows(src, after, today) {
  // All three zones are in the same Word document. The province adapter
  // verifies the notice and first column; the second reader checks its own
  // administrative scope and header before accepting the middle column.
  const province = require("./sources/sichuan-zone1.cjs");
  const notices = await province.collect({ ...src, today });
  const rows = [];
  for (const notice of notices.filter(row => row.effectiveDate >= after)) {
    const { buffer } = await src.getBuffer(notice.attachmentUrl);
    const document = { sha256: crypto.createHash("sha256").update(buffer).digest("hex"), base64: buffer.toString("base64") };
    const prices = await parseBinary("sichuan", document, notice);
    rows.push({ ...notice, prices: prices["sichuan-zone2"], attachmentSha256: document.sha256 });
  }
  return rows;
}

function supports(id) {
  return sources.has(id) || monitors.has(id) || id === "sichuan-zone2" || id === "jiangxi";
}

async function recoverRegion(initial, id, today, reader, expected) {
  assert.ok(supports(id), "未审核的恢复来源");
  const old = initial.regions[id];
  const after = old.grades["92"].history.at(-1).date;
  const record = sources.has(id) ? require("./sources/" + id + ".cjs") : require("../data/verified/" + id + ".json");
  const src = reader(record.allowedHostnames);
  let rows;
  if (sources.has(id)) {
    const notices = await record.collect({ ...src, today, anchor: shift(after, -1) });
    rows = notices.filter(row => row.effectiveDate >= after);
  } else if (id === "sichuan-zone2") {
    rows = await sichuanRows(src, after, today);
  } else if (id === "jiangxi") {
    rows = await collectTable(record, src, today);
  } else {
    rows = await documentRows(id, src, after, today);
  }
  if (expected && rows.latestNotice) {
    assert.equal(expected.kind, "unchanged", "不调整公告与本轮证据冲突");
    assert.equal(expected.url, rows.latestNotice.sourceUrl, "不调整公告来源冲突");
    assert.equal(expected.publishedDate, rows.latestNotice.date, "不调整公告日期冲突");
  }
  if (!rows.length && rows.latestNotice) {
    const latest = rows.latestNotice;
    assert.equal(requiredRounds(initial, id, today).length, 0, "不调整公告之前存在未核价周期");
    assert.ok(old.checkedAt <= today && latest.date <= today && (!old.latestNotice || old.latestNotice.date <= latest.date), "公告日期回退");
    const data = structuredClone(initial);
    data.regions[id].checkedAt = today;
    data.regions[id].latestNotice = { ...latest, priceSourceUrl: old.source.url };
    if (data.checkedAt < today) data.checkedAt = today;
    validateSnapshot(data);
    return { data, latest: { ...latest, url: latest.sourceUrl, publishedDate: latest.date }, notices: [] };
  }
  const latest = rows.at(-1);
  assert.ok(latest && latest.effectiveDate >= after, id + "：官网未提供待补的有效价表");
  if (expected && !rows.latestNotice) {
    assert.equal(latest.url, expected.url, id + "：补采公告与本轮证据不一致");
    assert.equal(latest.publishedDate, expected.publishedDate, id + "：补采日期与本轮证据不一致");
    if (expected.prices) assert.deepEqual(latest.prices, expected.prices, id + "：补采与本轮价格冲突");
    if (expected.attachmentUrl) assert.equal(latest.attachmentUrl, expected.attachmentUrl, "附件地址冲突");
  }
  const data = mergeHistory(initial, record, rows, today);
  return { data, latest, notices: rows.filter(row => row.effectiveDate > after) };
}

// Recovery is deliberately separate from offline replay. Never retry a refusal,
// a certificate failure, a conflicting same-day value or a broken file digest.
async function recoverFailed(result, bundle, today, reader, legacy) {
  const readers = new Map();
  function shared(hosts) {
    const key = JSON.stringify([...hosts].sort());
    if (!readers.has(key)) {
      const src = reader(hosts);
      const requests = new Map();
      const cached = method => url => {
        const identity = method + ":" + url;
        if (!requests.has(identity)) requests.set(identity, src[method](url));
        return requests.get(identity);
      };
      readers.set(key, { getText: cached("getText"), getBuffer: cached("getBuffer") });
    }
    return readers.get(key);
  }
  for (const item of [...result.sources, ...result.monitors, ...result.direct]) {
    if (item.ok || !supports(item.id) || item.recovery) continue;
    const category = item.failure?.category;
    const transient = ["timeout", "network", "dns"].includes(category) ||
      (category === "http" && item.failure.status >= 500 && item.failure.status < 600);
    const gap = /中断，需补齐|无交集，需补齐/.test(item.error);
    const upgraded = legacy && legacyErrors[item.id]?.test(item.error);
    const emptyIndex = item.id === "jiangxi" && /官方首页没有完整油价公告列表|江西公告列表缺失/.test(item.error);
    if (!transient && !(category === "validation" && (gap || upgraded || emptyIndex))) continue;
    const relay = bundle.monitors.find(entry => entry.id === item.id);
    const recovery = { attempted: true, error: item.error, failure: item.failure };
    try {
      const repaired = await recoverRegion(result.data, item.id, today, shared, relay?.ok ? relay.latest : undefined);
      recovery.notices = repaired.notices;
      result.data = repaired.data;
      Object.assign(item, { ok: true, latest: repaired.latest, automatic: true, needsReview: false, transport: "GitHub", recovery });
      delete item.failure;
      delete item.error;
    } catch (error) {
      const failed = failureResult(item.id, error);
      // A temporary fallback outage must not erase the primary validation error.
      if (failed.failure.category === "validation") Object.assign(item, failed);
      item.recovery = { ...recovery, retryError: failed.error };
    }
  }
  return result;
}

module.exports = { mergeHistory, recoverRegion, recoverFailed };
