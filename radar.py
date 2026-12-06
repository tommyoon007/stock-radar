"""이평선 레이더 데이터 생성 스크립트.

29개 보유 종목의 공개 시세만으로 data/radar.json 을 만든다.
- 보유 수량·평단가·총평가액 같은 개인 자산 금액은 절대 담지 않는다(티커·종목명만).
- 가격 원천: Yahoo Finance chart API (키 불필요, 10년 일봉)
  일봉에서 150일선·300일선·RSI(14)·최근 20일 종가를, 일봉을 주 단위로 묶어
  150주선·300주선을 계산한다.
- GitHub Actions(.github/workflows/update-radar.yml)가 화~토 07:35(KST)에 실행한다.
"""

import json
import time
import urllib.request
import urllib.error
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent
OUT = ROOT / "data" / "radar.json"

TICKERS = [
    ("AAPL", "Apple Inc."),
    ("AMSC", "American Superconductor"),
    ("AMZN", "Amazon.com"),
    ("AVGO", "Broadcom"),
    ("BMNR", "BitMine Immersion"),
    ("BWXT", "BWX Technologies"),
    ("CEG", "Constellation Energy"),
    ("DIS", "Walt Disney"),
    ("DJT", "Trump Media & Technology"),
    ("DKNG", "DraftKings"),
    ("GFUZ", "General Fusion"),
    ("GOOGL", "Alphabet Class A"),
    ("INTC", "Intel"),
    ("KO", "Coca-Cola"),
    ("MA", "Mastercard"),
    ("META", "Meta Platforms"),
    ("MORT", "VanEck Mortgage REIT Income ETF"),
    ("MP", "MP Materials"),
    ("MRK", "Merck & Co."),
    ("MSFT", "Microsoft"),
    ("MSTR", "Strategy"),
    ("NFLX", "Netflix"),
    ("NVDA", "NVIDIA"),
    ("PLTR", "Palantir"),
    ("ROBO", "ROBO Global Robotics ETF"),
    ("SMH", "VanEck Semiconductor ETF"),
    ("SOXX", "iShares Semiconductor ETF"),
    ("V", "Visa"),
    ("XRPN", "Everenose Holdings"),
]

UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/124.0 Safari/537.36"
)
KST = timezone(timedelta(hours=9))
CHART_HOSTS = ["https://query1.finance.yahoo.com", "https://query2.finance.yahoo.com"]


def yahoo_symbol(ticker):
    return ticker.replace(".", "-")


def fetch_daily(ticker, tries=3):
    """10년 일봉 (timestamp, close) 리스트. 실패하면 None."""
    sym = yahoo_symbol(ticker)
    last_err = None
    for attempt in range(tries):
        host = CHART_HOSTS[attempt % len(CHART_HOSTS)]
        url = (
            f"{host}/v8/finance/chart/{sym}"
            f"?range=10y&interval=1d&includePrePost=false&events=div%2Csplits"
        )
        req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=25) as res:
                payload = json.loads(res.read().decode("utf-8"))
            result = (payload.get("chart") or {}).get("result") or []
            if not result:
                raise ValueError("empty chart result")
            result = result[0]
            ts = result.get("timestamp") or []
            quote = ((result.get("indicators") or {}).get("quote") or [{}])[0]
            closes = quote.get("close") or []
            highs = quote.get("high") or []
            bars = []
            for i, (t, c) in enumerate(zip(ts, closes)):
                if c is None:
                    continue
                price = float(c)
                if price > 0:
                    hi = highs[i] if i < len(highs) else None
                    hi = float(hi) if hi is not None else price
                    bars.append((int(t), price, hi))
            if len(bars) < 30:
                raise ValueError(f"too few bars: {len(bars)}")
            return bars
        except Exception as exc:  # noqa: BLE001 - 네트워크/파싱 모두 재시도
            last_err = exc
            time.sleep(1.2 * (attempt + 1))
    print(f"  ! {ticker}: {last_err}")
    return None


def sma(values, window):
    """values 길이가 window 이상일 때만 마지막 window 평균."""
    if len(values) < window:
        return None
    return sum(values[-window:]) / window


def rsi14(closes):
    """Wilder RSI(14). 데이터가 모자라면 None."""
    if len(closes) < 16:
        return None
    gains, losses = [], []
    for prev, cur in zip(closes[:-1], closes[1:]):
        change = cur - prev
        gains.append(max(change, 0.0))
        losses.append(max(-change, 0.0))
    avg_gain = sum(gains[:14]) / 14
    avg_loss = sum(losses[:14]) / 14
    for i in range(14, len(gains)):
        avg_gain = (avg_gain * 13 + gains[i]) / 14
        avg_loss = (avg_loss * 13 + losses[i]) / 14
    if avg_loss == 0:
        return 100.0
    rs = avg_gain / avg_loss
    return 100 - (100 / (1 + rs))


def iso_week_key(epoch):
    d = datetime.fromtimestamp(epoch, tz=timezone.utc).date()
    y, w, _ = d.isocalendar()
    return (y, w)


