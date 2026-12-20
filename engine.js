/* =====================================================================
 * A股拐点看板 · 计算引擎 engine.js  (v2.0.0)
 * 纯函数模块：无 DOM 依赖，可在浏览器（<script>）与 Node（require）中运行。
 *   - 统一单位：价格 元 / 成交量 股 / 成交额 元
 *   - 交易时钟：固定 Asia/Shanghai，含集合竞价分段与交易日历
 *   - 拐点：因果 ZigZag，发生日 pivotDate 与确认日 confirmedAt 分离
 *   - RSI：Wilder(11)，MA20 正式计算，缺失值显式返回「数据不足」
 * ===================================================================== */
"use strict";

var ENGINE_VER = "2.0.0";
var NORMALIZER_VERSION = "2.0.0";

/* ---------------- 基础工具 ---------------- */
var fmt = function (v, d) { d = d == null ? 2 : d; return (v == null || isNaN(v)) ? "—" : (+v).toFixed(d); };
var sg = function (v, d) { return (v > 0 ? "+" : "") + fmt(v, d); };
var clamp = function (v, a, b) { return Math.min(b, Math.max(a, v)); };
var clamp01 = function (x) { return Math.min(1, Math.max(0, x)); };
function stdev(a) {
  if (!a || !a.length) return 0;
  var m = a.reduce(function (s, x) { return s + x; }, 0) / a.length;
  return Math.sqrt(a.reduce(function (s, x) { return s + (x - m) * (x - m); }, 0) / a.length);
}
function pctAB(a, b) { return (a / b - 1) * 100; }
function isNum(v) { return typeof v === "number" && isFinite(v); }
function qsGet(key) {
  try { return typeof localStorage !== "undefined" ? JSON.parse(localStorage.getItem(key)) : null; }
  catch (e) { return null; }
}

/* ---------------- 交易时钟（Asia/Shanghai） ---------------- */
var SH_TZ = "Asia/Shanghai";
var _shFmt = null;
function shParts(d) {
  d = d || new Date();
  try {
    if (typeof Intl !== "undefined") {
      if (!_shFmt) {
        _shFmt = new Intl.DateTimeFormat("en-CA", {
          timeZone: SH_TZ, year: "numeric", month: "2-digit", day: "2-digit",
          hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23"
        });
      }
      var o = {};
      _shFmt.formatToParts(d).forEach(function (p) { if (p.type !== "literal") o[p.type] = p.value; });
      var hh = (+o.hour) % 24, mm = +o.minute, ss = +o.second;
      return {
        date: o.year + "-" + o.month + "-" + o.day,
        y: +o.year, m: +o.month, d: +o.day, hh: hh, mm: mm, ss: ss,
        hm: hh * 100 + mm,
        hms: (hh < 10 ? "0" : "") + hh + ":" + (mm < 10 ? "0" : "") + mm + ":" + (ss < 10 ? "0" : "") + ss
      };
    }
  } catch (e) { /* fall through */ }
  // 兜底：固定 UTC+8（中国无夏令时）
  var t = new Date(d.getTime() + 8 * 3600e3);
  var hh2 = t.getUTCHours(), mm2 = t.getUTCMinutes();
  return {
    date: t.getUTCFullYear() + "-" + pad2(t.getUTCMonth() + 1) + "-" + pad2(t.getUTCDate()),
    y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate(),
    hh: hh2, mm: mm2, ss: t.getUTCSeconds(), hm: hh2 * 100 + mm2,
    hms: pad2(hh2) + ":" + pad2(mm2) + ":" + pad2(t.getUTCSeconds())
  };
}
function pad2(n) { return n < 10 ? "0" + n : String(n); }
function ymd(d) { return shParts(d).date; }
function shStamp(d) { var p = shParts(d); return p.date.slice(5) + " " + p.hms.slice(0, 5); }
function weekdayOf(dateStr) { return new Date(dateStr + "T00:00:00Z").getUTCDay(); }

/* 交易日历：从静态历史反推（区间内所有工作日 − 有数据的日子 = 休市），
 * 另加交易所已公告的后续休市日。数据区间之外的未公告日期按「工作日=交易日」处理。 */
var CAL = { holidays: null, range: null, source: "derived+静态补充" };
var HOLIDAY_FUTURE = ["2027-01-01"];
function buildCalendar(dates) {
  var set = {};
  if (dates && dates.length > 2) {
    var have = {};
    dates.forEach(function (d) { have[d] = 1; });
    var t0 = Date.parse(dates[0] + "T00:00:00Z"), t1 = Date.parse(dates[dates.length - 1] + "T00:00:00Z");
    for (var t = t0; t <= t1; t += 864e5) {
      var s = new Date(t).toISOString().slice(0, 10);
      var wd = new Date(t).getUTCDay();
      if (wd !== 0 && wd !== 6 && !have[s]) set[s] = 1;
    }
    CAL.range = [dates[0], dates[dates.length - 1]];
  }
  HOLIDAY_FUTURE.forEach(function (x) { set[x] = 1; });
  CAL.holidays = set;
  return set;
}
function isTradingDay(dateStr) {
  var wd = weekdayOf(dateStr);
  if (wd === 0 || wd === 6) return false;
  if (CAL.holidays && CAL.holidays[dateStr]) return false;
  return true;
}

