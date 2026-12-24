"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
async function readHunan(latest, reader, execute = promisify(execFile)) {
  const article = new URL(latest.url), attachment = new URL(latest.attachmentUrl);
  const match = article.pathname.match(/^(\/fgw\/(?:jggb11|xxgk_70899\/(?:gzdtf\/gzdt|tzgg))\/\d{6}\/)(?:t\d{8})_(\d+)\.html$/);
  assert.ok(match && article.protocol === "https:" && article.hostname === "fgw.hunan.gov.cn" &&
    attachment.origin === article.origin && !article.username && !article.password && !article.search && !article.hash && !attachment.username && !attachment.password && !attachment.search && !attachment.hash &&
    attachment.pathname.startsWith(`${match[1]}${match[2]}/files/`) &&
    /^[a-f0-9]{32}\.xlsx?$/.test(attachment.pathname.slice(`${match[1]}${match[2]}/files/`.length)), "湖南 XLS 附件与公告不匹配");
  const { buffer } = await reader.getBuffer(attachment.href);
  const extension = attachment.pathname.endsWith(".xlsx") ? "xlsx" : "xls";
  const signature = Buffer.from(extension === "xlsx" ? "504b0304" : "d0cf11e0a1b11ae1", "hex");
  assert.ok(buffer.length <= 1_000_000 && buffer.subarray(0, signature.length).equals(signature), "湖南附件不是 XLS 工作簿或扩展名不符");
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "besfuel-xls-")), file = path.join(directory, `prices.${extension}`);
  try {
    fs.writeFileSync(file, buffer);
    let result;
    try {
      result = await execute(process.env.BESFUEL_PYTHON || "python", [path.join(__dirname, "read-hunan-xls.py"), file, latest.publishedDate],
        { windowsHide: true, timeout: 20000, maxBuffer: 10000, encoding: "utf8", env: { ...process.env, PYTHONIOENCODING: "utf-8" } });
    } catch (error) {
      // Random temp paths must not turn one unresolved XLS error into new alerts.
      throw new Error(`湖南 XLS 解析未通过：${String(error.stderr || error.code || error.name).replaceAll(directory, "<temp>").trim()}`);
    }
    return { ...latest, prices: JSON.parse(result.stdout), requiresManualLiterReview: false,
      attachmentSha256: crypto.createHash("sha256").update(buffer).digest("hex") };
  } finally {
    if (fs.existsSync(file)) fs.unlinkSync(file);
    fs.rmdirSync(directory);
  }
}
module.exports = { readHunan };