def weekly_closes(bars):
    """일봉을 주 단위로 묶어 각 주의 마지막 종가를 시간순으로."""
    weeks = {}
    for ts, close, _ in bars:
        weeks[iso_week_key(ts)] = close
    return [weeks[k] for k in sorted(weeks)]


def pct(price, base):
    if not base:
        return None
    return (price - base) / base * 100


def build_ticker(ticker, name):
    bars = fetch_daily(ticker)
    if not bars:
        return None

    closes = [c for _, c, _ in bars]
    last_ts, last_close, _ = bars[-1]
    asof = datetime.fromtimestamp(last_ts, tz=timezone.utc).strftime("%Y-%m-%d")
    prev_close = closes[-2] if len(closes) >= 2 else last_close

    ma150 = sma(closes, 150)
    ma300 = sma(closes, 300)
    # 5거래일 전 기준선(접근/이탈 화살표용)
    ma150_prev = sma(closes[:-5], 150) if len(closes) > 150 + 5 else None
    ma300_prev = sma(closes[:-5], 300) if len(closes) > 300 + 5 else None

    wcloses = weekly_closes(bars)
    w150 = sma(wcloses, 150)
    w300 = sma(wcloses, 300)
    w150_prev = sma(wcloses[:-1], 150) if len(wcloses) > 150 else None
    w300_prev = sma(wcloses[:-1], 300) if len(wcloses) > 300 else None

    def line_entry(ma, ma_prev, close_prev):
        if ma is None:
            return {"ma": None, "dist": None, "dist5": None, "ok": False}
        d = pct(last_close, ma)
        d5 = pct(close_prev, ma_prev) if ma_prev and close_prev else d
        return {
            "ma": round(ma, 2),
            "dist": round(d, 2),
            "dist5": round(d5, 2),
            "ok": True,
        }

    close_5ago = closes[-6] if len(closes) >= 6 else closes[0]
    trend_pct = pct(last_close, close_5ago) or 0.0

    # 52주(252거래일) 전고점 — 장중 고가 기준, 날짜도 함께
    year = bars[-252:] if len(bars) >= 252 else bars
    hi_bar = max(year, key=lambda b: b[2])
    high52 = hi_bar[2]
    high52_date = datetime.fromtimestamp(hi_bar[0], tz=timezone.utc).strftime("%Y-%m-%d")

    return {
        "name": name,
        "close": round(last_close, 2),
        "prev_close": round(prev_close, 2),
        "change_pct": round(pct(last_close, prev_close) or 0.0, 2),
        "asof": asof,
        "rsi14": round(rsi14(closes), 1) if rsi14(closes) is not None else None,
        "trend_pct": round(trend_pct, 2),
        "trend": "up" if trend_pct >= 1.0 else ("down" if trend_pct <= -1.0 else "flat"),
        "high52": round(high52, 2),
        "high52_date": high52_date,
        "high52_gap": round(pct(last_close, high52) or 0.0, 2),
        "closes": [round(c, 2) for c in closes[-20:]],
        "lines": {
            "d150": line_entry(ma150, ma150_prev, close_5ago),
            "d300": line_entry(ma300, ma300_prev, close_5ago),
            "w150": line_entry(w150, w150_prev, close_5ago),
            "w300": line_entry(w300, w300_prev, close_5ago),
        },
    }


def load_previous():
    if not OUT.exists():
        return {}
    try:
        old = json.loads(OUT.read_text(encoding="utf-8"))
        return old.get("tickers") or {}
    except Exception:  # noqa: BLE001
        return {}


def main():
    now = datetime.now(tz=timezone.utc)
    now_kst = now.astimezone(KST)
    previous = load_previous()
    tickers = {}
    failed = []

    print(f"radar: {len(TICKERS)} tickers")
    for i, (ticker, name) in enumerate(TICKERS, 1):
        entry = build_ticker(ticker, name)
        if entry is None:
            failed.append(ticker)
            if ticker in previous:
                entry = dict(previous[ticker])
                entry["stale"] = True
                tickers[ticker] = entry
            continue
        tickers[ticker] = entry
        covered = sum(1 for v in entry["lines"].values() if v["ok"])
        print(f"  [{i:02d}/{len(TICKERS)}] {ticker:<5} close={entry['close']:<9} lines={covered}/4 asof={entry['asof']}")
        time.sleep(0.35)

    payload = {
        "generated_at": now.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "generated_at_kst": now_kst.strftime("%Y-%m-%d %H:%M KST"),
        "source": "Yahoo Finance chart API (daily 10y, weekly resampled)",
        "note": "공개 시세만 담습니다. 보유 수량·평단가·평가액 등 개인정보는 포함하지 않습니다.",
        "count": len(tickers),
        "tickers": tickers,
    }

    OUT.parent.mkdir(parents=True, exist_ok=True)
    tmp = OUT.with_suffix(".tmp")
    tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=1), encoding="utf-8")
    tmp.replace(OUT)

    print(f"saved {OUT} ({OUT.stat().st_size} bytes), ok={len(tickers) - len(failed)} failed={failed}")
    if not tickers:
        raise SystemExit("ERROR: no ticker data")


if __name__ == "__main__":
    main()
