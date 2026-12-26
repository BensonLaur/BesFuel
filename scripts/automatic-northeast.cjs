"use strict";
const assert = require("node:assert/strict");
const { mergeRegion, chinaDate, writeSnapshot } = require("./update-regions.cjs");
const { isValidDate } = require("./date-utils.cjs");
const { requiredAfter, shift } = require("./price-periods.cjs");
const { publishingReader } = require("./publish-reader.cjs");
const { sourceUrl, readSinopec, parseSinopec, validateRetail } = require("./liaoning-retail.cjs");
const { failureResult } = require("./source-errors.cjs");
const { heilongjiangPrices, liaoningPrices, coefficients, season } = require("./northeast-sources.cjs");

const zones = ["heilongjiang-south", "heilongjiang-north"];
const grades = ["92", "95", "diesel"];
const records = Object.fromEntries([...zones, "liaoning"].map(id => [id, require("../data/verified/" + id + ".json")]));

// Coefficients are published to 0.01 L/t. Divide using integer hundredths and
// integer cents, rounding half up exactly once after division.
function perLitre(tonnes, factors) {
  return Object.fromEntries(grades.map(grade => {
    const divisor = Math.round(factors[grade] * 100);
    const cents = Math.floor((tonnes[grade] * 20000 + divisor) / (2 * divisor));
    return [grade, cents / 100];
  }));
}

function convertedPrices(record, id, effectiveDate) {
  const period = record.periods.find(item => item.validFrom <= effectiveDate && effectiveDate <= item.validThrough);
  const item = record.notices.findLast(row => row.effectiveDate <= effectiveDate) || records[id].notices.at(-1);
  assert.ok(period && item.effectiveDate <= effectiveDate, "缺少当期黑龙江价表或折算系数");
  return { url: item.url, prices: perLitre(item.retailPerTonne || item.tonPrices, period[id.split("-")[1]]) };
}

// The site build independently replays every covered event, including
// season-only midpoints, against the stored tonne prices and official links.
function validateConversions(data, record) {
  const latest = record.notices.at(-1);
  const active = record.periods.at(-1);
  const dates = new Set(record.notices.map(item => item.effectiveDate));
  let previous;
  for (const period of record.periods) {
    const { from, through } = season(period.validFrom);
    assert.ok(period.validFrom === from && period.validThrough === through &&
      (!previous || shift(previous.validThrough, 1) === from) &&
      /^https:\/\/drc\.hlj\.gov\.cn\/drc\/c111433\/\d{6}\/c00_\d+\.shtml$/.test(period.url),
    "黑龙江系数来源或适用期异常");
    if (from >= record.notices[0].effectiveDate) dates.add(from);
    previous = period;
  }
  for (const id of zones) {
    const region = data.regions[id];
    assert.ok(region.source.url === latest.url && region.conversionSource.url === active.url &&
      active.validFrom <= record.checkedAt && record.checkedAt <= active.validThrough &&
      active.validThrough === region.priceValidThrough, "黑龙江价格或系数来源不一致");
    const history = [...dates].sort().map(date => ({ date, ...convertedPrices(record, id, date) }));
    for (const grade of grades) {
      const points = region.grades[grade].history.filter(point => point.date >= history[0].date);
      assert.ok(points.length === history.length && points.every((point, index) =>
        point.date === history[index].date && point.sourceUrl === history[index].url &&
        point.price === history[index].prices[grade]) && region.grades[grade].price === points.at(-1).price,
      "黑龙江升价与吨价、系数不符");
    }
  }
}

