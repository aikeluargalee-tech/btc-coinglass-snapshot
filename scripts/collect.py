#!/usr/bin/env python3
"""Collect a CoinGlass BTC snapshot plus on-chain metric facts into data/.

Source: public coinglass.com HTML. Every page embeds a Next.js
`__NEXT_DATA__` JSON blob, which is parsed instead of scraping visible text.
No API key is required.

Outputs (all under data/):
  snapshots.csv  one wide row per run (derivatives / ETF / sentiment / price)
  metrics.csv    long format, one row per metric per run
  series.json    compact run history for the dashboard charts
  ohlcv.json     merged daily candles from the overview page
  latest.json    full structured payload of the most recent run + health
"""

from __future__ import annotations

import csv
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA = os.path.join(ROOT, "data")
CONFIG_PATH = os.path.join(ROOT, "config.json")

UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
)

SNAP_FIELDS = [
    "run_ts", "src_ts", "regime",
    "price", "price_chg_24h", "high_24h", "low_24h",
    "market_cap", "fdv", "circ_supply",
    "spot_vol", "spot_vol_chg_24h", "fut_vol", "fut_vol_chg_24h",
    "fut_spot_vol_ratio",
    "oi", "oi_chg_24h", "oi_mcap_pct",
    "funding_rate", "funding_ann", "funding_interval_h",
    "liq_long_24h", "liq_short_24h", "liq_total_24h", "liq_short_share",
    "etf_date", "etf_net_flow_usd",
    "fear_greed", "ath", "ath_time",
    "perf_1h", "perf_4h", "perf_24h", "perf_7d", "perf_30d",
    "perf_90d", "perf_ytd", "perf_1y",
    "ma200", "ma200_dist_pct", "vol30",
    "spot_net_24h", "fut_net_24h", "taker_ratio", "taker_buy_pct",
]

METRIC_FIELDS = [
    "run_ts", "slug", "name", "group", "category", "unit",
    "data_ts", "value",
    "chg_1d_pct", "chg_7d_pct", "chg_30d_pct",
    "before_1d", "before_7d", "before_30d",
    "pct_recent", "pct_all", "median_recent", "median_all",
    "year_lo", "year_hi", "ath", "ath_ts", "from_ath_pct", "points",
]

SERIES_KEYS = {
    "price": "price",
    "oi": "oi",
    "oi_chg": "oi_chg_24h",
    "funding": "funding_rate",
    "funding_ann": "funding_ann",
    "liq_long": "liq_long_24h",
    "liq_short": "liq_short_24h",
    "fg": "fear_greed",
    "etf": "etf_net_flow_usd",
    "oi_mcap_pct": "oi_mcap_pct",
    "taker": "taker_ratio",
    "spot_net": "spot_net_24h",
    "fut_net": "fut_net_24h",
    "ma200_dist": "ma200_dist_pct",
}

SERIES_CAP = 20000
REGIME_DEADBAND = 0.2


def log(msg: str) -> None:
    print(f"[{datetime.now(timezone.utc):%H:%M:%S}] {msg}", flush=True)


def num(value, nd: int = 6):
    """Coerce to a rounded float, or None when unusable."""
    if value is None or isinstance(value, bool):
        return None
    try:
        f = float(value)
    except (TypeError, ValueError):
        return None
    if f != f or f in (float("inf"), float("-inf")):
        return None
    return round(f, nd)


def http_get(url: str, cfg: dict) -> str:
    retries = int(cfg.get("retries", 3))
    timeout = int(cfg.get("timeout_sec", 30))
    last_err = None
    for attempt in range(1, retries + 1):
        try:
            req = urllib.request.Request(
                url,
                headers={
                    "User-Agent": UA,
                    "Accept": "text/html,application/xhtml+xml",
                    "Accept-Language": "en-US,en;q=0.9",
                },
            )
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return resp.read().decode("utf-8", "replace")
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            last_err = exc
            wait = 2 ** attempt
            log(f"  attempt {attempt}/{retries} failed for {url}: {exc}; retry in {wait}s")
            time.sleep(wait)
    raise RuntimeError(f"GET failed after {retries} attempts: {url} ({last_err})")


