'use strict';

const HOST = 'fzggw.jiangsu.gov.cn';
const { heading } = require('../notice-format.cjs');
const LIST_URL = `https://${HOST}/col/col91435/index.html`;
const TITLE = /^江苏省成品油价格调整公告（(\d{4})年第(\d+)号）$/;
const TABLE_TITLE = '江苏省汽、柴油最高零售批发价格表';
const LOOKBACK_DAYS = 365;

function compact(html) {
  return html.replace(/<[^>]*>/g, '')
    .replace(/&(?:nbsp|ensp|emsp|#160|#x[aA]0);/gi, ' ')
    .replace(/&#(\d+);/g, (_, value) => String.fromCodePoint(Number(value)))
    .replace(/&#x([\da-f]+);/gi, (_, value) => String.fromCodePoint(parseInt(value, 16)))
    .replace(/[\s\u00a0\u2000-\u200b\u3000]/g, '');
}

function validDate(value, label) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
      Number.isNaN(Date.parse(`${value}T00:00:00Z`)) ||
      new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) !== value) {
    throw new Error(`江苏油价：${label}无效：${value}`);
  }
  return value;
}

function nextDay(value) {
  const result = new Date(`${value}T00:00:00Z`);
  result.setUTCDate(result.getUTCDate() + 1);
  return result.toISOString().slice(0, 10);
}

function officialUrl(reference, publishedDate) {
  const url = new URL(reference, LIST_URL);
  const match = url.pathname.match(/^\/art\/(\d{4})\/(\d{1,2})\/(\d{1,2})\/art_(?:91435|284)_\d+\.html$/);
  if (url.protocol !== 'https:' || url.hostname !== HOST || url.username || url.password || url.port ||
      url.search || url.hash || !match ||
      `${match[1]}-${match[2].padStart(2, '0')}-${match[3].padStart(2, '0')}` !== publishedDate) {
    throw new Error(`江苏油价：公告不是预期的官网日期地址：${url.href}`);
  }
  return url.href;
}

function listEntries(html) {
  const records = [...html.matchAll(/<record><!\[CDATA\[([\s\S]*?)\]\]><\/record>/g)];
  if (!records.length) throw new Error('江苏油价：官网公告列表为空');
  const byUrl = new Map();
  for (const record of records) {
    const link = record[1].match(/<a\b[^>]*title='([^']+)'[^>]*href="([^"]+)"[^>]*>/i);
    const listedDate = record[1].match(/<span\s+class="bt-list-time">(\d{4}-\d{2}-\d{2})<\/span>/i);
    if (!link || !listedDate) throw new Error('江苏油价：官网列表条目结构异常');
    const title = compact(link[1]);
    const publishedDate = validDate(listedDate[1], '列表发布日期');
    const serial = title.match(TITLE);
    if (!serial || Number(serial[1]) !== Number(publishedDate.slice(0, 4)) ||
        Number(serial[2]) < 1 || Number(serial[2]) > 50) {
      throw new Error(`江苏油价：公告标题或期号异常：${title}`);
    }
    const url = officialUrl(link[2], publishedDate);
    const entry = { title, publishedDate, serial: Number(serial[2]), url };
    const old = byUrl.get(url);
    if (old && (old.title !== title || old.publishedDate !== publishedDate)) {
      throw new Error(`江苏油价：同一公告在列表中冲突：${url}`);
    }
    byUrl.set(url, entry);
  }
  const entries = [...byUrl.values()];
  for (let i = 1; i < entries.length; i += 1) {
    if (entries[i].publishedDate >= entries[i - 1].publishedDate) {
      throw new Error('江苏油价：官网公告日期顺序或同日记录异常');
    }
    if (entries[i].publishedDate.slice(0, 4) === entries[i - 1].publishedDate.slice(0, 4) &&
        entries[i - 1].serial !== entries[i].serial + 1) {
      throw new Error('江苏油价：官网公告期号不连续');
    }
  }
  return entries;
}

