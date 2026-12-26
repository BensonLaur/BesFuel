"use strict";
const assert = require("node:assert/strict");
const { nextWindowAfter } = require("./next-window.cjs");
const { shift, requiredAfter } = require("./price-periods.cjs");
const { isValidDate } = require("./date-utils.cjs");
const { failureResult } = require("./source-errors.cjs");
const { provinces, plans, pilot } = require("./sinopec-areas.cjs");
const { sourceUrl, grades, cents, verifyPrice, collectSinopec, parseProvince } = require("./sinopec.cjs");
const { xinjiang, xjURL, validateNational } = require("./national-sources.cjs");
const { recoverableRelayFailure } = require("./recovery-policy.cjs");
const { updateGovernments, collectProvince } = require("./regional-tables.cjs");

const city = "xinjiang-urumqi";
const codes = Object.keys(provinces);
const byId = new Map(codes.flatMap(code => plans(code).map(plan => [plan.id, { code, ...plan }])));
const same = (a, b) => grades.every(g => a[g] === b[g]);

async function prepareNational(result, bundle, today) {
  const relay = bundle && validateNational(bundle);
  const fresh = relay?.today === today ? relay : null;
  const rows = fresh?.operator.results || [];
  const missing = codes.filter(code => {
    const row = rows.find(item => item.id === code);
    return !row || recoverableRelayFailure(row);
  });
  // Preserve refused requests and invalid evidence. A fresh, successful
  // government relay can still require a longer history after an outage.
  const collect = (id, ...args) => {
    const row = fresh?.governments.find(item => item.id === id);
    if (row && !row.ok && !recoverableRelayFailure(row)) {
      throw Object.assign(new Error(row.error), { details: row.failure });
    }
    return collectProvince(id, ...args);
  };
  const [retry, tonnes] = await Promise.all([
    missing.length ? collectSinopec(missing) : null,
    fresh && !recoverableRelayFailure(fresh.xinjiang) ? fresh.xinjiang : xinjiang(today),
    updateGovernments(result, today, fresh?.governments, collect)
  ]);
  const raw = {};
  for (const code of codes) {
    const batch = missing.includes(code) ? retry : fresh.operator;
    const row = batch.results.find(item => item.id === code);
    raw[code] = row.ok ? { ...row.quote, page: batch.page } : row;
  }
  return { raw, tonnes, retried: missing };
}