/* 市场阶段：盘前 / 开盘集合竞价 / 上午连续竞价 / 午间休市 / 下午连续竞价 / 收盘集合竞价 / 盘后 / 休市
 * 上交所规则：9:15-9:25 开盘集合竞价，9:30-11:30、13:00-14:57 连续竞价，14:57-15:00 收盘集合竞价（深市同）。 */
function marketStateOf(d) {
  var p = shParts(d || new Date());
  if (!isTradingDay(p.date)) return { key: "closed", open: false, txt: "休市", date: p.date, hm: p.hm };
  var hm = p.hm;
  if (hm < 915) return { key: "pre", open: false, txt: "盘前", date: p.date, hm: hm };
  if (hm < 925) return { key: "auction_open", open: true, txt: "开盘集合竞价", date: p.date, hm: hm };
  if (hm < 930) return { key: "pre_wait", open: false, txt: "等待开盘", date: p.date, hm: hm };
  if (hm <= 1130) return { key: "am", open: true, txt: "上午连续竞价", date: p.date, hm: hm };
  if (hm < 1300) return { key: "noon", open: false, txt: "午间休市", date: p.date, hm: hm };
  if (hm < 1457) return { key: "pm", open: true, txt: "下午连续竞价", date: p.date, hm: hm };
  if (hm <= 1500) return { key: "auction_close", open: true, txt: "收盘集合竞价", date: p.date, hm: hm };
  return { key: "after", open: false, txt: "盘后", date: p.date, hm: hm };
}
function marketOpen(d) { return marketStateOf(d).open; }

/* 某一根日 K 在 now 时刻是否已完成（收盘竞价结束后才算完成） */
function barComplete(d, now) {
  var p = shParts(now || new Date());
  if (!d) return false;
  if (d < p.date) return true;
  if (d > p.date) return false;
  if (!isTradingDay(d)) return true;
  return p.hm >= 1500;
}

/* ---------------- 固定观察池（说明：这些列表仍是人工维护的参考池，不是全市场动态池） ---------------- */
var ETFS = [
  ["512880","证券","证券ETF国泰"], ["588170","半导体","科创半导体ETF华夏"],
  ["515880","通信","通信ETF国泰"], ["512170","医药生物","医疗ETF华宝"],
  ["159530","机器人","机器人ETF易方达"], ["512400","有色金属","有色金属ETF南方"],
  ["159819","计算机","人工智能ETF易方达"], ["512070","保险","证券保险ETF易方达"],
  ["512690","食品饮料","酒ETF鹏华"], ["512800","银行","银行ETF华宝"],
  ["159611","电力公用","电力ETF广发"], ["159870","化工","化工ETF鹏华"],
  ["512660","国防军工","军工ETF国泰"], ["159869","传媒","游戏ETF华夏"],
  ["515220","煤炭","煤炭ETF国泰"], ["159865","农林牧渔","养殖ETF国泰"],
  ["159755","电力设备","电池ETF广发"], ["512200","房地产","房地产ETF南方"],
  ["159732","电子","消费电子ETF华夏"], ["515030","汽车","新能源车ETF华夏"],
  ["515210","钢铁","钢铁ETF国泰"]
];
var ETF_ZONES = [
  { k: "d", max: 25,  name: "钻石底", act: "播种 · 分批建仓", color: "#2B6E5C" },
  { k: "b", max: 45,  name: "婴儿底", act: "分批接筹",        color: "#6E9E86" },
  { k: "r", max: 65,  name: "合理区", act: "持有不追",        color: "#A8802F" },
  { k: "t", max: 999, name: "地球顶", act: "摘苹果 · 止盈",   color: "#B23A2E" }
];
var BANKS = [
  ["601288","农业银行"],["601398","工商银行"],["601939","建设银行"],["600036","招商银行"],
  ["601328","交通银行"],["601658","邮储银行"],["601998","中信银行"],["601166","兴业银行"],
  ["601988","中国银行"],["000001","平安银行"]
];
var DIVS = [["560700","央企红利50","央企红利50ETF"],["515450","红利低波50","红利低波50ETF"]];
/* 银行 DPS：2025 年度分红口径的人工录入值（不是实时抓取）。来源标注见 DPS_META。
 * 用户可在设置里覆盖，见 getDps()。 */
var DPS = {"601288":0.3792,"601398":0.4614,"601939":0.3887,"600036":2.0160,"601328":0.3247,
           "601658":0.2183,"601998":0.3960,"601166":1.0660,"601988":0.2263,"000001":0.6090};
