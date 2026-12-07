#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Append the latest A-share close into the embedded dataset of index.html.

The page ships with a baked-in history.  This script refreshes that history in
the cloud (GitHub Actions) so the browser has less work to do:

  1. read index.html, pull out the JSON object after ``const D = ``
  2. ask Eastmoney for the latest quotes (SSE / SZSE turnover, 588000, 512800)
     and for the Beijing Stock Exchange turnover (sum of all 920xxx names)
  3. append (or overwrite) the last bar, recompute MA20 and every pivot
  4. write index.html back

Everything is standard library only, so the workflow needs no pip install.
"""

import json
import os
import statistics
import sys
import time
import urllib.request
from datetime import datetime, timedelta, timezone

CST = timezone(timedelta(hours=8))
HERE = os.path.dirname(os.path.abspath(__file__))
HTML = os.path.join(HERE, "data.js")
UA = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                  "(KHTML, like Gecko) Chrome/124.0 Safari/537.36",
    "Referer": "https://quote.eastmoney.com/",
}


# ---------------------------------------------------------------- helpers
# 东财有几个等价的镜像域名。GitHub 的 runner 在 Azure 上，偶尔会被掐连接，
# 换一个 host 通常就通了 —— 所以失败时不放弃，先轮换域名再退避重试。
HOSTS = ["push2.eastmoney.com", "82.push2.eastmoney.com", "push2delay.eastmoney.com"]
# push2his 实测有数字前缀的镜像（1./7./33.）与主域等价，轮换着试能绕过偶发的掐连接。
HIS_HOSTS = ["push2his.eastmoney.com", "1.push2his.eastmoney.com",
             "7.push2his.eastmoney.com", "33.push2his.eastmoney.com"]


def _swap_host(url, attempt):
    """轮换等价域名：push2 家族换 push2 镜像，push2his 换数字前缀镜像。"""
    hosts = HIS_HOSTS if "push2his" in url else HOSTS
    return url.replace("https://" + url.split("//")[1].split("/")[0] + "/",
                       "https://" + hosts[attempt % len(hosts)] + "/")


def fetch_json(url, tries=6, wait=3):
    last = None
    for attempt in range(tries):
        target = url if attempt == 0 else _swap_host(url, attempt)
        try:
            req = urllib.request.Request(target, headers=UA)
            with urllib.request.urlopen(req, timeout=25) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except Exception as exc:  # noqa: BLE001 - retry on anything network-ish
            last = exc
            if attempt + 1 < tries:
                time.sleep(wait * (attempt + 1))
    raise RuntimeError(f"GET failed: {url} ({last})")


def r2(x):
    return None if x is None else round(float(x) + 0.0, 2)


def r3(x):
    return None if x is None else round(float(x) + 0.0, 3)


def pct(a, b):
    if a is None or b in (None, 0):
        return None
    return (a / b - 1.0) * 100.0


# ---------------------------------------------------------------- quotes
def fetch_quotes():
    url = ("https://push2.eastmoney.com/api/qt/ulist.np/get"
           "?secids=1.000001,0.399106,1.588000,1.512800"
           "&fields=f2,f3,f6,f12,f14,f124&fltt=2&invt=2")
    data = fetch_json(url, tries=3, wait=2).get("data") or {}
    rows = data.get("diff") or []
    if isinstance(rows, dict):
        rows = list(rows.values())
    out = {}
    for row in rows:
        code = str(row.get("f12"))
        out[code] = row
    need = ["000001", "399106", "588000", "512800"]
    missing = [c for c in need if c not in out]
    if missing:
        raise RuntimeError(f"quote payload missing {missing}: {rows}")
    return out


def fetch_today_from_kline(bar_date):
    """Realtime quote API is the primary source; when it is unreachable fall back to
    the daily-kline endpoint (different host, carries the same turnover figures)."""
    beg = (datetime.strptime(bar_date, "%Y-%m-%d") - timedelta(days=12)).strftime("%Y%m%d")
    end = bar_date.replace("-", "")
    idx = fetch_kline("1.000001", beg, end, tries=3, wait=2)
    szx = fetch_kline("0.399106", beg, end, tries=3, wait=2)
    kc = fetch_kline("1.588000", beg, end, tries=3, wait=2)
    bk = fetch_kline("1.512800", beg, end, tries=3, wait=2)
    if not idx or idx[-1]["date"] != bar_date:
        raise RuntimeError(f"kline has no bar for {bar_date}")
    row = idx[-1]
    sz_row = next((r for r in reversed(szx) if r["date"] == bar_date), None)
    kc_row = next((r for r in reversed(kc) if r["date"] == bar_date), None)
    bk_row = next((r for r in reversed(bk) if r["date"] == bar_date), None)
    if sz_row is None or kc_row is None or bk_row is None:
        raise RuntimeError(f"kline missing companion bars for {bar_date}")
    return {
        "000001": {"f6": row["amount"], "f2": row["close"]},
        "399106": {"f6": sz_row["amount"], "f2": sz_row["close"]},
        "588000": {"f2": kc_row["close"], "f3": None},
        "512800": {"f2": bk_row["close"], "f3": None},
        "_close_only": {kc_row["date"], bk_row["date"]},
    }


def fetch_bse():
    """Sum today's turnover (yuan) of every Beijing Stock Exchange listing.
    北交所只是『沪+深』之外的第三块，占比通常 1% 上下。拿不到时不要让整个任务挂掉，
    先返回 None，由调用方按 (沪+深) 的日周转比例估一个，并在日志里留痕。"""
    total, count = 0.0, 0
    try:
        for page in range(1, 6):
            url = ("https://push2.eastmoney.com/api/qt/clist/get"
                   f"?pn={page}&pz=100&po=1&np=1&fltt=2&invt=2&fid=f3"
                   "&fs=m:0+t:81+s:2048&fields=f12,f6")
            data = fetch_json(url, tries=4).get("data") or {}
            rows = data.get("diff") or []
            if isinstance(rows, dict):
                rows = list(rows.values())
            if not rows:
                break
            for row in rows:
                code = str(row.get("f12") or "")
                if not code.startswith("920"):
                    continue
                try:
                    amount = float(row.get("f6"))
                except (TypeError, ValueError):
                    continue  # suspended names come back as "-"
                total += amount
                count += 1
            if len(rows) < 100:
                break
            time.sleep(0.4)
    except Exception as exc:  # noqa: BLE001
        print(f"  ! BSE list unavailable ({exc}); will estimate instead", flush=True)
        return None, 0
    if count == 0:
        print("  ! BSE list returned no rows; will estimate instead", flush=True)
        return None, 0
    return total, count


def fetch_kline(secid, beg, end, tries=5, wait=4):
    """Daily bars in yuan; used only to heal a gap when the job skipped days."""
    url = ("https://push2his.eastmoney.com/api/qt/stock/kline/get"
           f"?secid={secid}&fields1=f1,f2,f3,f4,f5,f6"
           "&fields2=f51,f52,f53,f54,f55,f56,f57&klt=101&fqt=1"
           f"&beg={beg}&end={end}")
    data = fetch_json(url, tries=tries, wait=wait).get("data") or {}
    rows = []
    for line in data.get("klines") or []:
        p = line.split(",")
        if len(p) < 7:
            continue
        rows.append({
            "date": p[0],
            "close": float(p[2]),
            "amount": float(p[6]),
        })
    if not rows:
        raise RuntimeError(f"empty kline for {secid}")
    return rows


# ---------------------------------------------------------------- pivots
def zigzag(values, threshold):
    n = len(values)
    if n < 2:
        return []
    pivots = []
    ext_i, ext, direction = 0, values[0], 0
    for i in range(1, n):
        v = values[i]
        if direction == 0:
            if v >= ext * (1.0 + threshold):
                direction = 1
                pivots.append(("L", ext_i))
                ext_i, ext = i, v
            elif v <= ext * (1.0 - threshold):
                direction = -1
                pivots.append(("H", ext_i))
                ext_i, ext = i, v
            elif v > ext:
                ext_i, ext = i, v
        elif direction == 1:
            if v > ext:
                ext_i, ext = i, v
            elif v <= ext * (1.0 - threshold):
                pivots.append(("H", ext_i))
                direction = -1
                ext_i, ext = i, v
        else:
            if v < ext:
                ext_i, ext = i, v
            elif v >= ext * (1.0 + threshold):
                pivots.append(("L", ext_i))
                direction = 1
                ext_i, ext = i, v
    pivots.append(("H" if direction == 1 else "L", ext_i))
    return pivots


def snap_to_raw(values, pivots, window=7):
    n = len(values)
    out = []
    for typ, i in pivots:
        lo = max(0, i - window)
        hi = min(n - 1, i + window)
        if typ == "H":
            j = max(range(lo, hi + 1), key=lambda k: values[k])
        else:
            j = min(range(lo, hi + 1), key=lambda k: values[k])
        out.append((typ, j, i - j))
    for k in range(1, len(out)):
        if out[k][1] <= out[k - 1][1]:
            typ, _, _off = out[k]
            out[k] = (typ, pivots[k][1], 0)
    return out


def detect_pivots(dates, raw, threshold):
    ma5 = []
    for i in range(len(raw)):
        lo = max(0, i - 2)
        hi = min(len(raw), i + 3)
        ma5.append(sum(raw[lo:hi]) / (hi - lo))
    pivots = snap_to_raw(raw, zigzag(ma5, threshold))
    result = []
    for k, (typ, idx, off) in enumerate(pivots):
        result.append({
            "type": typ,
            "idx": idx,
            "date": dates[idx],
            "value": raw[idx],
            "provisional": k == len(pivots) - 1,
            "ma_offset": off,
        })
    return result


def nearest_match(p, candidates):
    same = [x for x in candidates
            if x["type"] == p["type"] and abs(x["idx"] - p["idx"]) <= 20]
    if not same:
        return None
    return min(same, key=lambda x: (abs(x["idx"] - p["idx"]), x["idx"]))


def _first_idx(arr):
    for i, v in enumerate(arr):
        if v is not None:
            return i
    return None


def _detect(dates, prices, threshold):
    """ETF 在上市前是 None：只在有效区间找拐点，再把 idx 偏移回全局坐标。"""
    off = _first_idx(prices)
    if off is None:
        return []
    if off == 0:
        return detect_pivots(dates, prices, threshold)
    found = detect_pivots(dates[off:], prices[off:], threshold)
    for p in found:
        p["idx"] = p["idx"] + off
    return found


def rebuild_pivots(dates, total, kc_price, bank_price):
    n = len(dates)
    turnover = detect_pivots(dates, total, 0.40)
    kc_pivots = _detect(dates, kc_price, 0.10)
    bank_pivots = _detect(dates, bank_price, 0.08)

    for p in turnover:
        p["chg20_before"] = pct(total[p["idx"]], total[p["idx"] - 20]) if p["idx"] >= 20 else None
        p["chg20_after"] = pct(total[p["idx"] + 20], total[p["idx"]]) if p["idx"] + 20 < n else None
        p["kc_fwd20"] = pct(kc_price[p["idx"] + 20], kc_price[p["idx"]]) if p["idx"] + 20 < n else None
        p["bank_fwd20"] = pct(bank_price[p["idx"] + 20], bank_price[p["idx"]]) if p["idx"] + 20 < n else None
        for key, pivots, prices in (("kc", kc_pivots, kc_price), ("bank", bank_pivots, bank_price)):
            m = nearest_match(p, pivots)
            if m:
                lag = m["idx"] - p["idx"]
                if lag == 0:
                    cls, desc = "同步", "同日"
                elif abs(lag) <= 5:
                    cls = "同步"
                    desc = ("量能领先" if lag > 0 else "ETF领先") + f" {abs(lag)} 日"
                else:
                    cls = "领先/滞后"
                    desc = ("量能领先" if lag > 0 else "ETF领先") + f" {abs(lag)} 日"
                p[key] = {
                    "date": m["date"], "idx": m["idx"], "lag": lag,
                    "value": prices[m["idx"]], "cls": cls, "desc": desc,
                }
            else:
                p[key] = None
    return turnover, kc_pivots, bank_pivots


def rebuild_meta(D, total, bse):
    n = len(D["dates"])
    pivots = D["pivots"]
    kc_matches = [p for p in pivots if p.get("kc")]
    bank_matches = [p for p in pivots if p.get("bank")]
    kc_lags = [abs(p["kc"]["lag"]) for p in kc_matches]
    bank_lags = [abs(p["bank"]["lag"]) for p in bank_matches]
    max_i = max(range(n), key=lambda i: total[i])
    min_i = min(range(n), key=lambda i: total[i])
    meta = D["meta"]
    meta.update({
        "days": n,
        "start": D["dates"][0],
        "end": D["dates"][-1],
        "mean": statistics.mean(total),
        "median": statistics.median(total),
        "max": total[max_i],
        "max_date": D["dates"][max_i],
        "min": total[min_i],
        "min_date": D["dates"][min_i],
        "today": total[-1],
        "today_prev": total[-2],
        "today_chg": pct(total[-1], total[-2]),
        "pivot_count": len(pivots),
        "kc_pivot_count": len(D["kc_pivots"]),
        "bank_pivot_count": len(D["bank_pivots"]),
        "kc_match_count": len(kc_matches),
        "bank_match_count": len(bank_matches),
        "kc_median_lag": statistics.median(kc_lags) if kc_lags else None,
        "bank_median_lag": statistics.median(bank_lags) if bank_lags else None,
        "kc_start": D["kc"][0],
        "kc_end": D["kc"][-1],
        "kc_return": pct(D["kc"][-1], D["kc"][0]),
        "bank_start": D["bank"][0],
        "bank_end": D["bank"][-1],
        "bank_return": pct(D["bank"][-1], D["bank"][0]),
        "bse_today": bse[-1],
    })
    meta.pop("user_today", None)
    meta.pop("user_diff", None)
    meta.pop("user_diff_pct", None)
    return meta


def recompute_ma20(total):
    out = []
    for i in range(len(total)):
        lo = max(0, i - 19)
        out.append(sum(total[lo:i + 1]) / (i + 1 - lo))
    return out


# ---------------------------------------------------------------- main
def load_page():
    with open(HTML, encoding="utf-8") as f:
        html = f.read()
    marker = "window.__D="
    pos = html.index(marker) + len(marker)
    obj, end = json.JSONDecoder().raw_decode(html, pos)
    return html, pos, end, obj


def save_page(html, pos, end, D):
    blob = json.dumps(D, ensure_ascii=False, separators=(",", ":"))
    with open(HTML, "w", encoding="utf-8", newline="") as f:
        f.write(html[:pos] + blob + html[end:])
    bump_version()


def bump_version():
    """data.js 变了就让外壳里的 ?v= 跟着变，别让浏览器/CDN 拿到旧数据。"""
    import hashlib
    import re

    shell = os.path.join(HERE, "index.html")
    try:
        with open(HTML, "rb") as f:
            ver = hashlib.md5(f.read()).hexdigest()[:10]
        with open(shell, encoding="utf-8") as f:
            doc = f.read()
        new = re.sub(r'\("[0-9a-f]{10}"\)', f'("{ver}")', doc, count=1)
        if new != doc:
            with open(shell, "w", encoding="utf-8", newline="") as f:
                f.write(new)
    except FileNotFoundError:
        pass


def _base(D, key, start_key):
    """归一化基准：优先用 baked 的 Base 字段，回退到首个非空收盘价。"""
    b = D.get("kcBase" if key == "kc" else "bankBase")
    if b:
        return float(b)
    for v in D[key]:
        if v is not None:
            return float(v)
    raise SystemExit(f"no price data for {key}")


def BASE_KC(D):
    return _base(D, "kc", "kcStart")


def BASE_BK(D):
    return _base(D, "bank", "bankStart")


def add_bar(D, date, sh, sz, bse, kc_close, kc_pct, bank_close, bank_pct):
    D["dates"].append(date)
    D["sh"].append(r2(sh))
    D["sz"].append(r2(sz))
    D["bse"].append(r2(bse))
    D["total"].append(r2(sh + sz + bse))
    D["kc"].append(r3(kc_close))
    D["bank"].append(r3(bank_close))
    D["kc_pct"].append(r2(kc_pct))
    D["bank_pct"].append(r2(bank_pct))
    D["kc_norm"].append(r2(kc_close / BASE_KC(D) * 100.0))
    D["bank_norm"].append(r2(bank_close / BASE_BK(D) * 100.0))


def overwrite_last(D, sh, sz, bse, kc_close, kc_pct, bank_close, bank_pct):
    D["sh"][-1] = r2(sh)
    D["sz"][-1] = r2(sz)
    D["bse"][-1] = r2(bse)
    D["total"][-1] = r2(sh + sz + bse)
    D["kc"][-1] = r3(kc_close)
    D["bank"][-1] = r3(bank_close)
    D["kc_pct"][-1] = r2(kc_pct)
    D["bank_pct"][-1] = r2(bank_pct)
    D["kc_norm"][-1] = r2(kc_close / BASE_KC(D) * 100.0)
    D["bank_norm"][-1] = r2(bank_close / BASE_BK(D) * 100.0)


def main():
    force_date = os.environ.get("FORCE_DATE")
    html, pos, end, D = load_page()
    last = D["dates"][-1]

    # 主源：实时报价。挂了就退到日线接口（另一台主机），再挂就安静收工。
    quoted = False
    quotes = None
    try:
        quotes = fetch_quotes()
        quoted = True
    except Exception as exc:  # noqa: BLE001
        print(f"  ! quote API unavailable ({exc})")

    if quoted:
        stamp = int(quotes["000001"].get("f124") or 0)
        if force_date:
            bar_date = force_date
        elif stamp:
            bar_date = datetime.fromtimestamp(stamp, CST).strftime("%Y-%m-%d")
        else:
            bar_date = datetime.now(CST).strftime("%Y-%m-%d")
    else:
        bar_date = force_date or datetime.now(CST).strftime("%Y-%m-%d")
        try:
            quotes = fetch_today_from_kline(bar_date)
            print(f"  ~ fell back to daily-kline source for {bar_date}")
        except Exception as exc:  # noqa: BLE001
            print(f"  ! kline fallback also failed ({exc}); nothing to do today")
            return 0

    if bar_date < last:
        print(f"quote date {bar_date} is older than baseline {last}; nothing to do")
        return 0
    if bar_date == last and not force_date:
        print(f"baseline already ends at {last}; refreshing the last bar only")

    try:
        sh = float(quotes["000001"]["f6"]) / 1e8
        sz = float(quotes["399106"]["f6"]) / 1e8
    except (KeyError, TypeError, ValueError) as exc:
        print(f"  ! turnover fields unusable ({exc}); nothing to do today")
        return 0

    bse_raw, bse_count = fetch_bse()
    if bse_raw is None:
        # 用上一交易日的北交所成交额，按 (沪+深) 当日的比例缩放估一个
        prev_hi = (D["sh"][-1] + D["sz"][-1]) if D["sh"] else 0
        bse = D["bse"][-1] * ((sh + sz) / prev_hi) if prev_hi else D["bse"][-1]
        print(f"  ~ BSE estimated at {bse:.2f} 亿 (no list available)")
    else:
        bse = bse_raw / 1e8

    try:
        kc_close = float(quotes["588000"]["f2"])
        bank_close = float(quotes["512800"]["f2"])
        kc_pct = quotes["588000"].get("f3")
        bank_pct = quotes["512800"].get("f3")
        kc_pct = float(kc_pct) if kc_pct not in (None, "-", "") else (kc_close / float(D["kc"][-1]) - 1) * 100
        bank_pct = float(bank_pct) if bank_pct not in (None, "-", "") else (bank_close / float(D["bank"][-1]) - 1) * 100
    except (KeyError, TypeError, ValueError) as exc:
        print(f"  ! ETF price fields unusable ({exc}); nothing to do today")
        return 0
    print(f"{bar_date}: sh={sh:.2f} sz={sz:.2f} bse={bse:.2f} kc={kc_close} bank={bank_close}")

    filled = 0
    sh_map = {}
    if bar_date > last:
        # heal a gap by pulling daily bars, then append today's quote
        try:
            lookback = (datetime.strptime(bar_date, "%Y-%m-%d") - timedelta(days=20)).strftime("%Y%m%d")
            kl_sh = fetch_kline("1.000001", lookback, bar_date.replace("-", ""), tries=8, wait=3)
            kl_sz = fetch_kline("0.399106", lookback, bar_date.replace("-", ""), tries=8, wait=3)
            kl_kc = fetch_kline("1.588000", lookback, bar_date.replace("-", ""), tries=8, wait=3)
            kl_bank = fetch_kline("1.512800", lookback, bar_date.replace("-", ""), tries=8, wait=3)
            sh_map = {r["date"]: r["amount"] for r in kl_sh}
            sz_map = {r["date"]: r["amount"] for r in kl_sz}
            kc_map = {r["date"]: r["close"] for r in kl_kc}
            bank_map = {r["date"]: r["close"] for r in kl_bank}
            for d in sorted(sh_map):
                if d <= last or d >= bar_date:
                    continue
                prev_total = D["total"][-1]
                hi = (sh_map[d] + sz_map[d]) / 1e8
                prev_hi = (D["sh"][-1] + D["sz"][-1])
                ratio = (hi / prev_hi) if prev_hi else 1.0
                bse_est = D["bse"][-1] * ratio
                kc_p = kc_map[d] / 1e8 if kc_map[d] > 1e6 else kc_map[d]
                bank_p = bank_map[d] / 1e8 if bank_map[d] > 1e6 else bank_map[d]
                kc_prev = D["kc"][-1]
                bank_prev = D["bank"][-1]
                add_bar(D, d, sh_map[d] / 1e8, sz_map[d] / 1e8, bse_est,
                        kc_p, (kc_p / kc_prev - 1) * 100,
                        bank_p, (bank_p / bank_prev - 1) * 100)
                filled += 1
                _ = prev_total
        except Exception as exc:  # noqa: BLE001 - gap healing is best effort
            print(f"gap heal skipped: {exc}")
        # 基准日和今天之间如果还隔着交易日而日线补不回来，就宁可今天不写，
        # 也不要给时间序列插一个洞（页面自己会在浏览器里补这一段）。
        if not sh_map:
            lo = datetime.strptime(last, "%Y-%m-%d").date()
            hi = datetime.strptime(bar_date, "%Y-%m-%d").date()
            cur, missing = lo + timedelta(days=1), 0
            while cur < hi:
                if cur.weekday() < 5:
                    missing += 1
                cur += timedelta(days=1)
        else:
            # 用补完之后的最新一天来数还差几个交易日（补上的那些不算缺口）
            cur_last = D["dates"][-1]
            missing = len([d for d in sh_map if cur_last < d < bar_date])
        if missing:
            print(f"  ! cannot bridge {last} -> {bar_date} ({missing} session(s)); baseline left untouched")
            return 0
        add_bar(D, bar_date, sh, sz, bse, kc_close, kc_pct, bank_close, bank_pct)
    else:
        # 同一天再跑一次：盘中用实时价刷新这根；收盘后如果没有实质变化就不写，
        # 免得每天多出 3 个「只差 0.5%」的噪声 commit。
        closed = (datetime.now(CST).hour * 60 + datetime.now(CST).minute) >= (15 * 60 + 10)
        old_total = float(D["total"][-1]) or 1.0
        drift = abs((sh + sz + bse) - old_total) / old_total
        if closed and drift < 0.02:
            print(f"already closed and the bar differs by {drift*100:.2f}%; nothing to do")
            return 0
        overwrite_last(D, sh, sz, bse, kc_close, kc_pct, bank_close, bank_pct)

    total = [float(x) for x in D["total"]]
    # ETF 上市前是 None（2015 年起的完整历史才需要处理），保留 None 交给 _detect 切片
    kc_price = [None if x is None else float(x) for x in D["kc"]]
    bank_price = [None if x is None else float(x) for x in D["bank"]]
    ma20 = recompute_ma20(total)
    D["ma20"] = [r2(x) for x in ma20]
    D["pivots"], D["kc_pivots"], D["bank_pivots"] = rebuild_pivots(
        D["dates"], total, kc_price, bank_price)
    rebuild_meta(D, total, [float(x) for x in D["bse"]])

    save_page(html, pos, end, D)
    print(f"wrote {HTML}: days={len(D['dates'])} last={D['dates'][-1]} "
          f"pivots={len(D['pivots'])} filled={filled} bse_names={bse_count}")
    return 0


if __name__ == "__main__":
    # 这个任务跑在 GitHub 的定时器上：任何异常都不该把 job 染红、更不该发失败邮件。
    # 真正写库的每一步都有自己的守卫，这里只是最后一道网。
    try:
        sys.exit(main())
    except SystemExit:
        raise
    except BaseException as exc:  # noqa: BLE001
        print(f"::warning::update.py aborted: {type(exc).__name__}: {exc}")
        print("baseline left untouched; the browser will heal the gap on next open")
        sys.exit(0)
