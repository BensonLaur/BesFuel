"use strict";

// Run npm run render:brand after editing icon.svg. The site build uses the
// checked-in PNGs so it needs neither the rendering tools nor local fonts.
const fs = require("node:fs");
const path = require("node:path");
const { initWasm, Resvg } = require("@resvg/resvg-wasm");
const { renderSVG } = require("uqr");

const resources = path.resolve(__dirname, "../resources");
const homepage = "https://bensonlaur.github.io/BesFuel/";
const green = "#0d503d";

function svgImage(svg, x, y, size) {
  const data = Buffer.from(svg).toString("base64");
  return `<image x="${x}" y="${y}" width="${size}" height="${size}" xlink:href="data:image/svg+xml;base64,${data}"/>`;
}

function shareCard(icon) {
  // Preserve the original QR matrix, including its four-module white border.
  const qr = renderSVG(homepage, {
    ecc: "Q", minVersion: 4, maxVersion: 4, maskPattern: 5, boostEcc: false,
    border: 4, pixelSize: 10, blackColor: green
  });
  return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"
      width="1200" height="630" font-family="Microsoft YaHei" fill="#fff">
    <rect width="1200" height="630" fill="${green}"/>
    <circle cx="1080" cy="300" r="430" fill="#175f48"/>
    <circle cx="1080" cy="300" r="360" fill="#216d52"/>
    ${svgImage(icon, 68, 54, 82)}
    <text x="170" y="113" font-family="Segoe UI" font-size="54" letter-spacing="-1.5"><tspan fill="#ffb16a" font-weight="700">Bes</tspan><tspan font-weight="600">Fuel</tspan></text>
    <text x="382" y="110" font-size="37" fill="#bdebd7">/  Bes油价查询</text>
    <g font-size="94" font-weight="700">
      <text x="63" y="274">加油之前，</text>
      <text x="63" y="394" fill="#ffb16a">先看一眼。</text>
    </g>
    <text x="69" y="533" font-size="34">查当地油价　·　看下次调价预测</text>
    ${svgImage(qr, 733, 81, 410)}
    <text x="938" y="560" text-anchor="middle" font-size="30" font-weight="700">长按识别二维码</text>
  </svg>`;
}

async function main() {
  await initWasm(fs.readFileSync(require.resolve("@resvg/resvg-wasm/index_bg.wasm")));
  const icon = fs.readFileSync(path.join(resources, "icon.svg"));
  const fontDir = process.env.BESFUEL_FONT_DIR || path.join(process.env.WINDIR || "", "Fonts");
  const fontBuffers = ["msyh.ttc", "msyhbd.ttc", "segoeuib.ttf", "seguisb.ttf"]
    .map(name => fs.readFileSync(path.join(fontDir, name)));
  const touch = new Resvg(icon, { fitTo: { mode: "width", value: 180 } }).render();
  const share = new Resvg(shareCard(icon), { font: { fontBuffers } }).render();
  fs.writeFileSync(path.join(resources, "icon.png"), touch.asPng());
  fs.writeFileSync(path.join(resources, "share.png"), share.asPng());
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