var DPS_META = { source: "人工录入（2025 年度年报每股派息，含税）", asOf: "2026-12-16", note: "非实时，可在设置中覆盖" };
var BLUE = [
  ["600900","长江电力","公用事业",5], ["600406","国电南瑞","电力设备",5],
  ["300750","宁德时代","电力设备",5], ["002594","比亚迪","汽车",5],
  ["300760","迈瑞医疗","医疗器械",5], ["600276","恒瑞医药","医药生物",5],
  ["601088","中国神华","煤炭",4], ["601857","中国石油","石油石化",4],
  ["600028","中国石化","石油石化",4], ["601668","中国建筑","建筑装饰",4],
  ["600031","三一重工","机械设备",4], ["601899","紫金矿业","有色金属",4],
  ["002415","海康威视","电子",4], ["600036","招商银行","银行",3],
  ["601398","工商银行","银行",3], ["601288","农业银行","银行",3],
  ["601988","中国银行","银行",3], ["601166","兴业银行","银行",3],
  ["601318","中国平安","保险",3], ["600030","中信证券","证券",3],
  ["600887","伊利股份","食品饮料",3], ["000333","美的集团","家用电器",3],
  ["600690","海尔智家","家用电器",3], ["000651","格力电器","家用电器",3],
  ["600585","海螺水泥","建筑材料",3], ["600519","贵州茅台","食品饮料",2],
  ["000858","五粮液","食品饮料",2], ["000568","泸州老窖","食品饮料",2],
  ["603288","海天味业","食品饮料",2], ["600436","片仔癀","医药生物",2]
];
var etfSec = function (c) { return (/^[569]/.test(c) ? "1." : "0.") + c; };
var zoneOf = function (T) { for (var i = 0; i < ETF_ZONES.length; i++) if (T <= ETF_ZONES[i].max) return ETF_ZONES[i]; return ETF_ZONES[3]; };
var pctRank = function (arr, v) {
  if (!arr || !arr.length) return null;
  var n = 0; for (var i = 0; i < arr.length; i++) if (arr[i] <= v) n++;
  return n / arr.length * 100;
};

/* ---------------- 数据治理：10Y 国债 / ETF 股息率 / DPS 覆盖 ----------------
 * 10Y 国债：{v: 1.60, date: "2026-12-16", source: "手动录入"}，过期（>60 天）则视为无效。
 * 未设置时返回 value:null —— 不得用默认 1.60 冒充真实数据。 */
function getCn10y() {
  var raw = qsGet("dsh_cn10y");
  if (raw == null) {
    var legacy = (typeof localStorage !== "undefined") ? localStorage.getItem("dsh_cn10y") : null;
    if (legacy != null) {
      var v0 = parseFloat(legacy);
      if (isFinite(v0)) raw = { v: v0, date: null, source: "旧版遗留（无日期）" };
    }
  }
  if (!raw) return { value: null, date: null, source: null, stale: true, reason: "未设置" };
  var v = typeof raw === "number" ? raw : +raw.v;
  if (!isFinite(v) || v <= 0 || v > 15) return { value: null, date: raw.date || null, source: raw.source || null, stale: true, reason: "数值异常" };
  var date = raw.date || null;
  var stale = true;
  if (date) {
    var age = (Date.now() - Date.parse(date + "T00:00:00Z")) / 864e5;
    stale = age > 60;
  }
  return { value: v, date: date, source: raw.source || (date ? "手动录入" : "旧版遗留（无日期）"), stale: stale, reason: stale ? (date ? "超过 60 天未更新" : "缺少数据日期") : "" };
}
function getMany() { return qsGet("dsh_many") || {}; }
function getDps(code) {
  var ov = qsGet("dsh_dps") || {};
  if (ov[code] != null && isFinite(+ov[code])) return { v: +ov[code], source: "手动覆盖", asOf: ov[code + "_at"] || null };
  if (DPS[code] != null) return { v: DPS[code], source: DPS_META.source, asOf: DPS_META.asOf };
  return { v: null, source: null, asOf: null };
}