// The archive can lag the commission's homepage. Use only a continuous
// sequence of numbered official announcements and verify the overlapping
// price table before extending it. Never replace an existing day's prices.
function homepageEntries(html) {
  const entries = new Map();
  for (const [, row] of html.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi)) {
    const link = row.match(/<a\b([^>]*)>([^<]+)<\/a>\s*<span>(\d{4}-\d\d-\d\d)<\/span>/i);
    if (!link || !link[2].includes('江苏省成品油价格调整公告')) continue;
    const title = compact(link[2]);
    const serial = title.match(TITLE);
    const publishedDate = validDate(link[3], '主页日期');
    const label = link[1].match(/\btitle="([^"]+)"/)?.[1];
    if (!serial || serial[1] !== publishedDate.slice(0, 4) || !label || compact(label) !== title) {
      throw new Error('江苏油价：主页公告标题或年份冲突');
    }
    const url = officialUrl(link[1].match(/\bhref="([^"]+)"/)?.[1], publishedDate);
    if (entries.has(publishedDate) && entries.get(publishedDate).url !== url) {
      throw new Error('江苏油价：主页同日公告不唯一');
    }
    entries.set(publishedDate, { title, publishedDate, serial: Number(serial[2]), url });
  }
  return [...entries.values()].sort((a, b) => a.publishedDate.localeCompare(b.publishedDate));
}

async function extendFromHomepage(notices, entries, getText, today) {
  const last = notices.at(-1);
  const recent = homepageEntries(await getText('https://' + HOST + '/'));
  const pending = recent.filter(row => row.publishedDate > last.publishedDate && nextDay(row.publishedDate) <= today);
  if (!pending.length) return;
  const anchor = recent.find(row => row.publishedDate === last.publishedDate);
  if (!anchor || anchor.title !== entries.find(row => row.publishedDate === last.publishedDate)?.title) {
    throw new Error('江苏油价：主页公告与价格专栏没有共同期次');
  }
  const overlap = parseArticle(await getText(anchor.url), anchor);
  if (Object.keys(last.prices).some(grade => last.prices[grade] !== overlap.prices[grade])) {
    throw new Error('江苏油价：主页与专栏价格冲突');
  }
  let prior = anchor;
  for (const entry of pending) {
    const sameYear = entry.publishedDate.slice(0, 4) === prior.publishedDate.slice(0, 4);
    if (entry.serial !== (sameYear ? prior.serial + 1 : 1)) throw new Error('江苏油价：主页公告期号不连续');
    notices.push(parseArticle(await getText(entry.url), entry));
    prior = entry;
  }
}

