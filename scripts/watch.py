#!/usr/bin/env python3
"""Terminal watcher for the CoinGlass BTC snapshot dashboard.

Polls the published data/latest.json, prints a one-line status and raises
alerts when a meaningful change lands: regime flip, funding sign flip,
Fear & Greed band change, a new 1Y-percentile >= 90 on-chain reading,
a metric fetch failure, or stale data.

Usage:
  python scripts/watch.py              # live, refreshes every 60s
  python scripts/watch.py --once       # print once and exit
  python scripts/watch.py --interval 30
"""

from __future__ import annotations

import argparse
import json
import sys
import time
import urllib.request
from datetime import datetime, timedelta, timezone

SGT = timezone(timedelta(hours=8), name="SGT")

DEFAULT_URL = (
    "https://aikeluargalee-tech.github.io/btc-coinglass-snapshot/data/latest.json"
)

UA = "btc-coinglass-snapshot-watcher"


def fetch(url: str) -> dict:
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    with urllib.request.urlopen(req, timeout=20) as resp:
        return json.loads(resp.read().decode("utf-8", "replace"))


def beep() -> None:
    try:
        import winsound

        winsound.Beep(900, 250)
    except Exception:  # noqa: BLE001 - non-Windows or no console audio
        print("\a", end="", flush=True)


def usd(v) -> str:
    if v is None:
        return "—"
    a = abs(v)
    for size, suffix in ((1e12, "T"), (1e9, "B"), (1e6, "M"), (1e3, "K")):
        if a >= size:
            return ("-" if v < 0 else "") + f"${a / size:.2f}{suffix}"
    return f"${v:.2f}"


def fg_band(v):
    if v is None:
        return None
    if v <= 24:
        return "extreme_fear"
    if v <= 44:
        return "fear"
    if v <= 55:
        return "neutral"
    if v <= 74:
        return "greed"
    return "extreme_greed"


def percentiles_at_or_above_90(metrics: list) -> set:
    return {
        m["slug"]
        for m in metrics
        if isinstance(m.get("pct_recent"), (int, float)) and m["pct_recent"] >= 90
    }


# Backwards-compatible alias for any external caller using the legacy name.
percentiles_below_90 = percentiles_at_or_above_90


def make_state(payload: dict) -> dict:
    snap = payload.get("snapshot", {})
    return {
        "generated": payload.get("generated"),
        "regime": snap.get("regime"),
        "funding_sign": None
        if snap.get("funding_ann") is None
        else (1 if snap["funding_ann"] >= 0 else -1),
        "funding_ann": snap.get("funding_ann"),
        "fg": snap.get("fear_greed"),
        "fg_band": fg_band(snap.get("fear_greed")),
        "hot": percentiles_at_or_above_90(payload.get("metrics", [])),
        "ok": (payload.get("health") or {}).get("metrics_ok"),
        "total": (payload.get("health") or {}).get("metrics_total"),
    }


def diff(prev: dict | None, cur: dict) -> list:
    alerts = []
    if prev is None:
        return alerts

    if cur["generated"] != prev["generated"]:
        if cur["regime"] != prev["regime"]:
            alerts.append(f"regime changed: {prev['regime']} -> {cur['regime']}")
        if cur["funding_sign"] != prev["funding_sign"]:
            word = "turned negative" if cur["funding_sign"] == -1 else "turned positive"
            alerts.append(f"funding {word}: {cur['funding_ann']}% annualised")
        if cur["fg_band"] != prev["fg_band"]:
            alerts.append(f"Fear & Greed crossed into {cur['fg_band']} ({cur['fg']})")
        new_hot = cur["hot"] - prev["hot"]
        for slug in sorted(new_hot):
            alerts.append(f"on-chain metric entered 1Y pct >= 90: {slug}")
        if cur["ok"] is not None and cur["ok"] < (cur["total"] or 0):
            alerts.append(f"metric fetch failure: {cur['ok']}/{cur['total']} ok")
    return alerts


def staleness(payload: dict) -> float:
    try:
        gen = datetime.strptime(payload["generated"], "%Y-%m-%dT%H:%M:%SZ").replace(
            tzinfo=timezone.utc
        )
    except Exception:  # noqa: BLE001
        return 999.0
    return (datetime.now(timezone.utc) - gen).total_seconds() / 3600.0


def render(payload: dict, alerts: list) -> str:
    snap = payload.get("snapshot", {})
    age = staleness(payload)
    price = snap.get("price")
    chg = snap.get("price_chg_24h")
    now_utc = datetime.now(timezone.utc)
    now_sgt = now_utc.astimezone(SGT)
    lines = [
        f"{now_utc.strftime('%H:%M:%S')} UTC / {now_sgt.strftime('%H:%M:%S')} SGT  BTC {usd(price)}  "
        f"{'%+.2f%%' % chg if chg is not None else '—'} 24h   "
        f"regime={snap.get('regime')}",
        f"  OI {usd(snap.get('oi'))} ({snap.get('oi_chg_24h')}% 24h, "
        f"OI/mcap {snap.get('oi_mcap_pct')} pct)   "
        f"funding {snap.get('funding_rate')}% / {snap.get('funding_ann')}% ann",
        f"  liqs 24h {usd(snap.get('liq_total_24h'))}   "
        f"F&G {snap.get('fear_greed')} ({fg_band(snap.get('fear_greed'))})   "
        f"ETF {usd(snap.get('etf_net_flow_usd'))} ({snap.get('etf_date')})",
        f"  data: {payload.get('generated')}  age {age:.1f}h"
        + ("  ** STALE **" if age >= 3 else ""),
    ]
    health = payload.get("health") or {}
    lines.append(
        f"  health: {health.get('metrics_ok')}/{health.get('metrics_total')} metrics ok"
    )
    for a in alerts:
        lines.append("  !! " + a)
    return "\n".join(lines)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--url", default=DEFAULT_URL)
    ap.add_argument("--interval", type=int, default=60)
    ap.add_argument("--once", action="store_true")
    args = ap.parse_args()

    prev = None
    while True:
        try:
            payload = fetch(args.url)
            cur = make_state(payload)
            alerts = diff(prev, cur)
            out = render(payload, alerts)
            print("\033[2J\033[H" if not args.once else "", end="")
            print(out)
            print("Ctrl+C to stop" if not args.once else "")
            if alerts:
                beep()
            prev = cur
        except Exception as exc:  # noqa: BLE001
            now_u = datetime.now(timezone.utc)
            now_s = now_u.astimezone(SGT)
            print(f"[{now_u:%H:%M:%S} UTC / {now_s:%H:%M:%S} SGT] fetch failed: {exc}")
        if args.once:
            return 0
        try:
            time.sleep(max(5, args.interval))
        except KeyboardInterrupt:
            return 0


if __name__ == "__main__":
    sys.exit(main())