/* ---------------- 数据源适配器（统一单位） ---------------- */
function validBar(b) {
  if (!b || !/^\d{4}-\d{2}-\d{2}$/.test(String(b.d))) return false;
  if (!(b.o > 0 && b.h > 0 && b.l > 0 && b.c > 0)) return false;
  if (b.h < Math.max(b.o, b.c) - 1e-9) return false;
  if (b.l > Math.min(b.o, b.c) + 1e-9) return false;
  if (b.v != null && (!isFinite(b.v) || b.v < 0)) return false;
  if (b.a != null && (!isFinite(b.a) || b.a < 0)) return false;
  return true;
}
/* 统一内部字段：d 日期 | o h l c 价格(元) | v 成交量(股) | a 成交额(元) | aEst 成交额是否推算 */
function normalizeBars(arr, provider) {
  var seen = {}, out = [];
  (arr || []).forEach(function (b) {
    if (!validBar(b)) return;
    if (seen[b.d]) return;
    seen[b.d] = 1;
    b.provider = provider;
    b.adjustType = "qfq";
    out.push(b);
  });
  out.sort(function (x, y) { return x.d < y.d ? -1 : x.d > y.d ? 1 : 0; });
  return out;
}
function parseEmKline(j, bars) {
  var ks = (j && j.data && j.data.klines) || [];
  if (!ks.length) return null;
  var out = ks.slice(-bars).map(function (s) {
    var p = s.split(",");
    /* 东财 f51..f57: 日期,开,收,高,低,成交量(手),成交额(元) */
    return { d: String(p[0]), o: +p[1], c: +p[2], h: +p[3], l: +p[4], v: (+p[5]) * 100, a: +p[6], aEst: false };
  });
  return normalizeBars(out, "em");
}
function parseTxKline(j, sec, bars) {
  var dd = j && j.data && j.data[sec];
  var arr = (dd && (dd.qfqday || dd.day)) || [];
  if (!arr.length) return null;
  var out = arr.slice(-bars).map(function (r) {
    /* 腾讯: 日期,开,收,高,低,成交量(手) —— 成交额由 量×均价 推算 */
    var o = +r[1], c = +r[2], h = +r[3], l = +r[4], volLots = +r[5];
    var shares = volLots * 100;
    return { d: String(r[0]), o: o, c: c, h: h, l: l, v: shares, a: shares * (o + c + h + l) / 4, aEst: true };
  });
  return normalizeBars(out, "tx");
}
function parseSinaKline(j, bars) {
  var arr = Array.isArray(j) ? j : [];
  if (!arr.length) return null;
  var out = arr.slice(-bars).map(function (r) {
    /* 新浪: volume 单位=股；成交额由 量×均价 推算 */
    var o = +r.open, c = +r.close, h = +r.high, l = +r.low, v = +r.volume;
    return { d: String(r.day), o: o, c: c, h: h, l: l, v: v, a: v * (o + c + h + l) / 4, aEst: true };
  });
  return normalizeBars(out, "sn");
}

/* ---------------- 拐点：因果 ZigZag（无未来函数） ----------------
 * MA 只在 [i-win+1 .. i] 上求平均；确认点 = 均线从极值反向走够 threshold 的那根 K 线。
 * 返回 {type, idx(原始序列极值下标), date, value, confirmedIdx, confirmedAt, confirmationBars,
 *       status: 'confirmed'|'provisional', provisional, ma_offset}
 */
function causalMA(values, win) {
  var out = new Array(values.length), s = 0, n = 0;
  for (var i = 0; i < values.length; i++) {
    var v = values[i];
    if (isNum(v)) { s += v; n++; }
    if (i >= win) { var old = values[i - win]; if (isNum(old)) { s -= old; n--; } }
    out[i] = (n === win) ? s / win : null;
  }
  return out;
}
function zigzagCausal(vals, thr) {
  var out = [], n = vals.length;
  var dir = 0, hiI = -1, hiV = -Infinity, loI = -1, loV = Infinity;
  for (var i = 0; i < n; i++) {
    var v = vals[i];
    if (!isNum(v)) continue;
    if (dir === 0) {
      if (hiI < 0 || v > hiV) { hiV = v; hiI = i; }
      if (loI < 0 || v < loV) { loV = v; loI = i; }
      if (hiI < 0 || loI < 0 || loV <= 0) continue;
      if (hiV / loV - 1 >= thr) {
        if (loI < hiI) { out.push({ type: "L", idx: loI, confirmIdx: i }); dir = 1; hiV = v; hiI = i; }
        else { out.push({ type: "H", idx: hiI, confirmIdx: i }); dir = -1; loV = v; loI = i; }
      }
    } else if (dir === 1) {
      if (v > hiV) { hiV = v; hiI = i; }
      else if (v <= hiV * (1 - thr)) { out.push({ type: "H", idx: hiI, confirmIdx: i }); dir = -1; loV = v; loI = i; }
    } else {
      if (v < loV) { loV = v; loI = i; }
      else if (v >= loV * (1 + thr)) { out.push({ type: "L", idx: loI, confirmIdx: i }); dir = 1; hiV = v; hiI = i; }
    }
  }
  return { pivots: out, tail: { dir: dir, hiI: hiI, hiV: hiV, loI: loI, loV: loV } };
}
function detectPivots(dates, raw, threshold, opts) {
  opts = opts || {};
  var win = opts.maWin || 5, snapWin = opts.snapWin == null ? 7 : opts.snapWin;
  var n = raw.length;
  var ma = causalMA(raw, win);
  var zz = zigzagCausal(ma, threshold);
  var list = zz.pivots.map(function (p) { return { type: p.type, maIdx: p.idx, confirmIdx: p.confirmIdx }; });
  if (zz.tail.dir === 1 && zz.tail.hiI >= 0) list.push({ type: "H", maIdx: zz.tail.hiI, confirmIdx: null });
  else if (zz.tail.dir === -1 && zz.tail.loI >= 0) list.push({ type: "L", maIdx: zz.tail.loI, confirmIdx: null });

  var prevIdx = -1;
  return list.map(function (p) {
    var typ = p.type, idx = p.maIdx;
    var lo = Math.max(0, idx - snapWin);
    var hi = Math.min(n - 1, idx + snapWin);
    /* 因果约束：确认前不可见的 K 线不能用来确定极值 */
    if (p.confirmIdx != null) hi = Math.min(hi, p.confirmIdx);
    var j = idx, best = typ === "H" ? -Infinity : Infinity;
    for (var k = lo; k <= hi; k++) {
      if (!isNum(raw[k])) continue;
      if (typ === "H" ? raw[k] > best : raw[k] < best) { best = raw[k]; j = k; }
    }
    if (j <= prevIdx) j = idx;
    prevIdx = Math.max(prevIdx, j);
    return {
      type: typ, idx: j, date: dates[j], value: raw[j],
      pivotDate: dates[j],
      confirmedIdx: p.confirmIdx,
      confirmedAt: p.confirmIdx != null && dates[p.confirmIdx] ? dates[p.confirmIdx] : null,
      confirmationBars: p.confirmIdx != null ? p.confirmIdx - j : null,
      status: p.confirmIdx != null ? "confirmed" : "provisional",
      provisional: p.confirmIdx == null,
      ma_offset: j - p.maIdx,
      maIdx: p.maIdx
    };
  });
}