function validateTonnes(data) {
  for (const [province, record] of Object.entries(data.officialTonnes || {})) {
    assert.ok(["liaoning", "heilongjiang"].includes(province) && record.unit === "元/吨" &&
      isValidDate(record.checkedAt) && record.checkedAt <= data.checkedAt && record.notices.length, "吨价记录异常");
    let prior = "";
    for (const notice of record.notices) {
      const { publishedDate, effectiveDate, url, attachmentSha256, retailPerTonne } = notice;
      assert.ok(isValidDate(publishedDate) && publishedDate > prior && effectiveDate === shift(publishedDate, 1) &&
        effectiveDate <= record.checkedAt && /^[a-f0-9]{64}$/.test(attachmentSha256), "吨价历史日期或附件摘要异常");
      prior = publishedDate;
      assert.ok(["89", ...grades].every(grade => Number.isInteger(retailPerTonne[grade]) &&
        retailPerTonne[grade] >= 3000 && retailPerTonne[grade] <= 25000), "吨价范围异常");
      assert.ok(retailPerTonne["92"] === Math.round(retailPerTonne["89"] * 106 / 100) &&
        retailPerTonne["95"] === Math.round(retailPerTonne["89"] * 112 / 100), "汽油标号与吨价比例不符");
      if (province === "liaoning") {
        assert.ok(notice.requiresManualLiterReview && !notice.prices && !data.regions.liaoning &&
          /^https:\/\/fgw\.ln\.gov\.cn\/fgw\/articleFileDir\/\d{4}-\d{2}\/\d{2}\/[a-f0-9]{32}\/\d+\.pdf$/.test(url) &&
          url.split("/").at(-1).startsWith(publishedDate.replaceAll("-", "")) &&
          url.startsWith("https://fgw.ln.gov.cn/fgw/articleFileDir/" + publishedDate.slice(0, 7) + "/" + publishedDate.slice(8) + "/"),
        "辽宁只允许收录官方 PDF 吨价");
      } else {
        assert.match(url, /^https:\/\/drc\.hlj\.gov\.cn\/drc\/c111486\/\d{6}\/c00_\d+\.shtml$/);
        assert.ok(url.includes("/" + publishedDate.slice(0, 7).replace("-", "") + "/") &&
          new URL(notice.imageUrl).href === notice.imageUrl && notice.imageUrl.startsWith(url.replace(/c00_(\d+)\.shtml$/, "$1/images/")), "黑龙江图片与公告不符");
      }
    }
    if (province === "heilongjiang") validateConversions(data, record);
  }
}

function verifyOverlap(anchor, first) {
  if (anchor.publishedDate !== first.publishedDate) return;
  const prices = anchor.retailPerTonne || anchor.tonPrices;
  assert.ok(anchor.url === first.url && grades.every(grade => prices[grade] === first.retailPerTonne[grade]) &&
    (!anchor.attachmentSha256 || anchor.attachmentSha256 === first.attachmentSha256),
  "同日价表与已核实记录冲突");
}

async function convertBoth(data, initial, record, reader, today) {
  const prior = initial.regions[zones[0]];
  const start = prior.grades["92"].history.at(-1).date;
  const dates = new Set([start]);
  for (const id of zones) {
    const region = initial.regions[id];
    assert.ok(region.checkedAt <= today && grades.every(grade => region.grades[grade].history.at(-1).date === start) &&
      region.source.url === prior.source.url, "黑龙江南北区已核实的历史或核对日期不一致");
  }
  for (const item of record.notices) if (item.effectiveDate >= start) dates.add(item.effectiveDate);
  // Insert a separate midnight price on 1 May / 1 November even when there
  // is no adjustment. A coincident new price and season produce one point.
  for (let day = shift(season(start).through, 1); day <= today; day = shift(season(day).through, 1)) {
    dates.add(day);
  }
  const ordered = [...dates].sort();
  const existing = record.periods || [prior.conversionSource];
  const periods = await coefficients(reader, ordered, existing);
  record.periods = [...existing.filter(item => item.validThrough < periods[0].validFrom), ...periods];

  for (const id of zones) {
    const source = records[id];
    const active = periods.at(-1);
    const notices = ordered.map(effectiveDate => ({
      publishedDate: shift(effectiveDate, -1), effectiveDate, ...convertedPrices(record, id, effectiveDate)
    }));
    // Re-evaluate the existing endpoint as well: a conflict must roll back
    // both zones, including their check dates.
    mergeRegion(data, { ...source, priceScope: source.priceScope.replace("夏季", "当季"),
      conversion: { url: active.url, validThrough: active.validThrough, ruleUrl: source.conversion.ruleUrl } }, notices, today);
    const region = data.regions[id];
    const last = notices.at(-1).effectiveDate;
    if (last > record.notices.at(-1).effectiveDate) region.effectiveLabel = last + " 00:00 起";
  }
}

