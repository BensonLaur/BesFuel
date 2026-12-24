"use strict";
const assert = require("node:assert/strict");
const { nextWindowAfter } = require("./next-window.cjs");
const { failureResult } = require("./source-errors.cjs");
const shift = (date, days) => new Date(Date.parse(date) + days * 86400000).toISOString().slice(0, 10);

// Enumerate the intervening adjustment windows, not the number of days the
// downloader was offline. Only verified no-change decisions can remove a date.
function requiredRounds(data, id, today) {
  const old = data.regions[id];
  const after = old.grades["92"].history.at(-1).date;
  assert.ok(["95", "diesel"].every(grade => old.grades[grade].history.at(-1).date === after),
    "旧价表各油号日期不一致");
  return requiredAfter(data, shift(after, -1), today);
}

// A seasonal conversion can change the per-litre history between price windows.
// Anchor the next window to the actual tonne notice in that case.
function requiredAfter(data, publishedDate, today) {
  const unchanged = new Set((data.nationalAdjustment.unchangedNotices || []).map(item => item.date));
  const decision = data.nationalAdjustment.nextAdjustment?.notice;
  if (decision?.kind === "unchanged") unchanged.add(decision.date);
  const required = [];
  let date = publishedDate;
  for (let rounds = 0; ; rounds++) {
    date = nextWindowAfter(date, date);
    assert.ok(date && rounds <= 12, "缺少已核实的调价日历或中断超过十二轮");
    if (date >= today) return required;
    if (!unchanged.has(date)) required.push(date);
  }
}

function checkContinuity(data, id, publishedDate, today) {
  if (Date.parse(publishedDate) - Date.parse(data.regions[id].checkedAt) <= 3 * 86400000) return;
  const expected = requiredRounds(data, id, today);
  assert.ok(expected.length === 1 && expected[0] === publishedDate,
    "公告检查中断，需补齐期间历史");
}

// The central decision can precede a regional publication. A reachable but
// stale list is not proof that a previous round's prices are still current.
function checkRegionalCoverage(result, initial, asOf) {
  const notice = result.data.nationalAdjustment.nextAdjustment?.notice;
  if (notice?.kind !== "adjusted" || notice.date >= asOf) return;
  for (const item of [...result.sources, ...result.monitors, ...result.direct]) {
    const region = result.data.regions[item.id];
    if (!region || !item.ok || item.needsReview || region.effectiveLabel.slice(0, 10) >= notice.date) continue;
    const prior = initial.regions[item.id];
    if (prior) result.data.regions[item.id] = structuredClone(prior);
    const reason = "尚未取得 " + notice.date + " 调价后的地区价表";
    if (shift(notice.date, 1) === asOf) {
      Object.assign(item, { pending: true, reason });
    } else {
      delete item.pending;
      const failure = failureResult(item.id, new Error(reason));
      failure.failure.url = region.source.url;
      Object.assign(item, failure);
    }
  }
}

module.exports = { shift, requiredAfter, requiredRounds, checkContinuity, checkRegionalCoverage };