def next_data(html: str) -> dict:
    match = re.search(
        r'<script id="__NEXT_DATA__"[^>]*>(.*?)</script>', html, re.S
    )
    if not match:
        raise RuntimeError("__NEXT_DATA__ blob not found")
    return json.loads(match.group(1))


def derive_regime(price_chg, oi_chg) -> str:
    if price_chg is None or oi_chg is None:
        return "unknown"
    if abs(price_chg) < REGIME_DEADBAND or abs(oi_chg) < REGIME_DEADBAND:
        return "neutral"
    up_price, up_oi = price_chg > 0, oi_chg > 0
    if up_price and up_oi:
        return "long_buildup"
    if up_price and not up_oi:
        return "short_covering"
    if not up_price and up_oi:
        return "short_buildup"
    return "long_unwinding"


def parse_snapshot(page_props: dict, run_ts: str):
    snap = page_props.get("snap") or {}
    if not snap:
        raise RuntimeError("pageProps.snap missing")

    liq = snap.get("liquidation24h") or {}
    etf = snap.get("etfNetFlow") or {}
    perf = snap.get("performance") or {}
    stats = snap.get("stats") or {}
    flow = snap.get("flow24h") or {}
    fg = snap.get("fearGreed") or {}

    liq_long = num(liq.get("long"), 2)
    liq_short = num(liq.get("short"), 2)
    liq_total = None
    if liq_long is not None and liq_short is not None:
        liq_total = round(liq_long + liq_short, 2)
    liq_short_share = None
    if liq_total:
        liq_short_share = round(liq_short / liq_total * 100, 2)

    spot_vol = num(snap.get("spotVolUsd"), 2)
    fut_vol = num(snap.get("futuresVolUsd"), 2)
    ratio = None
    if spot_vol and fut_vol:
        ratio = round(fut_vol / spot_vol, 2)

    price_chg = num(snap.get("priceChangePercent24h"), 4)
    oi_chg = num(snap.get("oiChangePercent24h"), 4)

    row = {
        "run_ts": run_ts,
        "src_ts": snap.get("updateTime"),
        "regime": derive_regime(price_chg, oi_chg),
        "price": num(snap.get("price"), 2),
        "price_chg_24h": price_chg,
        "high_24h": num(snap.get("high24h"), 2),
        "low_24h": num(snap.get("low24h"), 2),
        "market_cap": num(snap.get("marketCap"), 2),
        "fdv": num(snap.get("fdv"), 2),
        "circ_supply": num(snap.get("circulatingSupply"), 2),
        "spot_vol": spot_vol,
        "spot_vol_chg_24h": num(snap.get("spotVolChangePercent24h"), 4),
        "fut_vol": fut_vol,
        "fut_vol_chg_24h": num(snap.get("futuresVolChangePercent24h"), 4),
        "fut_spot_vol_ratio": ratio,
        "oi": num(snap.get("openInterest"), 2),
        "oi_chg_24h": oi_chg,
        "oi_mcap_pct": num(snap.get("oiMcapPct"), 2),
        "funding_rate": num(snap.get("fundingRate"), 8),
        "funding_ann": num(snap.get("fundingRateAnnualized"), 4),
        "funding_interval_h": num(snap.get("fundingIntervalHours"), 2),
        "liq_long_24h": liq_long,
        "liq_short_24h": liq_short,
        "liq_total_24h": liq_total,
        "liq_short_share": liq_short_share,
        "etf_date": etf.get("date"),
        "etf_net_flow_usd": num(etf.get("usd"), 2),
        "fear_greed": num(fg.get("value"), 2),
        "ath": num(snap.get("ath"), 2),
        "ath_time": snap.get("athTime"),
        "perf_1h": num(perf.get("h1"), 4),
        "perf_4h": num(perf.get("h4"), 4),
        "perf_24h": num(perf.get("h24"), 4),
        "perf_7d": num(perf.get("d7"), 4),
        "perf_30d": num(perf.get("d30"), 4),
        "perf_90d": num(perf.get("d90"), 4),
        "perf_ytd": num(perf.get("ytd"), 4),
        "perf_1y": num(perf.get("y1"), 4),
        "ma200": num(stats.get("ma200"), 2),
        "ma200_dist_pct": num(stats.get("ma200Dist"), 4),
        "vol30": num(stats.get("vol30"), 4),
        "spot_net_24h": num(flow.get("spotNet"), 2),
        "fut_net_24h": num(flow.get("futNet"), 2),
        "taker_ratio": num(flow.get("takerRatio"), 6),
        "taker_buy_pct": num(flow.get("takerBuyPct"), 4),
    }

    daily = ((page_props.get("page") or {}).get("daily")) or []
    return row, snap, daily