/* ---------------- 指标计算 ---------------- */
/* 默认只使用「已完成」的日 K 计算指标（P1-1）：bars 上 complete===false 的尾部不参与。
 * opts.completeOnly === false 时把最后一根也当已完成（盘中观察模式）。 */
function effectiveCount(cl, opts) {
  var n = cl.length;
  if (opts && opts.completeOnly === false) return n;
  var u = n;
  while (u > 0 && cl[u - 1].complete === false) u--;
  return u > 0 ? u : n;
}
function meanLast(arr, k) {
  if (!arr.length) return null;
  var s = arr.slice(-k);
  if (s.length < Math.min(k, arr.length)) return null;
  return s.reduce(function (a, b) { return a + b; }, 0) / s.length;
}

function etfCalc(row, opts) {
  opts = opts || {};
  var cl = row.cl, n = cl.length;
  if (!n) return null;
  var u = effectiveCount(cl, opts);                 // 指标用已完成段
  var c = cl.map(function (x) { return x.c; });
  var a = cl.map(function (x) { return x.a; });
  var cs = c.slice(0, u), as = a.slice(0, u);
  var pxSig = cs[u - 1], pxLast = c[n - 1];

  var V = pctRank(cs, pxSig);
  var r20 = [];
  for (var i = 20; i < u; i++) r20.push(cs[i] / cs[i - 20] - 1);
  var S = r20.length ? pctRank(r20, cs[u - 1] / cs[u - 21] - 1) : null;
  var ma = [];
  for (i = 19; i < u; i++) { var s = 0; for (var k = i - 19; k <= i; k++) s += as[k]; ma.push(s / 20); }
  var M = ma.length ? pctRank(ma, ma[ma.length - 1]) : null;
  var T = (V == null || S == null || M == null) ? null : 0.5 * V + 0.3 * S + 0.2 * M;

  var lo = Infinity, hi = -Infinity;
  cs.forEach(function (x) { if (x < lo) lo = x; if (x > hi) hi = x; });
  var D = (pxSig / lo - 1) * 100;
  var y1 = (pxSig / cs[0] - 1) * 100;
  var ma5 = meanLast(cs, 5);
  var ma20 = u >= 20 ? meanLast(cs, 20) : null;
  var ma60 = u >= 60 ? meanLast(cs, 60) : null;
  var ma120 = u >= 120 ? meanLast(cs, 120) : null;
  var ma250 = u >= 250 ? meanLast(cs, 250) : null;
  var cur = n > 1 ? (c[n - 1] / c[n - 2] - 1) * 100 : null;
  var pv = detectPivots(cl.map(function (x) { return x.d; }), c, 0.10);
  var z = T == null ? { k: "r", name: "数据不足", act: "—", color: "#888" } : zoneOf(T);
  var act = z.act, cls = z.k;
  if (D > 25 && (z.k === "d" || z.k === "b")) act = "便宜但已离底 · 等回调";
  var rets = [];
  for (i = Math.max(1, u - 61); i < u; i++) rets.push(cs[i] / cs[i - 1] - 1);
  var vol = rets.length > 2 ? stdev(rets) * Math.sqrt(252) : null;
  var pk = cs[Math.max(0, u - 250)], dd = 0;
  for (i = Math.max(0, u - 250); i < u; i++) { if (cs[i] > pk) pk = cs[i]; dd = Math.max(dd, 1 - cs[i] / pk); }
  var rs = rsiCalc(cl);
  var amtEstimated = cl.some(function (x) { return x.aEst === true; });

  var res = {
    code: row.code, name: row.name, ind: row.ind, kind: row.kind, social: row.social,
    cl: cl, px: pxLast, pxSig: pxSig, sigDate: cl[u - 1].d, sigN: u,
    V: V, S: S, M: M, T: T,
    lo: lo, hi: hi, D: D, y1: y1,
    ma5: ma5, ma20: ma20, ma60: ma60, ma120: ma120, ma250: ma250,
    cur: cur, pv: pv, z: z, amt20: ma.length ? ma[ma.length - 1] / 1e8 : null,
    act: act, zcls: cls, vol: vol, dd: dd,
    amtEstimated: amtEstimated,
    R: rs.R, MRSI: rs.M, rsiV: rs.R[u - 1], rsiM: rs.M[u - 1],
    dataQuality: { amountEstimated: amtEstimated, completeOnly: (opts.completeOnly !== false) }
  };
  res.rsiSig = rsiSignal(res, opts);
  return res;
}

