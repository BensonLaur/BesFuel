const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { initWasm, Resvg } = require("@resvg/resvg-wasm");
const { PNG } = require("pngjs");
const decodeQR = require("jsqr");
const { buildSite, validateSiteData } = require("../scripts/build-site.cjs");

test("Pages artifact contains local HTML resources and matching JSON/offline snapshots", t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "besfuel-site-test-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  buildSite(directory);
  const html = fs.readFileSync(path.join(directory, "index.html"), "utf8");
  for (const [, file] of html.matchAll(/(?:src|href)="([^"#:]+\.(?:js|css|png|svg))"/g)) {
    assert.ok(fs.existsSync(path.join(directory, file)), `packaged resource: ${file}`);
  }
  for (const file of [".nojekyll", "resources/support/wechat.png", "resources/support/alipay.png"]) {
    assert.ok(fs.existsSync(path.join(directory, file)));
  }
  assert.equal(fs.existsSync(path.join(directory, "scripts")), false);
  assert.equal(fs.existsSync(path.join(directory, ".git")), false);
  validateSiteData(directory);
  fs.writeFileSync(path.join(directory, "data/crude-prices.js"), "window.BESFUEL_CRUDE_DATA = {};\r\n");
  assert.throws(() => validateSiteData(directory), /不一致/);
});

test("Packaged brand assets include the SVG, touch icon and a scannable home page QR code", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "besfuel-brand-test-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  buildSite(directory);
  const read = file => fs.readFileSync(path.join(directory, file));
  const html = read("index.html").toString("utf8");
  const home = "https://bensonlaur.github.io/BesFuel/";
  assert.match(html, /rel="icon"[^>]*href="resources\/icon\.svg"/);
  assert.match(html, /rel="apple-touch-icon"[^>]*href="resources\/icon\.png"/);
  assert.match(html, /<a href="resources\/share\.png"/);
  assert.ok(html.includes(`property="og:image" content="${home}resources/share.png"`));
  await initWasm(fs.readFileSync(require.resolve("@resvg/resvg-wasm/index_bg.wasm")));
  const touch = new Resvg(read("resources/icon.svg"), { fitTo: { mode: "width", value: 180 } }).render();
  assert.equal(touch.height, 180);
  assert.ok(read("resources/icon.png").equals(touch.asPng()), "Regenerate the touch icon with npm run render:brand");
  const card = PNG.sync.read(read("resources/share.png"));
  assert.deepEqual([card.width, card.height], [1200, 630]);
  // Read the final composed PNG, independently of the encoder and its layout.
  const code = decodeQR(new Uint8ClampedArray(card.data), card.width, card.height);
  assert.equal(code?.data, home);
});