def parse_metric(page_props: dict, slug: str, group: str, run_ts: str):
    metric = page_props.get("metric") or {}
    config = page_props.get("config") or {}
    facts = ((page_props.get("initial") or {}).get("facts")) or {}
    if not facts:
        raise RuntimeError("initial.facts missing")

    chg = facts.get("chg") or {}
    position = facts.get("position") or {}
    year = facts.get("year") or {}
    last = facts.get("last") or [None, None]
    ath = facts.get("ath") or [None, None]

    def chg_pct(key):
        return num((chg.get(key) or {}).get("pct"), 4)

    def chg_before(key):
        return num((chg.get(key) or {}).get("before"), 6)

    return {
        "run_ts": run_ts,
        "slug": slug,
        "name": metric.get("name") or slug,
        "group": group,
        "category": metric.get("category") or config.get("category"),
        "unit": config.get("unit"),
        "data_ts": last[0],
        "value": num(last[1], 6),
        "chg_1d_pct": chg_pct("1"),
        "chg_7d_pct": chg_pct("7"),
        "chg_30d_pct": chg_pct("30"),
        "before_1d": chg_before("1"),
        "before_7d": chg_before("7"),
        "before_30d": chg_before("30"),
        "pct_recent": num(position.get("pctRecent"), 4),
        "pct_all": num(position.get("pctAll"), 4),
        "median_recent": num(position.get("medianRecent"), 6),
        "median_all": num(position.get("medianAll"), 6),
        "year_lo": num((year.get("lo") or [None, None])[1], 6),
        "year_hi": num((year.get("hi") or [None, None])[1], 6),
        "ath": num(ath[1], 6),
        "ath_ts": ath[0],
        "from_ath_pct": num(facts.get("fromAth"), 4),
        "points": facts.get("points"),
    }


def append_csv(path: str, fieldnames: list, rows: list) -> None:
    """Append rows, migrating the file when the schema changes."""
    existing = []
    header = None
    if os.path.exists(path):
        with open(path, newline="", encoding="utf-8") as fh:
            reader = csv.DictReader(fh)
            header = reader.fieldnames
            existing = list(reader)

    if header != fieldnames:
        if existing:
            log(f"  schema change in {os.path.basename(path)}; rewriting {len(existing)} rows")
        with open(path, "w", newline="", encoding="utf-8") as fh:
            writer = csv.DictWriter(fh, fieldnames=fieldnames, extrasaction="ignore")
            writer.writeheader()
            for old in existing:
                writer.writerow({k: old.get(k, "") for k in fieldnames})
            writer.writerows(rows)
        return

    with open(path, "a", newline="", encoding="utf-8") as fh:
        writer = csv.DictWriter(fh, fieldnames=fieldnames, extrasaction="ignore")
        writer.writerows(rows)


def read_csv(path: str) -> list:
    if not os.path.exists(path):
        return []
    with open(path, newline="", encoding="utf-8") as fh:
        return list(csv.DictReader(fh))


def metric_signature(row: dict) -> dict:
    return {k: ("" if v is None else str(v)) for k, v in row.items() if k != "run_ts"}


def changed_metric_rows(rows: list) -> list:
    """Keep a metric row only when the observation differs from the last stored one.

    CoinGlass on-chain facts are not stable between identical requests: the
    "last" point can be a partial current day and later revert to the previous
    complete day. Keying on the data timestamp alone would freeze a partial
    value, so every observed change is recorded instead.
    """
    last = {}
    for stored in read_csv(os.path.join(DATA, "metrics.csv")):
        last[stored.get("slug")] = metric_signature(stored)

    fresh = []
    for row in rows:
        signature = metric_signature(row)
        if last.get(row["slug"]) == signature:
            continue
        last[row["slug"]] = signature
        fresh.append(row)
    return fresh