function median(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// One vote per other province. Repeated combinations of Shaanxi gasoline
// and diesel fields must not give a single source multiple votes.
function checkPeers(quote, quotes) {
  for (const grade of grades) {
    const other = new Map();
    for (const q of quotes) {
      if (q.code === quote.code || q.effectiveDate !== quote.effectiveDate) continue;
      if (!other.has(q.code)) other.set(q.code, new Map());
      other.get(q.code).set(grade === "diesel" ? q.diesel : q.gas, cents(q.changes[grade]));
    }
    if (other.size < 10) return false;
    const move = median([...other.values()].map(m => median([...m.values()])));
    const change = cents(quote.changes[grade]);
    assert.ok(Math.abs(change - move) <= 10 && Math.sign(change) === Math.sign(move),
      "中石化 " + quote.id + " " + grade + " 调幅与其他省份方向不一致或偏差超过 0.10 元/升");
  }
  return true;
}

function verifyRound(data, q, today) {
  const notice = data.nationalAdjustment.nextAdjustment?.notice;
  const known = notice?.date === q.publishedDate ? notice :
    data.nationalAdjustment.unchangedNotices?.find(n => n.date === q.publishedDate);
  if (notice?.date === today && q.validThrough === today) return "closing";
  assert.ok(known && ["adjusted", "unchanged"].includes(known.kind), "中石化期次与全国调价公告不符");
  assert.ok(grades.every(g => (q.changes[g] === 0) === (known.kind === "unchanged")), "中石化与全国调价状态不符");
  return known.kind;
}

function checkTonnes(data, quote, tonnes, today, kind) {
  if (!tonnes?.ok) throw Object.assign(new Error(tonnes?.error || "新疆吨价不可用"), { details: tonnes?.failure });
  assert.equal(tonnes.notices.length, 2);
  const [now, prev] = tonnes.notices;
  for (const notice of tonnes.notices) {
    assert.ok(xjURL.test(notice.url) && isValidDate(notice.date) && notice.date < today &&
      grades.every(g => Number.isInteger(notice.tonnes[g]) && notice.tonnes[g] >= 1000 && notice.tonnes[g] <= 30000),
    "新疆政府吨价证据异常");
  }
  assert.deepEqual(requiredAfter(data, prev.date, today), [now.date], "新疆政府吨价缺期");
  if (kind === "adjusted") {
    assert.equal(now.date, quote.publishedDate, "新疆与中石化调价日期冲突");
    for (const grade of grades) {
      const move = now.tonnes[grade] - prev.tonnes[grade];
      assert.equal(Math.sign(move), Math.sign(quote.changes[grade]), "新疆吨价与乌鲁木齐升价方向冲突");
    }
  }
}

function assess(data, q, today, kind, hasPeers, tonnes, prior) {
  if (q.id === city) {
    assert.ok(hasPeers, "乌鲁木齐缺少足够的同轮报价供校验");
    checkTonnes(data, q, tonnes, today, kind);
    return "reference";
  }
  if (q.id === "liaoning") {
    const ref = data.retailReferences?.liaoning;
    assert.ok(ref && !ref.suspended && ref.checkedAt === today && same(ref.periods.at(-1).prices, q.prices),
      "辽宁双源核验未通过");
    return "reference";
  }
  const region = data.regions[q.id];
  if (!region) return "unavailable";
  const last = region.grades["92"].history.at(-1).date;
  const price = g => region.grades[g].price;
  const verified = region.effectiveLabel.slice(0, 10);
  const isCurrent = last >= q.effectiveDate || (kind === "unchanged" &&
    requiredAfter(data, verified, today).length === 0);
  if (isCurrent) {
    const mismatches = grades.filter(g => price(g) !== q.prices[g]);
    assert.ok(!mismatches.length, region.name + " 当期政府价与中石化冲突 " +
      mismatches.map(g => g + " " + price(g) + "/" + q.prices[g]).join("、"));
    return "matched";
  }
  if (!pilot.includes(q.id) || !hasPeers || kind === "closing") return "unavailable";
  // Only bridge a proven price chain. After a missed round the last checked
  // operator quote can be the anchor, but a conflict cannot bootstrap one.
  const lastRound = requiredAfter(data, verified, today);
  const anchored = lastRound.length === 1 && lastRound[0] === q.publishedDate &&
    grades.every(g => q.previous[g] === price(g));
  const continuation = prior?.mode === "backup" && (prior.validThrough === q.publishedDate &&
    same(prior.prices, q.previous) || prior.effectiveDate === q.effectiveDate && same(prior.prices, q.prices));
  assert.ok(anchored || continuation, "中石化备用价未衔接上次可信价格 " + q.id);
  return "backup";
}

function validateComparisons(data) {
  const report = data.sinopec;
  if (!report) return;
  assert.ok(report.version === 1 && report.sourceUrl === sourceUrl && report.unit === "元/升" &&
    isValidDate(report.checkedAt) && report.checkedAt <= data.checkedAt, "中石化快照来源或日期异常");
  const history = report.urumqiHistory || [];
  let date = "";
  for (const point of history) {
    assert.ok(isValidDate(point.date) && date < point.date && point.date <= report.checkedAt, "乌鲁木齐历史日期异常");
    verifyPrice(point.prices, { 92: 0, 95: 0, diesel: 0 });
    assert.deepEqual(Object.keys(point.prices).sort(), grades);
    date = point.date;
  }
  if (report.quotes[city]) {
    assert.ok(history.length && date === shift(report.xinjiang.notices[0].date, 1) &&
      same(history.at(-1).prices, report.quotes[city].prices), "乌鲁木齐历史与当期报价冲突");
  }
  const quotes = Object.values(report.quotes);
  for (const [id, q] of Object.entries(report.quotes)) {
    const plan = byId.get(id);
    assert.ok(plan && q.id === id && q.gas === plan.gas && q.diesel === plan.diesel && q.code === plan.code &&
      Number.isSafeInteger(q.periodId) && q.periodId > 0 && isValidDate(q.publishedDate) &&
      q.effectiveDate === shift(q.publishedDate, 1) && q.effectiveDate <= report.checkedAt &&
      q.validThrough === nextWindowAfter(q.publishedDate, q.publishedDate) && q.validThrough >= report.checkedAt,
    "中石化价区或时效异常 " + id);
    for (const values of [q.prices, q.previous, q.changes]) assert.deepEqual(Object.keys(values).sort(), grades);
    verifyPrice(q.prices, q.changes);
    verifyPrice(q.previous, q.changes);
    assert.ok(grades.every(g => cents(q.prices[g]) - cents(q.previous[g]) === cents(q.changes[g])), "中石化调幅冲突");
    const kind = verifyRound(data, q, report.checkedAt);
    if (q.mode === "backup") {
      assert.ok(pilot.includes(id) && data.regions[id]?.grades["92"].history.at(-1).date < q.effectiveDate &&
        checkPeers(q, quotes), "中石化备用范围异常");
    } else {
      assert.equal(q.mode, assess(data, q, report.checkedAt, kind, checkPeers(q, quotes), report.xinjiang), "中石化状态冲突");
    }
  }
}

function compareNational(result, { raw, tonnes, retried = [] }, today) {
  const { data } = result;
  const old = { ...data.sinopec?.anchors, ...data.sinopec?.quotes };
  const priorHistory = data.sinopec?.urumqiHistory || [];
  const report = { version: 1, checkedAt: today, sourceUrl, unit: "元/升", quotes: {} };
  let candidates = [];
  const audits = [];
  function fail(id, error) {
    const item = failureResult("sinopec-" + id, error);
    item.failure.url ||= sourceUrl;
    audits.push(item);
  }
  for (const code of codes) {
    try {
      const view = raw[code];
      if (view?.ok === false) throw Object.assign(new Error(view.error), { details: view.failure });
      const parsed = parseProvince(code, view, today, old);
      for (const q of parsed) verifyRound(data, q, today);
      candidates.push(...parsed);
    } catch (error) {
      for (const plan of plans(code)) fail(plan.id, error);
    }
  }
  // A rejected quote must not be another area's last vote for enabling
  // backup. Re-evaluate survivors until the same set passes together.
  while (candidates.length) {
    const accepted = [];
    for (const q of candidates) {
      try {
        const kind = verifyRound(data, q, today);
        const peers = checkPeers(q, candidates);
        const mode = assess(data, q, today, kind, peers, tonnes, old[q.id]);
        if (q.id === city && priorHistory.length) {
          const last = priorHistory.at(-1);
          const day = shift(tonnes.notices[0].date, 1);
          assert.ok(day > last.date || day === last.date && same(last.prices, q.prices), "乌鲁木齐已核历史冲突");
        }
        accepted.push({ q, mode, peers });
      } catch (error) { fail(q.id, error); }
    }
    if (accepted.length !== candidates.length) {
      candidates = accepted.map(item => item.q);
      continue;
    }
    for (const { q, mode, peers } of accepted) {
      report.quotes[q.id] = { ...q, mode };
      audits.push({ id: "sinopec-" + q.id, ok: true, mode, peers, automatic: true,
        transport: retried.includes(q.code) ? "GitHub" : "FC", latest: { ...q, url: sourceUrl } });
    }
    break;
  }
  // An offline round must not erase the predecessor needed if the upstream
  // archive resets in January. Never offer these anchors as current quotes.
  for (const [id, q] of Object.entries(old)) {
    if (report.quotes[id] || !byId.has(id) || q.validThrough < shift(today, -31)) continue;
    report.anchors ||= {};
    report.anchors[id] = q;
  }
  if (!report.quotes.liaoning && data.retailReferences?.liaoning) {
    data.retailReferences.liaoning.suspended = true;
  }
  // Keep operator history separate from the governmental series, including
  // during an outage. A repeated no-change window adds no point.
  const active = report.quotes[city];
  report.urumqiHistory = priorHistory.slice();
  if (active) {
    report.xinjiang = tonnes;
    const last = priorHistory.at(-1);
    const effective = shift(tonnes.notices[0].date, 1);
    if (!last || last.date < effective) report.urumqiHistory.push({ date: effective, prices: active.prices });
  }
  if (today > data.checkedAt) data.checkedAt = today;
  data.sinopec = report;
  validateComparisons(data);
  return audits;
}

module.exports = { prepareNational, validateComparisons, compareNational, checkPeers, assess };
