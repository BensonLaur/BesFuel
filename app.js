(function () {
  "use strict";

  let data = window.BESFUEL_DATA;
  const calc = window.BesFuelCalc;
  const gradeNames = { "92": "92 号汽油", "95": "95 号汽油", "98": "98 号汽油", diesel: "0 号柴油" };
  const $ = id => document.getElementById(id);
  const ui = {
    region: $("region"), grade: $("grade"), regionLabel: $("region-label"), gradeLabel: $("grade-label"),
    price: $("current-price"), priceKind: $("price-kind"), priceDetail: $("price-detail"), effective: $("effective-time"),
    freshness: $("freshness"), source: $("price-source"), conversionSource: $("conversion-source"),
    sourceNote: $("source-note"), syncNote: $("sync-note"),
    latestNotice: $("latest-notice"), latestNoticeSource: $("latest-notice-source"),
    nextWindow: $("next-window"), windowDetail: $("window-detail"), windowNotice: $("window-notice-source"),
    windowRuleSource: $("window-rule-source"), windowHolidaySource: $("window-holiday-source"),
    prediction: $("prediction-text"), predictionArrow: $("prediction-arrow"),
    predictionLabel: $("prediction-label"), predictionValue: $("prediction"), predictionStatus: $("prediction-status"),
    predictionDetail: $("prediction-detail"), predictionSource: $("prediction-source"),
    distance: $("distance"), consumption: $("consumption"), tripPrice: $("trip-price"),
    restorePrice: $("restore-price"), priceMode: $("price-mode"),
    perKm: $("per-km"), total: $("trip-total"), calcNote: $("calc-note"),
    chart: $("chart-wrap"), historyRange: $("history-range"), historyCount: $("history-count"),
    historyNote: $("history-note"), supportDialog: $("support-dialog"),
    supportImage: $("support-image"), supportOpenImage: $("support-open-image"),
    supportSaveImage: $("support-save-image")
  };
  let manualTripPrice = false;
  let showLiaoningTonnes = false;
  let hideHistoryPoint = () => {};

  function readPreference(key) {
    try { return localStorage.getItem(key); } catch (_) { return null; }
  }

  function savePreference(key, value) {
    try { localStorage.setItem(key, value); } catch (_) { /* The page also works without storage. */ }
  }

  // The operator supplies yuan per litre directly. The government publishes
  // a separate ceiling per tonne, which must never populate calculator inputs.
  function currentRetail(snapshot, tonneNotice) {
    const ref = snapshot.retailReferences?.liaoning;
    const latest = ref?.periods?.at(-1);
    const decision = snapshot.nationalAdjustment?.nextAdjustment?.notice;
    const today = chinaDate();
    if (!latest || ref.suspended || ref.areaId !== 21000 || ref.unit !== "元/升" ||
        ref.sourceUrl !== "https://cx.sinopecsales.com/yjkqiantai/core/initCpb" ||
        ref.checkedAt !== snapshot.officialTonnes.liaoning.checkedAt || ref.checkedAt > today ||
        !isCalendarDate(latest.validThrough) || latest.validThrough < today || latest.effectiveDate > today ||
        (decision && decision.date > latest.publishedDate && decision.date < today)) return null;
    const prices = ref.periods.filter(item => item.kind === "adjusted");
    if (prices.at(-1)?.effectiveDate !== tonneNotice.effectiveDate) return null;

    const grades = {};
    for (const grade of ["92", "95", "diesel"]) {
      const history = prices.map(row => ({ date: row.effectiveDate, price: row.prices[grade], sourceUrl: ref.sourceUrl }));
      const price = history.at(-1).price;
      if (!Number.isFinite(price) || price < 1 || price > 30 || price !== latest.prices[grade]) return null;
      grades[grade] = { price, history };
    }
    return { name: "辽宁", grades, checkedAt: ref.checkedAt, hasRetail: true,
      source: { name: "中国石化销售（请选择辽宁）", url: ref.sourceUrl },
      effectiveLabel: tonneNotice.publishedDate + " 24:00 起",
      priceScope: "中国石化在辽宁公布的参考价，实际成交价以油站为准。" };
  }

  const operatorUrl = "https://cx.sinopecsales.com/yjkqiantai/core/initCpb";
  const urumqi = "xinjiang-urumqi";
  const pilotAreas = { beijing: 11000, tianjin: 12000, shanghai: 31000, jiangsu: 32000,
    zhejiang: 33000, fujian: 35000, shandong: 37000, guangdong: 44000 };

  function operatorRegion(snapshot, id) {
    const report = snapshot.sinopec;
    const quote = report?.quotes?.[id];
    const city = id === urumqi;
    const area = city ? 65000 : pilotAreas[id];
    const official = snapshot.regions[id];
    const today = chinaDate();
    const notice = snapshot.nationalAdjustment?.nextAdjustment?.notice;
    const name = city ? "新疆·乌鲁木齐" : official?.name;
    const fallback = city ? { name, grades: {}, checkedAt: report?.checkedAt, operator: true,
      source: { name: "中国石化销售（新疆）", url: operatorUrl },
      priceScope: "仅适用乌鲁木齐。中石化当期参考价待核验，请按实际加油价计算。" } : official;
    if (!area || !quote || !name || quote.id !== id || quote.gas !== area || quote.diesel !== area ||
        quote.mode !== (city ? "reference" : "backup") || report.version !== 1 ||
        report.sourceUrl !== operatorUrl || report.unit !== "元/升" ||
        !isCalendarDate(report.checkedAt) || report.checkedAt > today || daysBetween(report.checkedAt, today) > 3 ||
        !isCalendarDate(quote.effectiveDate) || !isCalendarDate(quote.validThrough) ||
        quote.effectiveDate > report.checkedAt || quote.validThrough < today ||
        !notice || (notice.date !== quote.publishedDate && notice.date !== today) ||
        (!city && official.grades["92"].history.at(-1).date >= quote.effectiveDate)) return fallback;
    const grades = {};
    for (const grade of ["92", "95", "diesel"]) {
      const price = quote.prices?.[grade];
      if (!Number.isFinite(price) || price < 1 || price > 30) return fallback;
      const history = city ? (report.urumqiHistory || []).map(row =>
        ({ date: row.date, price: row.prices[grade], sourceUrl: operatorUrl })) :
        [{ date: quote.effectiveDate, price, sourceUrl: operatorUrl }];
      if (history.at(-1)?.price !== price) return fallback;
      grades[grade] = { price, history };
    }
    if (grades["95"].price <= grades["92"].price) return fallback;
    return { name, grades, operator: true, checkedAt: report.checkedAt, official,
      source: { name: "中国石化销售（" + (city ? "新疆" : name) + "）", url: operatorUrl },
      effectiveLabel: quote.effectiveDate + " 起",
      priceScope: city ? "仅适用乌鲁木齐，实际成交价以加油站为准。" :
        "当期政府限价待核验，暂用中石化参考价。历史图保留政府限价。" };
  }

  function displayRegions(snapshot) {
    const regions = { ...snapshot.regions };
    if (snapshot.sinopec) regions[urumqi] = operatorRegion(snapshot, urumqi);
    const record = snapshot.officialTonnes?.liaoning;
    const latest = record?.notices?.at(-1);
    if (record?.unit !== "元/吨" || !latest?.requiresManualLiterReview ||
        !/^https:\/\/fgw\.ln\.gov\.cn\/fgw\/articleFileDir\/[\da-f/-]+\.pdf$/.test(latest.url)) return regions;
    const retail = currentRetail(snapshot, latest);
    if (retail && !showLiaoningTonnes) return { ...regions, liaoning: retail };
    return { ...regions, liaoning: {
      name: "辽宁", grades: {}, tonnes: record.notices, checkedAt: record.checkedAt, hasRetail: Boolean(retail),
      source: { name: "辽宁省发展和改革委员会", url: latest.url },
      effectiveLabel: latest.publishedDate + " 24:00 起",
      priceScope: retail ? "辽宁省发改委公布的最高零售吨价。计算油费可切换到中石化升价。" :
        "中石化当期升价待核验。这里显示省发改委最高零售吨价，计算油费请手动填写每升实付价。"
    } };
  }
  function selectedRegion() {
    const id = ui.region.value;
    if (id === urumqi || pilotAreas[id]) return operatorRegion(data, id);
    return data.regions[id] || displayRegions(data)[id];
  }
  function selectedGrade() { return selectedRegion()?.grades?.[ui.grade.value]; }
  function chinaDate() {
    const parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", {
      timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit"
    }).formatToParts(new Date()).map(part => [part.type, part.value]));
    return `${parts.year}-${parts.month}-${parts.day}`;
  }
  function priceExpired() {
    const until = selectedRegion()?.priceValidThrough;
    return Boolean(until && chinaDate() > until);
  }
  function referencePrice() {
    if (priceExpired()) return null;
    const price = selectedGrade()?.price;
    return typeof price === "number" && Number.isFinite(price) && price >= 0 ? price : null;
  }

  // Compare calendar days in China, regardless of the device time zone.
  function daysBetween(start, end) {
    return (Date.parse(end) - Date.parse(start)) / 86400000;
  }

  function isCalendarDate(value) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const date = new Date(value);
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
  }

  // A new site snapshot can still carry an older price for this region.
  function regionalPriceCheck() {
    const region = selectedRegion();
    const checkedAt = region.checkedAt || data.checkedAt;
    const age = daysBetween(checkedAt, chinaDate());
    if (!isCalendarDate(checkedAt) || age < 0) return { checkedAt: null, stale: true };
    const decision = data.nationalAdjustment?.nextAdjustment?.notice;
    const lastPrice = region.tonnes?.at(-1)?.effectiveDate || region.grades["92"]?.history?.at(-1)?.date;
    const pending = decision?.kind === "adjusted" && decision.date < chinaDate() &&
      (!lastPrice || lastPrice <= decision.date);
    return { checkedAt, stale: age > 3 || pending, pending };
  }

  function showPrice() {
    const region = selectedRegion();
    const tonnes = region.tonnes;
    const price = tonnes ? tonnes.at(-1).retailPerTonne[ui.grade.value] ?? null : referencePrice();
    document.querySelector(".main-price span").textContent = tonnes ? "元 / 吨" : "元 / 升";
    const expired = priceExpired();
    ui.regionLabel.textContent = region.name;
    ui.gradeLabel.textContent = gradeNames[ui.grade.value];
    ui.price.textContent = price === null ? "—" : price.toFixed(tonnes ? 0 : 2);
    ui.effective.textContent = expired ? "折算系数待复核" : price === null ? "暂无已核实报价" : region.effectiveLabel;
    ui.priceDetail.textContent = region.operator && !region.grades["92"] ? region.priceScope : price === null
      ? expired ? "本价区的季节折算系数已到期，请等待重新核价；仍可手动输入实际加油价。" :
        "这一油号暂无可核实的官方参考价，仍可在下方手动输入实际加油价。"
      : region.priceScope;
    ui.source.href = region.source.url;
    ui.source.textContent = region.source.name + " ↗";
    const previous = region.official?.grades[ui.grade.value]?.history.at(-1);
    const priorLink = $("previous-government");
    priorLink.hidden = !previous;
    if (previous) {
      priorLink.href = region.official.source.url;
      priorLink.textContent = "最近政府价 " + previous.price.toFixed(2) + " 元/升（" + previous.date + "）↗";
    }
    ui.conversionSource.hidden = !region.conversionSource;
    if (region.conversionSource) ui.conversionSource.href = region.conversionSource.url;
    const { checkedAt, stale, pending } = regionalPriceCheck();
    const checkNote = checkedAt ? `上次核对日期为 ${checkedAt}` : "核对日期待确认";
    ui.sourceNote.textContent = `价格来源为${region.source.name}，${checkNote}。${region.priceScope}`;
    const notice = region.latestNotice;
    ui.latestNotice.hidden = !notice;
    ui.latestNoticeSource.textContent = "";
    ui.latestNoticeSource.removeAttribute("href");
    ui.latestNoticeSource.removeAttribute("title");
    if (notice) {
      let summary = stale ? "当期价格调整" : "本轮价格调整";
      if (notice.kind === "unchanged") {
        summary = stale ? "当期不作调整" : "本轮不作调整";
        if (expired) summary += "，折算系数仍待复核";
        else if (price === null) summary += "，该油号暂无已核实报价";
        else if (!stale) summary += "，继续执行当前价格";
      }
      ui.latestNoticeSource.textContent = `${notice.date} · ${summary} ↗`;
      ui.latestNoticeSource.href = notice.sourceUrl;
      ui.latestNoticeSource.title = notice.title;
    }

    const historical = price !== null && stale;
    const choices = $("liaoning-sources");
    if (choices) {
      choices.hidden = !region.hasRetail;
      ui.priceKind.hidden = Boolean(region.hasRetail);
      $("liaoning-retail").setAttribute("aria-pressed", String(!tonnes));
      $("liaoning-tonnes").setAttribute("aria-pressed", String(Boolean(tonnes)));
    }
    ui.priceKind.textContent = region.operator ? "中石化参考价" : tonnes ? (historical ? "历史零售吨价" : "最高零售吨价") :
      (historical ? "历史参考油价" : "当地参考油价");
    ui.freshness.classList.toggle("stale", stale || price === null);
    if (price === null) {
      ui.freshness.textContent = expired ? "待复核" : "待补充";
    } else if (!checkedAt) {
      ui.freshness.textContent = "请核对价格";
    } else {
      ui.freshness.textContent = pending ? "本轮调价待核对" : stale ? `上次核对 ${checkedAt}` : `${checkedAt} 已核对`;
    }
  }

  function showWindow(windowData, today) {
    const date = windowData.date;
    const valid = isCalendarDate(date);
    const ready = valid && date >= today;
    ui.windowDetail.classList.toggle("countdown", ready);
    if (ready) {
      const daysLeft = daysBetween(today, date);
      const [year, month, day] = date.split("-");
      const yearLabel = year === today.slice(0, 4) ? "" : `${year}年`;
      ui.windowDetail.textContent = daysLeft === 0 ? "今天" : daysLeft === 1 ? "明天" : `还有 ${daysLeft} 天`;
      ui.nextWindow.textContent = `${yearLabel}${Number(month)}月${Number(day)}日 24:00`;
      ui.nextWindow.title = `预计 ${date} 24:00`;
    } else {
      ui.windowDetail.textContent = date ? "待重新核实" : "待核实";
      ui.nextWindow.textContent = valid ? "上轮窗口已过" : "等待新一期公告";
      ui.nextWindow.removeAttribute("title");
    }
    if (ui.windowNotice) {
      const url = windowData.notice?.url;
      ui.windowNotice.hidden = !ready || !/^https:\/\/www\.ndrc\.gov\.cn\/xwdt\/xwfb\/\d{6}\/t\d{8}_\d+\.html$/.test(url || "");
      if (ui.windowNotice.hidden) ui.windowNotice.removeAttribute("href");
      else ui.windowNotice.href = url;
    }
    for (const [link, url] of [[ui.windowRuleSource, windowData.sourceUrl], [ui.windowHolidaySource, windowData.holidaySourceUrl]]) {
      link.hidden = !ready || !/^https:\/\//.test(url || "");
      if (!link.hidden) link.href = url;
    }
    return ready;
  }

  function showAdjustment() {
    const national = data.nationalAdjustment || {};
    const windowData = national.nextAdjustment || {};
    const forecast = national.forecast || {};
    const todayIso = chinaDate();
    // The window remains useful even when the market estimate is unavailable.
    const windowReady = showWindow(windowData, todayIso);
    const age = daysBetween(forecast.updatedAt, todayIso);
    // Keep a dated reference within its cycle; freshness only controls its emphasis.
    const forecastReady = Boolean(windowReady && forecast.description && forecast.windowDate === windowData.date &&
      isCalendarDate(forecast.updatedAt) && age >= 0);
    const forecastStale = forecastReady && age > 2;
    ui.predictionLabel.textContent = forecastStale ? "本轮最近估算 · 全国参考" : "市场估算 · 全国参考";
    // Keep the amount and unit together on the second line of a narrow column.
    const parts = forecastReady && forecast.description.match(/^预计([上下]调)(约 .+)$/);
    if (parts) {
      const direction = document.createElement("span");
      direction.className = "prediction-direction";
      direction.textContent = parts[1];
      const amount = document.createElement("span");
      amount.className = "prediction-amount";
      amount.textContent = parts[2];
      ui.prediction.replaceChildren("预计", direction, amount);
    } else {
      ui.prediction.textContent = forecastReady ? forecast.description : "暂无本轮可靠预估";
    }
    ui.predictionValue.classList.toggle("unavailable", !forecastReady);
    ui.predictionValue.classList.toggle("stale", forecastStale);
    ui.predictionStatus.hidden = !forecastStale;
    ui.predictionArrow.hidden = !forecastReady || forecastStale || !["up", "down"].includes(forecast.direction);
    if (!ui.predictionArrow.hidden) {
      ui.predictionArrow.textContent = forecast.direction === "up" ? "↑" : "↓";
      ui.predictionArrow.className = `prediction-arrow ${forecast.direction}`;
    }
    ui.predictionDetail.textContent = forecastReady
      ? `${forecast.sourceName} · ${forecast.updatedAt} 计算 · 第 ${forecast.workday} 个工作日`
      : "";
    ui.predictionSource.hidden = !forecastReady || !/^https:\/\//.test(forecast.sourceUrl || "");
    if (!ui.predictionSource.hidden) ui.predictionSource.href = forecast.sourceUrl;
  }

  function syncTripPrice() {
    const price = referencePrice();
    manualTripPrice = false;
    ui.tripPrice.value = price === null ? "" : price.toFixed(2);
    ui.restorePrice.hidden = true;
    if (price === null) {
      ui.priceMode.textContent = selectedRegion().tonnes ? "吨价不能用于油费计算，请输入实际每升油价。" :
        "暂无这一油号的已核实参考价，请输入实际加油价。";
    } else if (regionalPriceCheck().stale) {
      ui.priceMode.textContent = "当前按历史参考价估算，建议改成实际加油价。";
    } else if (selectedRegion().operator) {
      ui.priceMode.textContent = "按中石化参考价估算，可改成实际每升油价。";
    } else if (selectedRegion().hasRetail) {
      ui.priceMode.textContent = "按中石化辽宁参考价估算，可改成实际每升油价。";
    } else {
      ui.priceMode.textContent = "默认采用当地参考价，可改成实际加油价。";
    }
    showCalculation();
  }

  function showCalculation() {
    const result = calc.calculate(ui.distance.value, ui.consumption.value, ui.tripPrice.value);
    ui.perKm.textContent = result.perKm === null ? "—" : result.perKm.toFixed(2);
    ui.total.textContent = result.total === null ? "—" : result.total.toFixed(2);
    $("add-trip-record").disabled = result.total === null;
    ui.calcNote.textContent = result.perKm === null
      ? "请输入有效的百公里油耗和油价。"
      : result.total === null ? "输入本次里程后显示全程油费。" : "按输入的里程、平均油耗和油价估算，仅含燃油。";
  }

  function svgElement(name, attributes, text) {
    const element = document.createElementNS("http://www.w3.org/2000/svg", name);
    for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, String(value));
    if (text !== undefined) element.textContent = text;
    return element;
  }

  function showHistory() {
    const { points: history, priceCount, noticeCount } = window.BesFuelHistory.buildHistory(selectedRegion().official || selectedRegion(), ui.grade.value, chinaDate());
    const historyGaps = selectedRegion().historyGaps || [];
    const tonnes = Boolean(selectedRegion().tonnes);
    const decimals = tonnes ? 0 : 2;
    const unit = tonnes ? "吨" : "升";
    document.querySelector(".chart-unit").textContent = "元 / " + unit;
    hideHistoryPoint = () => {};
    ui.chart.replaceChildren();
    const recordSummary = noticeCount ? `${priceCount} 条价格记录 · ${noticeCount} 条不调整公告` : `${priceCount} 条已核实记录`;
    ui.historyCount.textContent = recordSummary;
    if (!history.length) {
      const empty = document.createElement("p");
      empty.className = "chart-empty";
      empty.textContent = "暂无这一油号的已核实历史价格。";
      ui.chart.append(empty);
      ui.chart.setAttribute("aria-label", empty.textContent);
      ui.historyRange.textContent = "暂无数据";
      ui.historyNote.textContent = "补充价格记录后会自动生成阶梯趋势图。";
      return;
    }

    const width = 440, height = 190, left = tonnes ? 52 : 42, right = tonnes ? 26 : 17, top = 27, bottom = 30;
    const values = history.map(item => item.price);
    const last = history[history.length - 1];
    const low = Math.min(...values), high = Math.max(...values);
    const padding = Math.max(tonnes ? 100 : .12, (high - low) * .25);
    const min = Math.max(0, low - padding), max = high + padding;
    const x = index => history.length === 1 ? (left + width - right) / 2 : left + index * (width - left - right) / (history.length - 1);
    const y = value => top + (max - value) * (height - top - bottom) / (max - min);
    const svg = svgElement("svg", { viewBox: `0 0 ${width} ${height}`, "aria-hidden": "true", preserveAspectRatio: "xMidYMid meet" });
    for (const level of [0, .5, 1]) {
      const value = min + (max - min) * (1 - level);
      const yy = top + level * (height - top - bottom);
      svg.append(svgElement("line", { x1: left, y1: yy, x2: width - right, y2: yy, class: "chart-grid" }));
      svg.append(svgElement("text", { x: 3, y: yy + 3, class: "chart-text" }, value.toFixed(decimals)));
    }
    svg.append(svgElement("line", { x1: left, y1: y(last.price), x2: width - right, y2: y(last.price), class: "chart-latest-line" }));
    const guide = svgElement("line", { x1: 0, x2: 0, y1: top, y2: height - bottom, class: "chart-guide" });
    svg.append(guide);
    if (history.length > 1) {
      let path = `M ${x(0)} ${y(history[0].price)}`;
      for (let i = 1; i < history.length; i++) {
        // Omitted official adjustments must not appear as a flat price interval.
        const hasGap = historyGaps.some(gap => gap.date > history[i - 1].date && gap.date < history[i].date);
        path += hasGap ? ` M ${x(i)} ${y(history[i].price)}` : ` H ${x(i)} V ${y(history[i].price)}`;
      }
      svg.append(svgElement("path", { d: path, class: "chart-path" }));
    }
    const points = history.map((item, index) => svgElement("circle", { cx: x(index), cy: y(item.price), r: index === history.length - 1 ? 5 : 3.5, class: `chart-point${item.kind === "unchanged" ? " unchanged" : ""}` }));
    points.forEach(point => svg.append(point));
    svg.append(svgElement("text", { x: x(history.length - 1), y: Math.max(18, y(last.price) - 12), "text-anchor": last.kind === "unchanged" ? "end" : "middle", class: "chart-value" }, `${last.price.toFixed(decimals)}${last.kind === "unchanged" ? " · 不调整" : ""}`));
    svg.append(svgElement("text", { x: x(0), y: height - 8, "text-anchor": "middle", class: "chart-text" }, history[0].date.slice(5)));
    if (history.length > 1) svg.append(svgElement("text", { x: x(history.length - 1), y: height - 8, "text-anchor": "middle", class: "chart-text" }, last.date.slice(5)));
    const tooltip = document.createElement("div");
    tooltip.className = "chart-tooltip";
    tooltip.hidden = true;
    tooltip.setAttribute("aria-hidden", "true");
    const tooltipDate = document.createElement("span");
    const tooltipPrice = document.createElement("strong");
    tooltip.append(tooltipDate, tooltipPrice);
    const hitLayer = document.createElement("div");
    hitLayer.className = "chart-hit-layer";
    const hits = [];
    const clearPoint = () => {
      tooltip.hidden = true;
      guide.classList.remove("active");
      points.forEach(point => point.classList.remove("active"));
    };
    hideHistoryPoint = clearPoint;
    function showPoint(index) {
      const item = history[index];
      tooltipDate.textContent = `${item.date} ${item.kind === "unchanged" ? "不作调整" : "生效"}`;
      tooltipPrice.textContent = `${item.price.toFixed(decimals)} 元/${unit}`;
      tooltip.style.setProperty("--tooltip-x", `${x(index) / width * 100}%`);
      tooltip.hidden = false;
      tooltip.style.setProperty("--tooltip-half-width", `${tooltip.getBoundingClientRect().width / 2 + 6}px`);
      guide.setAttribute("x1", String(x(index)));
      guide.setAttribute("x2", String(x(index)));
      guide.classList.add("active");
      points.forEach((point, pointIndex) => point.classList.toggle("active", pointIndex === index));
    }
    // Full-height slices make closely spaced price nodes easy to reach on touch screens.
    history.forEach((item, index) => {
      const start = index === 0 ? 0 : (x(index - 1) + x(index)) / 2;
      const end = index === history.length - 1 ? width : (x(index) + x(index + 1)) / 2;
      const hit = document.createElement("button");
      hit.type = "button";
      hit.className = "chart-hit";
      hit.tabIndex = index === 0 ? 0 : -1;
      hit.style.width = `${(end - start) / width * 100}%`;
      hit.setAttribute("aria-label", `${gradeNames[ui.grade.value]}，${item.date} ${item.kind === "unchanged" ? "不作调整" : "生效"}，${item.price.toFixed(decimals)} 元每${unit}`);
      hit.addEventListener("pointerenter", event => { if (event.pointerType !== "touch") showPoint(index); });
      hit.addEventListener("pointerleave", event => {
        if (event.pointerType !== "touch" && !ui.chart.contains(document.activeElement)) clearPoint();
      });
      hit.addEventListener("focus", () => showPoint(index));
      hit.addEventListener("blur", event => { if (!ui.chart.contains(event.relatedTarget)) clearPoint(); });
      hit.addEventListener("click", () => { hit.focus(); showPoint(index); });
      hit.addEventListener("keydown", event => {
        if (event.key === "Escape") { clearPoint(); hit.blur(); return; }
        const next = event.key === "ArrowRight" ? index + 1 : event.key === "ArrowLeft" ? index - 1 : -1;
        if (next >= 0 && next < hits.length) { event.preventDefault(); hits[next].focus(); }
      });
      hits.push(hit);
      hitLayer.append(hit);
    });
    ui.chart.append(svg, hitLayer, tooltip);
    ui.chart.setAttribute("aria-label", `${gradeNames[ui.grade.value]}，从 ${history[0].date} 到 ${last.date}，${recordSummary}；最新 ${last.price.toFixed(decimals)} 元每${unit}${historyGaps.length ? `；其中 ${historyGaps.length} 处历史缺口` : ""}`);
    ui.historyRange.textContent = history.length === 1 ? history[0].date : `${history[0].date} 至 ${last.date}`;
    ui.historyNote.textContent = history.length === 1
      ? "轻点或聚焦节点可查看日期和价格；至少两次调价记录才能形成趋势。"
      : "浅色横虚线标出最新价；悬停、轻点或聚焦节点可查看日期、价格和公告结论。" +
        (historyGaps.length ? ` 历史缺口：${historyGaps.map(gap => gap.date).join("、")} 缺完整价格，阶梯线在这些日期断开。` : "");
    if (noticeCount) {
      ui.historyNote.textContent += ` 空心节点为 ${last.date} 官方不调整公告；价格执行时间保持不变。`;
    }
  }

  function refresh(preserveTripPrice = false) {
    showPrice(); showAdjustment(); showHistory();
    if (preserveTripPrice && manualTripPrice) {
      ui.restorePrice.hidden = referencePrice() === null;
      showCalculation();
    } else syncTripPrice();
  }

  function populateRegions() {
    const selected = ui.region.value;
    ui.region.replaceChildren();
    const regions = displayRegions(data);
    Object.entries(regions)
      .sort(([leftKey, left], [rightKey, right]) =>
        (leftKey === "guangdong" ? -1 : rightKey === "guangdong" ? 1 :
          left.name.localeCompare(right.name, "zh-CN")))
      .forEach(([key, region]) => ui.region.add(new Option(region.tonnes && !region.hasRetail ? region.name + "（吨价）" : region.name, key)));
    if (regions[selected]) ui.region.value = selected;
  }

  function selectSupportMethod(method) {
    const methods = {
      wechat: { name: "微信", payee: "Benson(**城)" },
      alipay: { name: "支付宝", payee: "Bes软件" }
    };
    const selected = methods[method];
    if (!selected) return;
    const path = `resources/support/${method}.png`;
    ui.supportImage.src = path;
    ui.supportImage.alt = `${selected.name}收款原图，收款主体 ${selected.payee}`;
    ui.supportOpenImage.href = path;
    ui.supportSaveImage.href = path;
    ui.supportSaveImage.download = `BesFuel-${method}.png`;
    document.querySelectorAll(".support-method").forEach(button => {
      button.setAttribute("aria-pressed", String(button.dataset.method === method));
    });
  }

  async function checkPublishedSnapshot() {
    if (!/^https?:$/.test(location.protocol)) {
      ui.syncNote.textContent = "本地模式：运行数据更新脚本后重新打开页面即可更新。";
      return;
    }
    try {
      const response = await fetch("data/prices.json", { cache: "no-store" });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const fresh = await response.json();
      if (fresh.version !== 2 || !fresh.nationalAdjustment || !fresh.regions || !displayRegions(fresh)[ui.region.value]) throw new Error("数据格式不正确");
      if (fresh.checkedAt < data.checkedAt) {
        ui.syncNote.textContent = "站点数据文件较旧，继续显示已加载的快照。";
        return;
      }
      ui.syncNote.textContent = "";
      if (JSON.stringify(fresh) !== JSON.stringify(data)) {
        data = fresh;
        populateRegions();
        refresh(true);
      }
    } catch (_) {
      ui.syncNote.textContent = "检查更新失败，继续显示已加载的价格快照。";
    }
  }

  // A cached v1 script can still show prices until the fresh v2 JSON arrives.
  if (!data?.regions || !calc) {
    ui.priceDetail.textContent = "本地数据未能加载，请检查 data/prices.js 和 lib/calc.js。";
    return;
  }
  populateRegions();
  const savedRegion = readPreference("besfuel-region");
  const savedGrade = readPreference("besfuel-grade");
  const savedConsumption = readPreference("besfuel-consumption");
  if (savedRegion && displayRegions(data)[savedRegion]) ui.region.value = savedRegion;
  if (savedGrade && gradeNames[savedGrade]) ui.grade.value = savedGrade;
  if (savedConsumption !== null && calc.parseNonNegative(savedConsumption) !== null) ui.consumption.value = savedConsumption;
  ui.region.addEventListener("change", () => {
    showLiaoningTonnes = false;
    savePreference("besfuel-region", ui.region.value);
    refresh();
  });
  $("liaoning-sources")?.addEventListener("click", event => {
    if (!["liaoning-retail", "liaoning-tonnes"].includes(event.target.id)) return;
    showLiaoningTonnes = event.target.id === "liaoning-tonnes";
    refresh(true);
  });
  ui.grade.addEventListener("change", () => { savePreference("besfuel-grade", ui.grade.value); refresh(); });
  ui.distance.addEventListener("input", showCalculation);
  ui.consumption.addEventListener("input", () => { savePreference("besfuel-consumption", ui.consumption.value); showCalculation(); });
  ui.tripPrice.addEventListener("input", () => {
    manualTripPrice = true;
    ui.restorePrice.hidden = referencePrice() === null;
    ui.priceMode.textContent = "正在按你输入的实际加油价估算。";
    showCalculation();
  });
  ui.restorePrice.addEventListener("click", syncTripPrice);
  document.addEventListener("pointerdown", event => { if (!ui.chart.contains(event.target)) hideHistoryPoint(); });
  $("poster-link").addEventListener("click", event => {
    const poster = $("poster");
    if (!poster.showModal || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    poster.showModal();
  });

  $("open-support").addEventListener("click", () => {
    selectSupportMethod("wechat");
    ui.supportDialog.showModal();
    $("close-support").focus();
  });
  $("close-support").addEventListener("click", () => ui.supportDialog.close());
  document.querySelectorAll(".support-method").forEach(button => {
    button.addEventListener("click", () => selectSupportMethod(button.dataset.method));
  });
  refresh();
  checkPublishedSnapshot();
  let renderedDay = chinaDate();
  // Mobile browsers can suspend timers while the user is away. Recheck on
  // return as well as at midnight, without resetting a manually entered price.
  function refreshOnNewDay() {
    if (document.hidden) return;
    const today = chinaDate();
    if (today === renderedDay) return;
    renderedDay = today;
    refresh(true);
    checkPublishedSnapshot();
  }
  document.addEventListener("visibilitychange", refreshOnNewDay);
  window.addEventListener("pageshow", refreshOnNewDay);
  setInterval(refreshOnNewDay, 60_000);
})();