/* 好公司分：四因子量化（MAX 100），不再包含人工 social：
 *   股息率 24 · 便宜 18 · 稳健 34 · 趋势 24
 * 缺失值按「未知」→ 该项不给分并记录 missing，不当作 0 分参与其余项解释。 */
function blueScore(r, dps) {
  r.dps = (dps == null) ? null : dps;
  r.yield = (r.dps != null && r.dps > 0 && r.px > 0) ? r.dps / r.px * 100 : null;
  var volS = isNum(r.vol) ? clamp01((0.55 - r.vol) / 0.40) : null;
  var ddS = isNum(r.dd) ? clamp01((0.55 - r.dd) / 0.45) : null;
  var cheap = isNum(r.T) ? clamp01((100 - r.T) / 100) : null;
  var yldS = r.yield == null ? null : clamp01((r.yield - 2) / 4);
  var trend = 0, trendN = 0;
  if (isNum(r.ma250)) { trendN++; if (r.px > r.ma250) trend += 1; }
  if (isNum(r.ma120)) { trendN++; if (r.px > r.ma120) trend += 1; }
  if (isNum(r.y1)) { trendN++; if (r.y1 > 0) trend += 1; }
  trend = trendN ? trend / trendN : null;
  var parts = {
    div: yldS == null ? null : yldS * 24,
    cheap: cheap == null ? null : cheap * 18,
    stab: (volS == null || ddS == null) ? null : (0.6 * volS + 0.4 * ddS) * 34,
    trend: trend == null ? null : trend * 24
  };
  var missing = [];
  if (parts.div == null) missing.push("股息率缺失");
  if (parts.cheap == null) missing.push("价格温度缺失");
  if (parts.stab == null) missing.push("波动/回撤缺失");
  if (parts.trend == null) missing.push("均线数据不足");
  r.scoreParts = parts;
  r.scoreMissing = missing;
  r.score = (parts.div || 0) + (parts.cheap || 0) + (parts.stab || 0) + (parts.trend || 0);
  r.trend = trend;
  return r;
}

/* 月度定投份数（法则二）：股息率、10Y 国债任一缺失/过期 → 不算份数（null），绝不用默认值或 0 顶替。 */
function monthShares(r, cn10y) {
  if (r.yield == null) return { n: null, base: null, add: null, unknown: true, why: "股息率缺失" };
  if (!isNum(cn10y)) return { n: null, base: null, add: null, unknown: true, why: "10 年期国债收益率未设置或已过期" };
  var S = r.yield - cn10y;
  var base = S >= 4 ? 2 : S >= 3 ? 1.5 : S >= 2 ? 1 : S >= 1 ? 0.75 : 0.5;
  var hi60 = Math.max.apply(null, r.cl.slice(-60).map(function (x) { return x.c; }));
  var add = (r.px < r.ma60 || (hi60 - r.px) / hi60 >= 0.05) ? 1 : 0;
  return { n: base + add, base: base, add: add, unknown: false, why: "" };
}
function sellPlan(r) {
  if (r.T == null || r.T <= 65 || r.V == null || r.V >= 90) {
    if (r.T == null || r.T <= 65) return null;
  }
  var p = r.T > 85 ? 40 : r.T > 75 ? 30 : 20;
  if (r.V >= 95) p += 10;
  if (r.px < r.ma60) p += 10;
  return Math.min(p, 60);
}
function pivInfo(cl) {
  var c = cl.map(function (x) { return x.c; }), n = c.length, hi = -Infinity, hiI = 0, lo = Infinity, loI = 0;
  c.forEach(function (v, i) { if (v > hi) { hi = v; hiI = i; } if (v < lo) { lo = v; loI = i; } });
  return {
    hiV: hi, hiD: cl[hiI].d, hiNew: hiI === n - 1, hiAge: n - 1 - hiI,
    loV: lo, loD: cl[loI].d, loNew: loI === n - 1, loAge: n - 1 - loI
  };
}
/* 本月好价：用「上周五为止」的结构位，一周才动一次 */
function monthPrice(r) {
  var cl = r.cl, n = cl.length;
  var end = Math.max(10, n - 5);
  var seg = cl.slice(Math.max(0, end - 20), end);
  var lo20 = Math.min.apply(null, seg.map(function (x) { return x.l == null ? x.c : x.l; }));
  var hi20 = Math.max.apply(null, seg.map(function (x) { return x.h == null ? x.c : x.h; }));
  var maA = seg.reduce(function (s, x) { return s + x.c; }, 0) / seg.length;
  var buy = clamp(Math.max(r.ma60, lo20 * 1.02), r.px * 0.92, r.px * 0.995);
  var sell = clamp(Math.min(hi20 * 1.005, maA * 1.10), r.px * 1.015, r.px * 1.08);
  return { buy: buy, sell: sell, buyPct: (buy / r.px - 1) * 100, sellPct: (sell / r.px - 1) * 100 };
}

