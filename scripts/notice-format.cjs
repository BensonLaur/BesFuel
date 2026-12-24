"use strict";

// Only normalize visible typography. Never run compatibility normalization on
// addresses or grade labels: ①, superscripts, minus signs and units matter.
function digits(value) {
  return value.replace(/[０-９]/g, character => String.fromCharCode(character.charCodeAt(0) - 0xfee0));
}

function heading(value) {
  return digits(value).replace(/[\s\u200b\u3000]|&(?:nbsp|ensp|emsp|#160);/gi, "")
    .replace(/（/g, "(").replace(/）/g, ")");
}

function sichuanTitle(title) {
  const normalized = heading(title);
  return normalized.match(/^(?:四川省发展和改革委员会)?关于(调整|降低|提高)成品油价格的通知\(川发改价格〔(\d{4})〕(\d+)号\)$/);
}

// Only collect announcements strictly after the last verified effective date.
// A single bad period aborts the entire candidate sequence before any merge.
async function readHistory(entries, getText, after, today, parse) {
  const seen = new Set();
  const notices = [];
  for (const entry of [...entries].reverse()) {
    const date = entry.publishedDate || entry.date;
    const effective = new Date(Date.parse(date) + 86400000).toISOString().slice(0, 10);
    if (effective <= after || effective > today) continue;
    if (seen.has(date) || seen.size >= 12) throw new Error('历史公告日期重复或超出回溯范围');
    seen.add(date);
    notices.push(parse(await getText(entry.url), entry));
  }
  return notices;
}

const qinghaiTitle = /^我省(?:按照价格形成机制)?(?:调整|上调|下调)省内成品油最高零售价格$/;

module.exports = { qinghaiTitle, digits, heading, sichuanTitle, readHistory };