async function collect(data, initial, province, today, reader) {
  const hl = province === "heilongjiang";
  const old = initial.officialTonnes?.[province];
  const seed = records[hl ? zones[0] : "liaoning"];
  const anchor = (old || seed).notices.at(-1);
  assert.ok(isValidDate(today) && (old || seed).checkedAt <= today, "拒绝吨价核对日期回退");
  const rounds = requiredAfter(data, anchor.publishedDate, today);
  const decision = data.nationalAdjustment.nextAdjustment?.notice;
  const dates = rounds.length ? rounds : [anchor.publishedDate];
  assert.ok(!decision || decision.kind !== "adjusted" || decision.date >= today || dates.at(-1) >= decision.date,
    "缺少本轮调价日期");
  const client = reader(hl ? ["www.hlj.gov.cn", "drc.hlj.gov.cn"] : ["fgw.ln.gov.cn"]);
  const issues = await (hl ? heilongjiangPrices : liaoningPrices)(client, dates, today);
  verifyOverlap(anchor, issues[0]);
  const record = { unit: "元/吨", checkedAt: today,
    notices: [...(old?.notices || []).filter(item => item.publishedDate < dates[0]), ...issues] };
  if (hl) {
    record.periods = old?.periods;
    await convertBoth(data, initial, record, client, today);
  }
  data.officialTonnes ||= {};
  data.officialTonnes[province] = record;
  if (today > data.checkedAt) data.checkedAt = today;
  validateTonnes(data);
  return issues.at(-1);
}

// The provincial PDF can be published even when the operator is unavailable.
// Never derive an operator quote from the PDF, or promote it to a legal ceiling.
async function checkLiaoning(data, latest, today, readRetail) {
  const previous = data.retailReferences?.liaoning;
  try {
    const reference = parseSinopec(await readRetail(), data, today, previous);
    const retailReferences = { ...data.retailReferences, liaoning: reference };
    validateRetail({ ...data, retailReferences });
    data.retailReferences = retailReferences;
    return { id: "liaoning", ok: true, automatic: true, transport: "GitHub", needsReview: false,
      latest, retail: { sourceUrl, ...reference.periods.at(-1) } };
  } catch (error) {
    if (previous) previous.suspended = true;
    const failure = failureResult("liaoning", error);
    failure.failure.url = sourceUrl;
    return { ...failure, latest, tonnesVerified: true };
  }
}

async function updateNortheast(result, initial, { today = chinaDate(), reader = publishingReader,
  readRetail = readSinopec, retailTransport = "GitHub" } = {}) {
  for (const [province, ids] of [["heilongjiang", zones], ["liaoning", ["liaoning"]]]) {
    const monitors = result.monitors.filter(item => ids.includes(item.id));
    let reports;
    try {
      const next = structuredClone(result.data);
      const latest = await collect(next, initial, province, today, reader);
      for (const { latest: fc } of monitors) {
        if (!fc || fc.effectiveDate > today) continue;
        assert.ok(fc.publishedDate < latest.publishedDate ||
          (fc.publishedDate === latest.publishedDate && fc.url === latest.url &&
            (!fc.imageUrl || fc.imageUrl === latest.imageUrl)), "FC 与发布端的生效公告冲突");
      }
      result.data = next;
      reports = province === "liaoning" ? [await checkLiaoning(next, latest, today, readRetail)] :
        ids.map(id => ({ id, ok: true, latest, automatic: true, transport: "GitHub", needsReview: false }));
    } catch (error) {
      if (province === "liaoning" && result.data.retailReferences?.liaoning) {
        result.data.retailReferences.liaoning.suspended = true;
      }
      reports = ids.map(id => failureResult(id, error));
      for (const id of ids) {
        if (initial.regions[id]) result.data.regions[id] = structuredClone(initial.regions[id]);
      }
    }
    for (const report of reports) {
      if (report.retail) report.retailTransport = retailTransport;
      const index = result.monitors.findIndex(item => item.id === report.id);
      if (index < 0) result.monitors.push(report);
      else result.monitors[index] = { ...report, fc: result.monitors[index] };
    }
  }
}

if (require.main === module) {
  const initial = require("../data/prices.json");
  const result = { data: structuredClone(initial), monitors: [] };
  updateNortheast(result, initial).then(() => {
    for (const item of result.monitors) console.log(item.id, item.ok ? item.latest.retailPerTonne : item.error);
    const retail = result.monitors.find(item => item.id === "liaoning")?.retail;
    if (retail) console.log("辽宁中石化参考价（元/升）", retail.prices, retail.effectiveDate);
    validateRetail(result.data);
    if (process.argv.includes("--write")) writeSnapshot(result.data);
    if (result.monitors.some(item => !item.ok)) process.exitCode = 1;
  }).catch(error => { console.error(error.message); process.exitCode = 1; });
}

module.exports = { perLitre, validateTonnes, updateNortheast };
