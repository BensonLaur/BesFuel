"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const { Readable } = require("node:stream");
const { createStore } = require("../scripts/cloud-storage.cjs");
const { MAX_BYTES } = require("../scripts/cloud-bundle.cjs");

const env = { BESFUEL_OSS_BUCKET: "besfuel-test" };
const key = "regions/20261226T014500000Z-12345678-1234-1234-1234-123456789abc.json";
const body = Buffer.from('{"snapshot":"最新"}');
const listing = { objects: [
  { name: key, size: body.length },
  { name: key.replace("20261226", "20261225"), size: body.length }
] };
const failure = fields => Object.assign(new Error("private signed URL"), fields);
const response = () => ({ stream: Readable.from([body]), res: { headers: { "content-length": String(body.length) } } });

function setup(client, now = Date.now) {
  const delays = [], warnings = [];
  const store = createStore({ env, client, now, wait: async ms => delays.push(ms), warn: line => warnings.push(line) });
  return { store, delays, warnings };
}

test("OSS retries the actual status-less SDK timeout, then independently retries the same object", async () => {
  let lists = 0, downloads = 0;
  const { store, delays, warnings } = setup({
    async listV2(query, options) {
      assert.equal(query.prefix, "regions/");
      assert.equal(options.timeout, 30000);
      if (++lists === 1) throw failure({ name: "ResponseTimeoutError" });
      if (lists === 2) throw failure({ status: 503 });
      return listing;
    },
    async getStream(name, options) {
      assert.equal(name, key);
      assert.equal(options.timeout, 30000);
      if (++downloads === 1) throw failure({ status: 429 });
      if (downloads === 2) throw failure({ code: "ECONNRESET", status: -1 });
      return response();
    }
  });
  assert.deepEqual(await store.read(), { key, body });
  assert.equal(lists, 3);
  assert.equal(downloads, 3);
  assert.equal(delays.length, 4);
  assert.ok(delays.every((ms, i) => ms >= (i % 2 + 1) * 1000 && ms < (i % 2 + 2) * 1000));
  assert.match(warnings[0], /列出快照.*ResponseTimeoutError/);
  assert.match(warnings[2], /下载快照.*429/);
  assert.doesNotMatch(warnings.join(" "), /private signed URL/);
});

test("an interrupted stream and a silently truncated body are both discarded in full", async () => {
  const partial = Readable.from((async function* () {
    yield body.subarray(0, 4);
    throw failure({ code: "ECONNRESET" });
  })());
  const short = Readable.from([body.subarray(0, 3)]);
  const streams = [partial, short, response().stream];
  let count = 0;
  const { store, delays } = setup({
    async listV2() { return listing; },
    async getStream(name) {
      assert.equal(name, key);
      return { stream: streams[count++] };
    }
  });
  assert.deepEqual(await store.read(), { key, body });
  assert.equal(delays.length, 2);
  assert.ok(streams.every(stream => stream.destroyed));
});

test("a stalled response is destroyed on the remaining body deadline", async () => {
  const stream = new Readable({ read() {} });
  let clock = 0;
  const { store, delays } = setup({
    async listV2() { return listing; },
    async getStream() {
      clock += 179999;
      return { stream };
    }
  }, () => clock);
  await assert.rejects(store.read(), /ETIMEDOUT.*剩余时间不足/);
  assert.equal(stream.destroyed, true);
  assert.deepEqual(delays, []);
});

test("permanent HTTP, TLS, bad credentials and unexpected errors are not retried", async () => {
  for (const reason of [{ status: 401 }, { status: 403, code: "AccessDenied" }, { status: 404 },
    { status: 403, name: "TimeoutError" }, { code: "CERT_HAS_EXPIRED", status: -1 }, { name: "TypeError" }]) {
    let attempts = 0;
    const { store, delays } = setup({
      async listV2() { return listing; },
      async getStream(name) {
        attempts++;
        assert.equal(name, key);
        throw failure(reason);
      }
    });
    await assert.rejects(store.read(), error => /下载快照/.test(error.message) && !/private signed URL/.test(error.message));
    assert.equal(attempts, 1);
    assert.deepEqual(delays, []);
  }
});

test("invalid lengths, oversized objects and truncated listings do not start recovery", async () => {
  for (const invalid of [{ isTruncated: true }, { objects: [{ name: key, size: MAX_BYTES + 1 }] }]) {
    const { store, delays } = setup({ async listV2() { return invalid; } });
    await assert.rejects(store.read(), /生命周期|大小上限/);
    assert.deepEqual(delays, []);
  }
  const stream = response().stream;
  const { store, delays } = setup({
    async listV2() { return listing; },
    async getStream() { return { stream, res: { headers: { "content-length": "1" } } }; }
  });
  await assert.rejects(store.read(), /长度与清单冲突/);
  assert.equal(stream.destroyed, true);
  assert.deepEqual(delays, []);
});

test("retry exhaustion is bounded, redacts messages and never falls back to older data", async () => {
  const requests = [];
  const { store, delays } = setup({
    async listV2() { return listing; },
    async getStream(name) {
      requests.push(name);
      throw failure({ code: "ETIMEDOUT" });
    }
  });
  await assert.rejects(store.read(), error => /第 3 次.*ETIMEDOUT/.test(error.message) &&
    !error.message.includes("private signed URL"));
  assert.deepEqual(requests, [key, key, key]);
  assert.equal(delays.length, 2);
});

test("listing, download and retry sleep share a deadline and writes are never replayed", async () => {
  let clock = 0, puts = 0;
  const { store, delays } = setup({
    async listV2() { clock += 179500; return listing; },
    async getStream(name, options) {
      assert.equal(options.timeout, 500);
      throw failure({ name: "ConnectionTimeoutError" });
    },
    async put() {
      puts++;
      throw failure({ status: 503 });
    }
  }, () => clock);
  await assert.rejects(store.read(), /剩余时间不足/);
  await assert.rejects(store.publish({ startedAt: "2026-12-26T01:45:00.000Z" }), /写入失败/);
  assert.equal(puts, 1);
  assert.deepEqual(delays, []);
});
