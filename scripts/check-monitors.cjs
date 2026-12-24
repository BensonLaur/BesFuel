const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { chinaDate, makeReaderFactory, officialUrl, writeSnapshot } = require("./update-regions.cjs");
const { failureResult } = require("./source-errors.cjs");
const { reportHealth } = require("./source-health.cjs");

const root = path.resolve(__dirname, "..");
const monitorDirectory = path.join(__dirname, "monitors");

// A government site may replace an image without changing the announcement
// URL. Compare the original bytes, including the independent diesel table,
// before extending the verification date of a previously reviewed bulletin.
async function verifyReviewedImages(monitor, latest, reader) {
  if (!/^[a-z][a-z0-9-]*$/.test(monitor.id) || !/^\d{4}-\d\d-\d\d$/.test(latest.publishedDate)) return;
  const filename = monitor.id + "-" + latest.publishedDate.replaceAll("-", "") + ".json";
  const file = path.join(root, "data", "verified", filename);
  if (!fs.existsSync(file)) return;
  const record = JSON.parse(fs.readFileSync(file, "utf8"));
  const entry = record.notices.find(row => row.url === latest.url && row.publishedDate === latest.publishedDate);
  if (!entry?.imageSha256) return;
  const urls = latest.imageUrls || [latest.imageUrl || latest.gasolineImageUrl, latest.dieselImageUrl].filter(Boolean);
  const images = [[entry.imageUrl, entry.imageSha256]];
  if (entry.dieselImageUrl) images.push([entry.dieselImageUrl, entry.dieselImageSha256]);
  if (urls.length !== images.length) throw new Error("已核价公告的附图数量变化");
  for (const [index, [url, digest]] of images.entries()) {
    if (url !== urls[index] || !officialUrl(url, monitor.allowedHostnames)) {
      throw new Error("已核价公告的附图来源或顺序变化");
    }
    const { buffer } = await reader.getBuffer(url);
    if (crypto.createHash("sha256").update(buffer).digest("hex") !== digest) {
      throw new Error("同一公告的官方价表图片已替换，需重新核价：" + url);
    }
  }
}

function classifyMonitor(monitor, latest, snapshot) {
  if (!officialUrl(latest?.url, monitor.allowedHostnames)) {
    throw new Error("监测器返回了非官方公告地址");
  }
  const stored = snapshot.regions[monitor.id];
  // Recompute against the publishing checkout: manual reviews can change after collection.
  const priceChanged = Boolean(stored && latest.prices &&
    ["92", "95", "diesel"].some(grade => latest.prices[grade] !== stored.grades?.[grade]?.price));
  const needsReview = !stored || stored.source.url !== latest.url ||
    latest.requiresManualCoefficientReview === true || priceChanged;
  return { id: monitor.id, ok: true, latest, stored: Boolean(stored), needsReview };
}

async function checkMonitors({ modules, data, reader = makeReaderFactory(), today = chinaDate() } = {}) {
  const monitors = modules || (fs.existsSync(monitorDirectory) ?
    fs.readdirSync(monitorDirectory).filter(name => name.endsWith(".cjs")).sort()
      .map(name => require(path.join(monitorDirectory, name))) : []);
  const snapshot = data || JSON.parse(fs.readFileSync(path.join(root, "data", "prices.json"), "utf8"));
  const results = [];
  for (const monitor of monitors) {
    try {
      const source = reader(monitor.allowedHostnames);
      const latest = await monitor.collect({ ...source, today });
      await verifyReviewedImages(monitor, latest, source);
      results.push(classifyMonitor(monitor, latest, snapshot));
    } catch (error) {
      results.push(failureResult(monitor.id, error));
    }
  }
  return results;
}

function refreshMonitorDates(data, results, today) {
  const updated = structuredClone(data);
  let count = 0;
  for (const result of results) {
    const region = updated.regions[result.id];
    if (!result.ok || result.needsReview || !region || region.checkedAt >= today) continue;
    // Same official notice plus a valid conversion season is enough to recheck the current snapshot.
    region.checkedAt = today;
    count += 1;
  }
  if (count && updated.checkedAt < today) updated.checkedAt = today;
  return { data: updated, count };
}

if (require.main === module) {
  const data = JSON.parse(fs.readFileSync(path.join(root, "data", "prices.json"), "utf8"));
  checkMonitors({ data }).then(results => {
    const refreshed = refreshMonitorDates(data, results, chinaDate());
    if (refreshed.count) writeSnapshot(refreshed.data);
    for (const result of results) {
      if (!result.ok) console.warn(`${result.id}: 公告监测失败；${result.error}`);
      else if (result.needsReview) console.warn(result.latest.requiresManualCoefficientReview ?
        `${result.id}: 折算系数适用期已结束，需人工复核：${result.latest.coefficientNoticeUrl}` :
        result.latest.requiresManualLiterReview && !result.stored ?
          `${result.id}: 官方每升价仍待人工核实：${result.latest.url}` :
          `${result.id}: 新公告需人工核价：${result.latest.url}`);
      else console.log(`${result.id}: 最新公告与人工核价快照一致`);
    }
    reportHealth("人工核价地区公告监测", results);
  }).catch(error => { console.error(error); process.exitCode = 1; });
}

module.exports = { verifyReviewedImages, checkMonitors, refreshMonitorDates, classifyMonitor };