/* ---------------- RSI(11) · Wilder 口径 ---------------- */
function calcRSI(closes, period) {
  period = period || 11;
  var n = closes.length, out = new Array(n).fill(null);
  if (!closes || n <= period) return out;
  var g = 0, l = 0, i;
  for (i = 1; i <= period; i++) {
    var df = closes[i] - closes[i - 1];
    if (df > 0) g += df; else l += -df;
  }
  var ag = g / period, al = l / period;
  var f = function (gg, ll) {
    if (gg === 0 && ll === 0) return 50;
    if (ll === 0) return 100;
    var rs = gg / ll;
    return 100 - 100 / (1 + rs);
  };
  out[period] = f(ag, al);
  for (i = period + 1; i < n; i++) {
    var d = closes[i] - closes[i - 1];
    var gn = d > 0 ? d : 0, ls = d < 0 ? -d : 0;
    ag = (ag * (period - 1) + gn) / period;
    al = (al * (period - 1) + ls) / period;
    out[i] = f(ag, al);
  }
  return out;
}
function rsiCalc(cl) {
  var c = cl.map(function (x) { return x.c; });
  var R = calcRSI(c, 11);
  var M = new Array(R.length).fill(null);
  var q = [], s = 0;
  for (var i = 0; i < R.length; i++) {
    if (R[i] == null) continue;
    q.push(R[i]); s += R[i];
    if (q.length > 5) s -= q.shift();
    if (q.length === 5) M[i] = s / 5;
  }
  return { R: R, M: M };
}