def write_json(path: str, payload) -> None:
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(payload, fh, ensure_ascii=False, separators=(",", ":"))
    os.replace(tmp, path)


def rebuild_series() -> list:
    rows = read_csv(os.path.join(DATA, "snapshots.csv"))
    series = []
    for row in rows[-SERIES_CAP:]:
        point = {"t": row.get("run_ts")}
        for out_key, col in SERIES_KEYS.items():
            raw = row.get(col)
            point[out_key] = num(raw, 6) if raw not in (None, "") else None
        series.append(point)
    return series


def merge_ohlcv(daily: list) -> list:
    path = os.path.join(DATA, "ohlcv.json")
    merged = {}
    if os.path.exists(path):
        try:
            with open(path, encoding="utf-8") as fh:
                for candle in json.load(fh):
                    merged[candle["t"]] = candle
        except (json.JSONDecodeError, KeyError, OSError):
            log("  ohlcv.json unreadable; rebuilding from scratch")
    for candle in daily:
        ts = candle.get("t")
        if ts is None:
            continue
        merged[ts] = {
            "t": ts,
            "o": num(candle.get("o"), 2),
            "h": num(candle.get("h"), 2),
            "l": num(candle.get("l"), 2),
            "c": num(candle.get("c"), 2),
            "v": num(candle.get("vol"), 2),
        }
    return [merged[k] for k in sorted(merged)]


def main() -> int:
    with open(CONFIG_PATH, encoding="utf-8") as fh:
        cfg = json.load(fh)

    os.makedirs(DATA, exist_ok=True)
    run_ts = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    delay = float(cfg.get("request_delay_sec", 1.2))

    log(f"overview: {cfg['overview_url']}")
    html = http_get(cfg["overview_url"], cfg)
    page_props = next_data(html)["props"]["pageProps"]
    snap_row, snap_raw, daily = parse_snapshot(page_props, run_ts)
    log(
        f"  price={snap_row['price']} oi={snap_row['oi']} "
        f"funding={snap_row['funding_rate']} regime={snap_row['regime']} "
        f"candles={len(daily)}"
    )

    metric_rows = []
    failed = []
    for entry in cfg.get("metrics", []):
        slug = entry["slug"]
        url = cfg["metric_base"] + slug
        try:
            props = next_data(http_get(url, cfg))["props"]["pageProps"]
            row = parse_metric(props, slug, entry.get("group", ""), run_ts)
            metric_rows.append(row)
            log(f"  ok  {slug}: {row['value']} {row['unit']} (pct_recent={row['pct_recent']})")
        except Exception as exc:  # noqa: BLE001 - one bad metric must not kill the run
            failed.append({"slug": slug, "error": str(exc)})
            log(f"  FAIL {slug}: {exc}")
        time.sleep(delay)

    append_csv(os.path.join(DATA, "snapshots.csv"), SNAP_FIELDS, [snap_row])
    batch = len(read_csv(os.path.join(DATA, "snapshots.csv")))
    fresh_metrics = changed_metric_rows(metric_rows)
    if fresh_metrics:
        append_csv(os.path.join(DATA, "metrics.csv"), METRIC_FIELDS, fresh_metrics)
    log(
        f"  metrics.csv: {len(fresh_metrics)} changed observations, "
        f"{len(metric_rows) - len(fresh_metrics)} unchanged"
    )

    write_json(os.path.join(DATA, "ohlcv.json"), merge_ohlcv(daily))
    write_json(os.path.join(DATA, "series.json"), rebuild_series())

    health = {
        "overview_ok": True,
        "metrics_total": len(cfg.get("metrics", [])),
        "metrics_ok": len(metric_rows),
        "metrics_failed": failed,
    }
    write_json(
        os.path.join(DATA, "latest.json"),
        {
            "generated": run_ts,
            "batch": batch,
            "source": "coinglass.com public HTML (__NEXT_DATA__)",
            "snapshot": snap_row,
            "snapshot_raw": snap_raw,
            "metrics": metric_rows,
            "health": health,
        },
    )

    log(f"done: 1 snapshot + {len(metric_rows)} metrics, {len(failed)} failed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
