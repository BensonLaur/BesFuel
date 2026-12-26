"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { shift, requiredRounds } = require("./price-periods.cjs");
const { validateNotices, mergeRegion } = require("./update-regions.cjs");
const { validateSnapshot } = require("./validate-data.cjs");
const { readHunan } = require("./automatic-hunan.cjs");
const { parseBinary, parseZhejiang } = require("./automatic-documents.cjs");
const { collectTable } = require("./automatic-tables.cjs");
const { failureResult } = require("./source-errors.cjs");
const { loadModules } = require("./cloud-bundle.cjs");
const { isValidDate } = require("./date-utils.cjs");
const { checkMonitors, verifyReviewedImages, classifyMonitor } = require("./check-monitors.cjs");
const { AUTOMATIC_MONITORS, IMAGE_MONITORS, recoverableRelayFailure, sharedReader } = require("./recovery-policy.cjs");

const monitors = new Set([...AUTOMATIC_MONITORS, "hunan", "zhejiang"]);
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
// Use the same reviewed source registry as the primary collector. Never
// turn a region ID from an error message into a module path on its own.
const sources = new Map(loadModules("sources").map(source => [source.id, source]));
const tables = new Set(["hainan", "jiangxi"]);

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
  if (!adapter.history) {
    assert.ok(AUTOMATIC_MONITORS.includes(id), "未授权的单期升价来源");
    const latest = await adapter.collect({ ...src, today });
    assert.ok(latest.prices && !latest.kind && latest.prices["95"] > latest.prices["92"],
      id + "：未找到完整的当期零售升价");
    // mergeHistory verifies every intervening window. A latest-only adapter
    // cannot fill multiple missed adjustments or guess earlier price points.
    return [latest];
  }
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
  return sources.has(id) || monitors.has(id) || id === "sichuan-zone2" || tables.has(id);
}

async function recoverRegion(initial, id, today, reader, expected) {
  assert.ok(supports(id), "未审核的恢复来源");
  const old = initial.regions[id];
  const after = old.grades["92"].history.at(-1).date;
  const record = sources.get(id) || require("../data/verified/" + id + ".json");
  const src = reader(record.allowedHostnames);
  let rows;
  if (sources.has(id)) {
    const notices = await record.collect({ ...src, today, anchor: shift(after, -1) });
    rows = notices.filter(row => row.effectiveDate >= after);
    if (notices.latestNotice) rows.latestNotice = notices.latestNotice;
  } else if (id === "sichuan-zone2") {
    rows = await sichuanRows(src, after, today);
  } else if (tables.has(id)) {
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

function approvedImage(id, date, url) {
  if (!isValidDate(date)) return null;
  const file = path.join(__dirname, "../data/verified", id + "-" + date.replaceAll("-", "") + ".json");
  if (!fs.existsSync(file)) return null;
  const record = require(file);
  assert.equal(record.id, id, "图片核验记录价区不符");
  return record.notices.find(row => row.publishedDate === date && row.url === url && row.imageSha256);
}

// A lagging index (e.g. Xi'an) can use a parallel listing to rediscover
// exactly the already signed-off bulletin. Never copy a sibling's prices.
// Matching names, dates or even same-day prices alone are insufficient.
async function confirmSharedImage(data, monitor, fresh, candidates, reader) {
  const stored = data.regions[monitor.id];
  const date = stored.effectiveLabel.slice(0, 10);
  if (fresh.latest.publishedDate >= date) return fresh;
  const proof = approvedImage(monitor.id, date, stored.source.url);
  if (!proof || proof.dieselImageUrl) return fresh;
  const sibling = candidates.find(item => item.ok && item.id !== monitor.id &&
    IMAGE_MONITORS.includes(item.id) && item.latest?.url === stored.source.url &&
    item.latest.publishedDate === date && item.latest.imageUrl === proof.imageUrl &&
    !item.latest.prices && !item.confirmedBy);
  if (!sibling) return fresh;
  const latest = { url: stored.source.url, publishedDate: date, imageUrl: proof.imageUrl,
    requiresManualPriceReview: true };
  await verifyReviewedImages(monitor, latest, reader(monitor.allowedHostnames));
  return { ...classifyMonitor(monitor, latest, data), confirmedBy: sibling.id };
}

async function recoverImages(result, reader, today) {
  const failures = result.monitors.filter(i => IMAGE_MONITORS.includes(i.id) && !i.recovery && recoverableRelayFailure(i));
  if (!failures.length) return;
  const modules = failures.map(item => require("./monitors/" + item.id + ".cjs"));
  const fresh = await checkMonitors({ modules, data: result.data, reader, today });
  const candidates = [...result.monitors, ...fresh];
  for (const [index, item] of failures.entries()) {
    const recovery = { attempted: true, from: "FC", error: item.error, failure: item.failure, stage: "image" };
    const { id } = item;
    try {
      const checked = fresh[index];
      if (!checked.ok) throw Object.assign(new Error(checked.error), { details: checked.failure });
      const old = result.data.regions[id];
      assert.ok(old?.checkedAt <= today, id + "：图片核对日期回退");
      const updated = await confirmSharedImage(result.data, modules[index], checked, candidates, reader);
      const { latest } = updated;
      assert.ok(isValidDate(latest.publishedDate) && latest.publishedDate >= old.effectiveLabel.slice(0, 10) &&
        latest.publishedDate < today, id + "：图片公告日期回退或尚未生效");
      const evidence = approvedImage(id, latest.publishedDate, latest.url);
      // checkMonitors already ran verifyReviewedImages with this same record.
      if (evidence && !updated.needsReview) {
        assert.ok(evidence.effectiveDate === shift(latest.publishedDate, 1) &&
          ["92", "95", "diesel"].every(grade => old.grades[grade].price === evidence.prices[grade] &&
            old.grades[grade].history.at(-1).date === evidence.effectiveDate), id + "：已核图片与本地价表冲突");
        assert.equal(requiredRounds(result.data, id, today).length, 0, id + "：尚未取得新一期图片");
        old.checkedAt = today;
        if (result.data.checkedAt < today) result.data.checkedAt = today;
      } else {
        updated.needsReview = true;
      }
      Object.assign(item, updated, { recovery, transport: "GitHub", automatic: false });
      delete item.failure;
      delete item.error;
    } catch (error) {
      const failed = failureResult(id, error);
      if (failed.failure.category === "validation") Object.assign(item, failed);
      item.recovery = { ...recovery, retryError: failed.error };
    }
  }
}

// Recovery is deliberately separate from offline replay. Never retry a refusal,
// a certificate failure, a conflicting same-day value or a broken file digest.
async function recoverFailed(result, bundle, today, reader, legacy) {
  const shared = sharedReader(reader);
  await recoverImages(result, shared, today);
  for (const item of [...result.sources, ...result.monitors, ...result.direct]) {
    if (item.ok || item.recovery || !supports(item.id)) continue;
    const category = item.failure?.category;
    const transient = recoverableRelayFailure(item);
    const gap = /中断，需补齐|无交集，需补齐/.test(item.error);
    const upgraded = legacy && legacyErrors[item.id]?.test(item.error);
    const emptyIndex = item.id === "jiangxi" && /官方首页没有完整油价公告列表|江西公告列表缺失/.test(item.error);
    if (!transient && !(category === "validation" && (gap || upgraded || emptyIndex))) continue;
    const relay = bundle.monitors.find(entry => entry.id === item.id);
    const recovery = { attempted: true, from: "FC", error: item.error, failure: item.failure };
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

module.exports = { mergeHistory, recoverRegion, recoverFailed, supports };
