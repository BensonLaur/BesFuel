"use strict";

// All of these adapters check the retail/litre column and three independent
// fuel grades. Sharing this list keeps replay and rediscovery in lockstep.
const AUTOMATIC_MONITORS = Object.freeze(["anhui", "chongqing", "henan", "ningxia",
  "shandong", "xinjiang-dushanzi", "xinjiang-karamay-main"]);

// Approval to check an archived image is never approval to write new prices.
const IMAGE_MONITORS = Object.freeze(["hebei", "guizhou-zone1", "guizhou-zone2", "guizhou-zone3",
  "qinghai-zone1", "qinghai-zone2", "qinghai-zone3", "shaanxi-xian", "shaanxi-midnorth", "shaanxi-south"]);

function recoverableRelayFailure(result) {
  if (result?.ok !== false) return false;
  const failure = result.failure;
  if (!failure || (failure.causes && !Array.isArray(failure.causes))) return false;
  if (failure.causes?.some(cause =>
    /CERT|TLS|SSL|schannel/i.test(cause?.code + " " + cause?.message))) return false;
  if (failure.category === "http") {
    return Number.isInteger(failure.status) && failure.status >= 500 && failure.status < 600;
  }
  return !failure.status && ["network", "timeout", "dns"].includes(failure.category);
}

// Reuse a request only within an identical hostname grant, including its
// failures. A broken shared listing must not generate five serial timeouts.
function sharedReader(reader) {
  const readers = new Map();
  return hosts => {
    const key = JSON.stringify([...new Set(hosts)].sort());
    if (!readers.has(key)) {
      const source = reader(hosts);
      const requests = new Map();
      const cached = method => url => {
        const identity = method + ":" + url;
        if (!requests.has(identity)) requests.set(identity, Promise.resolve().then(() => source[method](url)));
        return requests.get(identity);
      };
      readers.set(key, { getText: cached("getText"), getBuffer: cached("getBuffer") });
    }
    return readers.get(key);
  };
}

module.exports = { AUTOMATIC_MONITORS, IMAGE_MONITORS, recoverableRelayFailure, sharedReader };
