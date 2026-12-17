# btc-coinglass-snapshot

Hourly Bitcoin snapshot collected from **public CoinGlass pages**, stored as plain
CSV/JSON in this repo and rendered as a static dashboard on GitHub Pages.

Dashboard: <https://aikeluargalee-tech.github.io/btc-coinglass-snapshot/>

The dashboard shows the snapshot time in **UTC and SGT (UTC+8)**, the current
**batch number** (1-based snapshot run counter), and a **Copy data packet**
button that copies a Markdown packet of the full snapshot, all 15 on-chain
metrics and the last 24 runs — headed by the batch number — for pasting into an
AI analyst.

The CoinGlass *API* requires a key. The *website* does not: every page embeds a
Next.js `__NEXT_DATA__` JSON blob, which this collector parses directly. That
makes it a zero-key, zero-dependency data lane.

## What is collected

**Per run (hourly)** — from `coinglass.com/currencies/BTC`:

- price, 24h change, 24h high/low, market cap, FDV, circulating supply
- open interest and 24h change, OI-to-market-cap percentile
- funding rate and annualised rate, funding interval
- 24h liquidations split long/short
- spot and futures volume, futures/spot ratio
- 24h spot and futures net flow, taker buy/sell ratio
- US spot ETF net flow and its date
- Fear & Greed, 200-day MA and distance, 30d volatility
- ATH, and performance across 1h / 4h / 24h / 7d / 30d / 90d / YTD / 1Y
- a derived regime label (see below)

**Daily on-chain facts** — from `coinglass.com/pro/onchain/<slug>` pages, one
request per metric. Each metric page exposes its latest value, 1D/7D/30D change,
all-time high, 1Y range and 1Y percentile.

| Group | Metrics |
| --- | --- |
| miners | outflows, inflows, netflow, miner-to-exchange inflows |
| exchanges | net flow, total inflows, total outflows |
| whales | exchange deposit volume, exchange withdrawal volume |
| profit_loss | share of volume in profit, volume moved at loss, STH loss volume, LTH loss exchange inflows |
| activity | total transfer volume, transfer count |

Edit `config.json` to change the metric list. The full catalogue of 78 available
slugs is listed in the `related` block of any metric page.

## Regime label

Derived from 24h price change and 24h open interest change, with a 0.2% deadband:

| Price | Open interest | Label |
| --- | --- | --- |
| up | up | `long_buildup` |
| up | down | `short_covering` |
| down | up | `short_buildup` |
| down | down | `long_unwinding` |

## Files

| Path | Contents |
| --- | --- |
| `data/snapshots.csv` | one wide row per run — the hourly time series |
| `data/metrics.csv` | long format, one row per metric per observed change |
| `data/series.json` | compact run history used by the dashboard charts |
| `data/ohlcv.json` | merged daily candles from the overview page |
| `data/latest.json` | full payload of the most recent run, plus fetch health |

`metrics.csv` appends a row only when a metric's observation differs from the
last stored one, so unchanged daily series do not repeat every hour.

**The on-chain facts are not stable between identical requests.** Across three
fetches a few minutes apart, `Miner Inflow Volume` alternated between a partial
current-day value (473 BTC, dated 2026-12-16) and the previous complete day
(1,078 BTC, dated 2026-12-15). This is why rows are keyed on the whole
observation rather than on the data date: keying on the date alone would freeze
a partial value and never record the final one. Treat the most recent row for a
metric as provisional, and prefer a metric's last *complete* day when a series
matters to a decision.

## Running it

```bash
python scripts/collect.py     # stdlib only, no install step
python scripts/watch.py       # live terminal watcher, refreshes every 60s
python scripts/watch.py --once
```

`watch.py` polls the published `data/latest.json` and alerts on regime flips,
funding sign flips, Fear & Greed band changes, new 1Y-percentile >= 90 on-chain
readings, metric fetch failures, and data older than 3 hours.

A run takes about 25 seconds: one overview request plus one request per metric,
with a delay between them and three retries with backoff. The script exits
non-zero if the overview snapshot fails, so a broken run is visible in Actions.
Individual metric failures are recorded in `latest.json` under `health` and do
not fail the run.

## Automation

`.github/workflows/collect.yml` runs at minute 17 of every hour, commits any
change under `data/`, and can be triggered manually from the Actions tab.

Note that GitHub scheduled workflows are best-effort and can be delayed or
skipped, so treat gaps in `snapshots.csv` as expected rather than exceptional.

## Caveats

- Unofficial. Not affiliated with or endorsed by CoinGlass. Scraping public
  pages may conflict with their terms of service — review them before relying on
  this lane.
- Values are whatever CoinGlass served at collection time. Intraday figures are
  provisional and can be revised upstream.
- On-chain series lag by up to a day, the lag differs per metric, and the latest
  point can flip between a partial current day and the previous complete day.
- `snapshots.csv` grows by about 8,760 rows a year at hourly cadence.
- Data for research only. Not investment advice.