function priceTable(html, url) {
  const tables = [...html.matchAll(/<table\b[^>]*>[\s\S]*?<\/table>/gi)];
  if (tables.length !== 1 || !compact(html.slice(0, tables[0].index)).includes(TABLE_TITLE) ||
      !compact(html.slice(0, tables[0].index)).includes('单位：元/吨，元/升')) {
    throw new Error(`江苏油价：省级元/升价格表缺失或重复：${url}`);
  }
  const rows = [...tables[0][0].matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)]
    .map((row) => [...row[1].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)]
      .map((cell) => compact(cell[1])));
  if (rows.length < 2 || rows[0].join('|') !== '项目|最高零售价格|最高批发价格' ||
      rows[1].join('|') !== '吨价|升价|吨价') {
    throw new Error(`江苏油价：表头不能证明升价列：${url}`);
  }
  const prices = {};
  for (const [grade, name] of [
    ['92', /^92#国(?:VI|Ⅵ)B汽油$/],
    ['95', /^95#国(?:VI|Ⅵ)B汽油$/],
    ['diesel', /^0#国(?:VI|Ⅵ)柴油$/],
  ]) {
    const matches = rows.filter((row) => name.test(row[0]));
    if (matches.length !== 1 || matches[0].length !== 4) {
      throw new Error(`江苏油价：${grade}价格行缺失或重复：${url}`);
    }
    const [, ton, litre, wholesale] = matches[0];
    if (!/^\d+$/.test(ton) || !/^\d+\.\d{1,2}$/.test(litre) ||
        !/^\d+$/.test(wholesale) || Number(ton) < 1000 || Number(ton) > 30000 ||
        Number(litre) < 1 || Number(litre) > 30 || Number(wholesale) > Number(ton)) {
      throw new Error(`江苏油价：${grade}升价格式或范围异常：${url}`);
    }
    prices[grade] = Number(litre);
  }
  return prices;
}

function parseArticle(html, entry) {
  const title = html.match(/<meta\s+name="ArticleTitle"\s+content="([^"]+)"/i);
  const published = html.match(/<meta\s+name="PubDate"\s+content="(\d{4}-\d{2}-\d{2})\s+\d{2}:\d{2}"/i);
  const source = html.match(/<meta\s+name="ContentSource"\s+content="([^"]+)"/i);
  if (!title || heading(compact(title[1])) !== heading(entry.title) || !source ||
      !['价格管理和成本监审处', '价格处'].includes(compact(source[1]))) {
    throw new Error(`江苏油价：公告标题或发布单位与列表不符：${entry.url}`);
  }
  if (!published || validDate(published[1], '正文发布日期') !== entry.publishedDate) {
    throw new Error(`江苏油价：正文发布日期与列表不符：${entry.url}`);
  }
  const start = html.indexOf('<!--ZJEG_RSS.content.begin-->');
  const end = html.indexOf('<!--ZJEG_RSS.content.end-->', start);
  if (start < 0 || end < 0) throw new Error(`江苏油价：公告正文缺失：${entry.url}`);
  const body = html.slice(start, end);
  const executionDays = [...compact(body).matchAll(/(\d{4})年(\d{1,2})月(\d{1,2})日24时起执行/g)]
    .map((match) => validDate(`${match[1]}-${match[2].padStart(2, '0')}-${match[3].padStart(2, '0')}`, '执行日期'));
  if (executionDays.length < 2 || executionDays.some((day) => day !== entry.publishedDate)) {
    throw new Error(`江苏油价：公告正文与表格的24时执行日期不一致：${entry.url}`);
  }
  return {
    effectiveDate: nextDay(entry.publishedDate),
    publishedDate: entry.publishedDate,
    url: entry.url,
    prices: priceTable(body, entry.url),
  };
}

module.exports = {
  id: 'jiangsu',
  name: '江苏',
  sourceName: '江苏省发展和改革委员会',
  priceScope: '江苏省汽、柴油最高零售价格（元/升）',
  allowedHostnames: [HOST],
  async collect({ getText, today }) {
    if (typeof getText !== 'function') throw new TypeError('江苏油价：getText 必须为函数');
    const todayDate = validDate(today instanceof Date ? today.toISOString().slice(0, 10) : today, '今天');
    const cutoffDate = new Date(`${todayDate}T00:00:00Z`);
    cutoffDate.setUTCDate(cutoffDate.getUTCDate() - LOOKBACK_DAYS);
    const cutoff = cutoffDate.toISOString().slice(0, 10);
    const entries = listEntries(await getText(LIST_URL));
    if (entries.at(-1).publishedDate > cutoff) {
      throw new Error('江苏油价：官网列表未覆盖近一年，不能确认历史完整');
    }
    const notices = [];
    for (const entry of entries.filter((item) => item.publishedDate >= cutoff &&
      item.publishedDate <= todayDate).reverse()) {
      const notice = parseArticle(await getText(entry.url), entry);
      if (notice.effectiveDate <= todayDate) notices.push(notice);
    }
    if (!notices.length) throw new Error('江苏油价：近一年未找到已生效的官方公告');
    if (Date.parse(todayDate) - Date.parse(entries[0].publishedDate) > 10 * 86400000) {
      await extendFromHomepage(notices, entries, getText, todayDate);
    }
    return notices;
  },
};
