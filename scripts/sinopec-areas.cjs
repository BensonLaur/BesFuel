"use strict";

// Reviewed against the public selector. Scope text is part of the contract:
// a province-wide quote silently narrowed to one city must stop matching.
const provinces = {
  11: { name: "北京", id: "beijing" },
  12: { name: "天津", id: "tianjin" },
  13: { name: "河北", id: "hebei" },
  14: { name: "山西", id: "shanxi" },
  15: { name: "内蒙古", scope: "油价适用于西部区（其他地市油价请以当地油站实际价格为准）", areas: [
    { area: 15002, name: "西部区", scope: "油价适用于呼和浩特、包头、鄂尔多斯、巴彦淖尔、乌兰察布、乌海、阿拉善", id: "inner-mongolia-west" },
    { area: 15001, name: "东部区", scope: "油价适用于赤峰、锡林郭勒、通辽、呼伦贝尔、兴安盟", id: "inner-mongolia-east" }
  ] },
  21: { name: "辽宁", id: "liaoning" },
  22: { name: "吉林", id: "jilin" },
  23: { name: "黑龙江", areas: [
    { area: 23002, name: "南区", scope: "油价适用于南价区（哈尔滨、牡丹江、大庆、鸡西、七台河）（其他地市油价请以当地油站实际价格为准）", id: "heilongjiang-south" },
    { area: 23001, name: "北区", scope: "油价适用于北价区（齐齐哈尔、佳木斯、绥化）（其他地市油价请以当地油站实际价格为准）", id: "heilongjiang-north" }
  ] },
  31: { name: "上海", id: "shanghai" },
  32: { name: "江苏", id: "jiangsu" },
  33: { name: "浙江", id: "zhejiang" },
  34: { name: "安徽", id: "anhui" },
  35: { name: "福建", id: "fujian" },
  36: { name: "江西", id: "jiangxi" },
  37: { name: "山东", id: "shandong" },
  41: { name: "河南", scope: "以上为最新参考价，请以加油站实际价格为准", id: "henan" },
  42: { name: "湖北", id: "hubei" },
  43: { name: "湖南", id: "hunan" },
  44: { name: "广东", scope: "表格中包含消费税、增值税以及城建税和教育附加。", id: "guangdong" },
  45: { name: "广西", id: "guangxi" },
  46: { name: "海南", id: "hainan" },
  50: { name: "重庆", id: "chongqing" },
  51: { name: "四川", areas: [
    { area: 51003, name: "一价区", id: "sichuan-zone1" },
    { area: 51002, name: "二价区", scope: "含凉山州、攀枝花", id: "sichuan-zone2" }
  ] },
  52: { name: "贵州", areas: [
    { area: 52003, name: "一价区", scope: "油价适用于贵阳市云岩、南明、花溪、乌当、白云、观山湖区、贵安新区", id: "guizhou-zone1" },
    { area: 52002, name: "二价区", scope: "油价适用于安顺、黔南、贵阳市所属三县一市", id: "guizhou-zone2" },
    { area: 52001, name: "三价区", scope: "油价适用于遵义、铜仁、毕节、六盘水、黔东南、黔西南", id: "guizhou-zone3" }
  ] },
  53: { name: "云南", areas: [
    { area: 53005, name: "一价区", scope: "适用于：昆明", id: "yunnan-kunming" },
    { area: 53004, name: "二价区", scope: "适用于：曲靖、楚雄、玉溪", id: "yunnan-zone2" },
    { area: 53003, name: "三价区", scope: "适用于：昭通、红河、文山、大理", id: "yunnan-zone3" },
    { area: 53002, name: "四价区", scope: "适用于：普洱、保山、丽江", id: "yunnan-zone4" },
    { area: 53001, name: "五价区", scope: "适用于：版纳、德宏、迪庆、怒江、临沧", id: "yunnan-zone5" }
  ] },
  54: { name: "西藏", scope: "油价调整油价适用于拉萨（其他地市油价请以当地油站实际价格为准）日期", areas: [
    { area: 54003, name: "阿里价区", id: "xizang-ngari" },
    { area: 54002, name: "昌都价区", id: "xizang-changdu" },
    { area: 54001, name: "拉萨价区", scope: "拉萨价区(包括拉萨、日喀则、山南、林芝、那曲)", id: "xizang-lhasa" }
  ] },
  61: { name: "陕西", scope: "汽油价格适用于中北部地区，柴油价格适用于西安绕城外地区（具体以当地油站实际价格为准）", areas: [
    { area: 61008, name: "汽油价格：中北部地区" },
    { area: 61007, name: "汽油价格：陕南地区" },
    { area: 61006, name: "柴油价格：西安绕城内" },
    { area: 61005, name: "柴油价格：其他地区" }
  ] },
  62: { name: "甘肃", id: "gansu" },
  63: { name: "青海", scope: "油价适用于一价区（其他地市油价请以当地油站实际价格为准）", areas: [
    { area: 63003, name: "一价区", id: "qinghai-zone1" },
    { area: 63002, name: "二价区", id: "qinghai-zone2" },
    { area: 63001, name: "三价区", id: "qinghai-zone3" }
  ] },
  64: { name: "宁夏", id: "ningxia" },
  65: { name: "新疆", scope: "油价适用于乌鲁木齐（其他地市油价请以当地油站实际价格为准）", id: "xinjiang-urumqi" }
};

function plans(code) {
  const province = provinces[code];
  if (code === "61") {
    // Shaanxi's gasoline zones intersect two different diesel zones.
    return [
      { id: "shaanxi-xian", gas: 61008, diesel: 61006 },
      { id: "shaanxi-midnorth", gas: 61008, diesel: 61005 },
      { id: "shaanxi-south", gas: 61007, diesel: 61005 }
    ];
  }
  const areas = province.areas || [{ id: province.id, area: Number(code) * 1000 }];
  return areas.map(({ id, area }) => ({ id, gas: area, diesel: area }));
}

// A comparison is not permission to replace a missing price. Restrict the
// pilot to single-table provinces with at least 15 verified common rounds.
const pilot = ["beijing", "tianjin", "shanghai", "jiangsu", "zhejiang", "fujian", "shandong", "guangdong"];
module.exports = { provinces, plans, pilot };
