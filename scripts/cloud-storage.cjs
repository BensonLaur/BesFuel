"use strict";
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { MAX_BYTES } = require("./cloud-bundle.cjs");
const { setTimeout: sleep } = require("node:timers/promises");

const REQUEST_MS = 30000;
const READ_BUDGET_MS = 180000; // Leave time for setup and artifact upload in the five-minute job.
const ATTEMPTS = 3;
const transientCodes = new Set([
  "ResponseTimeoutError", "ConnectionTimeoutError", "RequestTimeout", "TimeoutError",
  "SocketTimeoutError", "ETIMEDOUT", "ESOCKETTIMEDOUT", "ECONNRESET", "ECONNREFUSED",
  "EPIPE", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "ERR_STREAM_PREMATURE_CLOSE",
  "SlowDown", "ServiceUnavailable", "InternalError"
]);
const transientStatuses = new Set([408, 429, 500, 502, 503, 504]);

// ali-oss can report ResponseTimeoutError with no HTTP status. Its built-in
// retry only handles status -1/-2 and cannot retry a partially consumed body.
function readFailure(error) {
  const status = Number(error.status || error.statusCode);
  const code = [error.code, error.name].find(value => transientCodes.has(value)) || error.code || error.name;
  const retryable = status > 0 ? transientStatuses.has(status) :
    transientCodes.has(code) || status === -2;
  // Never print exception messages, signed URLs, response bodies or request headers.
  const label = /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(code) ? code : "UnknownError";
  return { retryable, detail: label + ", " + (status > 0 ? status : "network") };
}

async function retryRead(stage, operation, { deadline, now, wait, warn }) {
  for (let attempt = 1; ; attempt++) {
    const remaining = deadline - now();
    if (remaining <= 0) throw new Error("OSS 读取超出总时限（" + stage + "）");
    try {
      return await operation(Math.min(REQUEST_MS, remaining));
    } catch (error) {
      if (error.code === "ERR_ASSERTION") throw error;
      const { retryable, detail } = readFailure(error);
      const message = "OSS 读取失败（" + stage + "，第 " + attempt + " 次，" + detail + "）";
      if (!retryable || attempt >= ATTEMPTS) throw new Error(message);
      const delay = 1000 * 2 ** (attempt - 1) + crypto.randomInt(1000);
      if (now() + delay >= deadline) throw new Error(message + "，剩余时间不足");
      warn(message + "，" + delay + "ms 后重试");
      await wait(delay);
    }
  }
}

async function readObject(client, object, timeout, budget) {
  const { stream, res } = await client.getStream(object.name, { timeout });
  const remaining = Math.max(1, Math.min(REQUEST_MS, budget.deadline - budget.now()));
  const timer = setTimeout(() => stream.destroy(Object.assign(new Error("OSS 内容读取超时"),
    { code: "ETIMEDOUT" })), remaining);
  try {
    const length = res?.headers?.["content-length"];
    const expected = length == null ? object.size : Number(length);
    if (expected != null) {
      assert.ok(Number.isSafeInteger(expected) && expected > 0 && expected <= MAX_BYTES, "OSS 快照长度异常或超出大小上限");
      if (object.size != null) assert.equal(expected, object.size, "OSS 快照长度与清单冲突");
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of stream) {
      size += chunk.length;
      assert.ok(size <= MAX_BYTES, "OSS 快照超出大小上限");
      chunks.push(chunk);
    }
    if (expected != null && size < expected) {
      throw Object.assign(new Error("OSS 快照未读完"), { code: "ERR_STREAM_PREMATURE_CLOSE" });
    }
    if (expected != null) assert.equal(size, expected, "OSS 快照长度与响应冲突");
    return Buffer.concat(chunks);
  } finally {
    clearTimeout(timer);
    stream.destroy();
  }
}

function storageConfig(env = process.env) {
  const bucket = env.BESFUEL_OSS_BUCKET, region = env.BESFUEL_OSS_REGION || "cn-hangzhou";
  const prefix = env.BESFUEL_OSS_PREFIX || "regions/";
  assert.ok(typeof bucket === "string" && /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket), "请配置 BESFUEL_OSS_BUCKET");
  assert.match(region, /^cn-[a-z]+(?:-[a-z]+)?$/, "OSS 地域无效");
  assert.match(prefix, /^[a-z0-9_-]+\/$/, "OSS 对象前缀无效");
  return { bucket, region, prefix };
}
function createStore({ credentials, internal = false, env = process.env, client,
  wait = sleep, now = Date.now, warn = console.warn } = {}) {
  const config = storageConfig(env);
  if (!client) {
    const values = credentials || { accessKeyId: env.ALIBABA_CLOUD_ACCESS_KEY_ID,
      accessKeySecret: env.ALIBABA_CLOUD_ACCESS_KEY_SECRET, securityToken: env.ALIBABA_CLOUD_SECURITY_TOKEN };
    assert.ok(values?.accessKeyId && values.accessKeySecret && values.securityToken, "缺少临时 OSS 凭证，请检查 FC 角色或 GitHub OIDC");
    const OSS = require("ali-oss");
    client = new OSS({ region: `oss-${config.region}`, bucket: config.bucket, internal, secure: true,
      authorizationV4: true, accessKeyId: values.accessKeyId, accessKeySecret: values.accessKeySecret,
      // The public reader owns its retry budget. Keep FC's internal writer unchanged.
      stsToken: values.securityToken, timeout: REQUEST_MS, retryMax: internal ? 1 : 0 });
  }
  async function read() {
    const budget = { deadline: now() + READ_BUDGET_MS, now, wait, warn };
    const listing = await retryRead("列出快照", timeout =>
      client.listV2({ prefix: config.prefix, "max-keys": 1000 }, { timeout }), budget);
    assert.ok(!listing.isTruncated, "OSS 快照超过 1000 份，请检查 7 天生命周期规则");
    const objects = (listing.objects || []).filter(({ name }) => name.startsWith(config.prefix) &&
      /^\d{8}T\d{9}Z-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/.test(name.slice(config.prefix.length)));
    const latest = objects.sort((a, b) => a.name.localeCompare(b.name)).at(-1);
    if (!latest) return null;
    if (latest.size != null) {
      assert.ok(Number.isSafeInteger(latest.size) && latest.size > 0 && latest.size <= MAX_BYTES,
        "OSS 清单中的快照长度异常或超出大小上限");
    }
    // Pin the immutable key across attempts. A retry discards all prior bytes
    // and never substitutes an earlier snapshot or repeats a write.
    const body = await retryRead("下载快照", timeout => readObject(client, latest, timeout, budget), budget);
    return { body, key: latest.name };
  }
  async function publish(bundle) {
    const body = Buffer.from(JSON.stringify(bundle));
    assert.ok(body.length <= MAX_BYTES, "FC 快照超出大小上限");
    assert.ok(typeof bundle.startedAt === "string" && Number.isFinite(Date.parse(bundle.startedAt)), "FC 快照时间无效");
    const key = config.prefix + bundle.startedAt.replace(/[-:.]/g, "") + "-" + crypto.randomUUID() + ".json";
    // OSS PutObject does not support If-Match. Immutable timestamped objects
    // avoid an older invocation overwriting a newer result; readers sort by start time.
    const headers = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store",
      "x-oss-forbid-overwrite": "true" };
    try { await client.put(key, body, { headers }); }
    catch (error) { throw new Error(`OSS 写入失败 (${error.code || error.name}, ${error.status || "network"})`); }
    return { written: true, key, bytes: body.length };
  }
  return { read, publish, config };
}
module.exports = { storageConfig, createStore };