/* 可关闭的信号类型（localStorage: mob_sigoff） */
function rsiDisabledFlags() {
  var o = qsGet("mob_sigoff"); return (o && typeof o === "object") ? o : {};
}
function rsiSignal(r, opts) {
  opts = opts || {};
  var off = opts.disabled || rsiDisabledFlags();
  var c = r.cl, n = c.length;
  var at = (opts.at != null) ? opts.at : (isNum(r.sigN) ? r.sigN - 1 : n - 1);
  if (at < 0 || !r.R || r.R[at] == null) {
    return { tag: "NA", label: "数据不足", cls: "watch", why: "完成日 K 不足 12 根，无法计算 RSI(11)", code: "NA" };
  }
  var v = r.R[at];
  var m = (r.MRSI || r.M && r.M[at] != null) ? (r.MRSI ? r.MRSI[at] : r.M[at]) : v;
  var prev = at > 0 ? r.R[at - 1] : null;
  var rising = prev != null && v > prev;
  var pv = (r.pv || []).filter(function (p) { return p.status === "confirmed" && p.confirmedIdx != null && p.confirmedIdx <= at && p.idx <= at; });
  var lows = [], highs = [];
  pv.forEach(function (p) { (p.type === "L" ? lows : highs).push(p); });
  var bot = false, top = false;
  var a = lows[lows.length - 2], b = lows[lows.length - 1];
  if (a && b) {
    var ra = r.R[a.idx], rb = r.R[b.idx];
    if (ra != null && rb != null && c[b.idx].c < c[a.idx].c && rb > ra + 4) bot = true;
  }
  var a2 = highs[highs.length - 2], b2 = highs[highs.length - 1];
  if (a2 && b2) {
    var ra2 = r.R[a2.idx], rb2 = r.R[b2.idx];
    if (ra2 != null && rb2 != null && c[b2.idx].c > c[a2.idx].c && rb2 < ra2 - 4) top = true;
  }
  var vol5 = 0, vol20 = 0, k;
  for (k = Math.max(0, at - 4); k <= at; k++) vol5 += c[k].a || 0;
  for (k = Math.max(0, at - 19); k <= at; k++) vol20 += c[k].a || 0;
  vol5 /= 5; vol20 /= 20;
  var shrink = vol20 > 0 && vol5 < vol20 * 0.85;

  /* 均线缺失显式判断：ma20/ma60 任一缺失 → 回踩分支不参与，并在说明中标出 */
  var hasMa20 = isNum(r.ma20), hasMa60 = isNum(r.ma60);
  var nearSup = hasMa20 || hasMa60
    ? ((hasMa20 && r.px <= r.ma20 * 1.03) || (hasMa60 && r.px <= r.ma60 * 1.06))
    : null;
  var maUp = (hasMa20 && r.px > r.ma20 && c[at].c > c[Math.max(0, at - 5)].c);

  var base = { asOf: c[at].d, at: at, rsi: v, rsiMa5: m, ma20: hasMa20 ? r.ma20 : null, ma60: hasMa60 ? r.ma60 : null };
  function out(code, label, cls, why, strong) {
    return {
      code: code, tag: code, label: label, cls: cls, why: why, strong: !!strong,
      asOf: base.asOf, triggerFactors: [code, "RSI=" + v.toFixed(1), prev != null ? "前值=" + prev.toFixed(1) : ""].filter(Boolean),
      invalid: code.indexOf("B") === 0 ? "RSI 跌回 30 下方并无拐头、或收盘跌破近期低点即失效" : "RSI 回到 50 上方/价格再创新高时失效",
      dataQuality: { ma20: hasMa20 ? "ok" : "missing", ma60: hasMa60 ? "ok" : "missing" }
    };
  }
  if (bot && rising && !off.B2) return out("B2", "底背离 · 关注", "buy", "价格新低但 RSI 抬高，且 RSI 拐头" + (shrink ? "，量能收缩" : "") + (nearSup ? "，贴近均线支撑" : ""), true);
  if (bot && rising && off.B2) return out("B2", "底背离 · 已关闭提示", "watch", "信号类型 B2 已在设置中关闭");
  if (top && v < m && !off.S1) return out("S1", "顶背离 · 警惕", "sell", "价格创新高但 RSI 走低，动能衰竭");
  if (v < 30 && rising && !off.B1) return out("B1", "超卖拐头 · 观察", "watch", "RSI(11) < 30 且已拐头，等放量确认");
  if (v < 30 && !off.B1) return out("B1", "超卖 · 等止跌", "watch", "RSI(11) < 30，仍在下跌，不宜抢");
  if (v > 78 && !off.S2) return out("S2", "情绪过热", "sell", "RSI(11) > 78，追高风险大");
  if (maUp && v >= 40 && v <= 48 && rising && !off.PB) {
    if (nearSup == null) return out("PB", "数据不足 · 缺均线", "watch", "缺少 MA20/MA60，回踩信号不可用");
    return out("PB", "强势回踩 · 观察", "buy", "站上 MA20 后回踩 40–48 区并拐头" + (nearSup ? "，贴近支撑" : ""));
  }
  if (!hasMa20 || !hasMa60) {
    if (v >= 40 && v <= 48 && rising) return out("PB", "数据不足 · 缺均线", "watch", "缺少 " + (!hasMa20 ? "MA20" : "MA60") + "，回踩信号不可用");
  }
  return null;
}

/* ---------------- 导出（Node 测试用） ---------------- */
if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    ENGINE_VER: ENGINE_VER, NORMALIZER_VERSION: NORMALIZER_VERSION,
    fmt: fmt, sg: sg, clamp: clamp, clamp01: clamp01, stdev: stdev, pctAB: pctAB,
    shParts: shParts, ymd: ymd, buildCalendar: buildCalendar, isTradingDay: isTradingDay,
    marketStateOf: marketStateOf, marketOpen: marketOpen, barComplete: barComplete,
    CAL: CAL,
    ETFS: ETFS, ETF_ZONES: ETF_ZONES, BANKS: BANKS, DIVS: DIVS, DPS: DPS, BLUE: BLUE,
    zoneOf: zoneOf, etfSec: etfSec, pctRank: pctRank,
    getCn10y: getCn10y, getMany: getMany, getDps: getDps,
    validBar: validBar, normalizeBars: normalizeBars, parseEmKline: parseEmKline, parseTxKline: parseTxKline, parseSinaKline: parseSinaKline,
    causalMA: causalMA, zigzagCausal: zigzagCausal, detectPivots: detectPivots,
    etfCalc: etfCalc, blueScore: blueScore, monthShares: monthShares, sellPlan: sellPlan,
    pivInfo: pivInfo, monthPrice: monthPrice,
    calcRSI: calcRSI, rsiCalc: rsiCalc, rsiSignal: rsiSignal
  };
}
