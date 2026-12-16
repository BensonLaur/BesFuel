const { isValidDate } = require("./date-utils.cjs");

// Inclusive ranges within a month. Never assume that an unlisted year has ordinary weekends.
const calendars = {
  2026: { // 国办发明电〔2025〕7号
    url: "https://www.gov.cn/zhengce/zhengceku/202511/content_7047091.htm",
    holidays: [[1, 1, 3], [2, 15, 23], [4, 4, 6], [5, 1, 5], [6, 19, 21], [9, 25, 27], [10, 1, 7]],
    makeup: ["01-04", "02-14", "02-28", "05-09", "09-20", "10-10"]
  },
  2027: { // 国办发明电〔2026〕10号
    url: "https://www.gov.cn/zhengce/zhengceku/202611/content_7085102.htm",
    holidays: [[1, 1, 3], [2, 5, 13], [4, 3, 5], [5, 1, 5], [6, 9, 9], [9, 15, 15], [10, 1, 7]],
    makeup: ["01-31", "02-14", "05-08", "09-26", "10-09"]
  }
};

function holidaySource(date) {
  return isValidDate(date) ? calendars[date.slice(0, 4)]?.url : undefined;
}

function nextDate(date) {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + 1);
  return value.toISOString().slice(0, 10);
}

function isWorkday(date) {
  if (!holidaySource(date)) return false;
  const [year, month, day] = date.split("-").map(Number);
  const calendar = calendars[year];
  if (calendar.makeup.includes(date.slice(5))) return true;
  if (calendar.holidays.some(([m, first, last]) => m === month && day >= first && day <= last)) return false;
  const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
  return weekday !== 0 && weekday !== 6;
}

function nextWindowAfter(publishedDate, today) {
  if (!holidaySource(publishedDate) || !holidaySource(today) || publishedDate > today) return null;
  let date = publishedDate;
  let workdays = 0;
  while (true) {
    date = nextDate(date);
    if (!holidaySource(date)) return null;
    if (!isWorkday(date)) continue;
    workdays += 1;
    if (workdays === 10) {
      if (date >= today) return date;
      workdays = 0;
    }
  }
}

if (require.main === module) {
  const date = nextWindowAfter(process.argv[2], process.argv[3]);
  process.stdout.write(date || "");
}

module.exports = { isWorkday, nextWindowAfter, holidaySource };
