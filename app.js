(() => {
  'use strict';

  const RANGES = [
    { id: '24h', label: '24H', ms: 24 * 3600e3 },
    { id: '7d', label: '7D', ms: 7 * 24 * 3600e3 },
    { id: '30d', label: '30D', ms: 30 * 24 * 3600e3 },
    { id: '90d', label: '90D', ms: 90 * 24 * 3600e3 },
    { id: 'all', label: 'ALL', ms: Infinity },
  ];

  const REGIMES = {
    long_buildup: ['Long build-up', 'price up, open interest up'],
    short_covering: ['Short covering', 'price up, open interest down'],
    short_buildup: ['Short build-up', 'price down, open interest up'],
    long_unwinding: ['Long unwinding', 'price down, open interest down'],
    neutral: ['Neutral', 'move inside the deadband'],
    unknown: ['Unknown', 'insufficient data'],
  };

  const GROUP_ORDER = ['miners', 'exchanges', 'whales', 'profit_loss', 'activity'];

  const CHART_DEFS = [
    { id: 'price', title: 'Price (USD)', key: 'price', type: 'line', color: '#4c9aff', fmt: (v) => '$' + compact(v) },
    { id: 'oi', title: 'Open interest (USD)', key: 'oi', type: 'line', color: '#b388ff', fmt: usd },
    { id: 'funding', title: 'Funding, annualised', key: 'funding_ann', type: 'line', color: '#f0b429', zero: true, fmt: (v) => pct(v) },
    {
      id: 'liq', title: '24h liquidations (USD)', type: 'line', fmt: usd,
      series: [
        { key: 'liq_long', name: 'Longs', color: '#2ecc71' },
        { key: 'liq_short', name: 'Shorts', color: '#ff5c5c' },
      ],
    },
    { id: 'fg', title: 'Fear & Greed', key: 'fg', type: 'line', color: '#4c9aff', fixed: [0, 100], fmt: (v) => v.toFixed(0) },
    { id: 'etf', title: 'ETF net flow (USD)', key: 'etf', type: 'bar', color: '#4c9aff', zero: true, fmt: usd },
  ];

  const state = { latest: null, series: [], range: '7d', charts: new Map() };

  // ---------- formatting ----------
  function isNum(v) { return typeof v === 'number' && isFinite(v); }

  function compact(v, digits = 2) {
    if (!isNum(v)) return '—';
    const abs = Math.abs(v);
    for (const [size, suffix] of [[1e12, 'T'], [1e9, 'B'], [1e6, 'M'], [1e3, 'K']]) {
      if (abs >= size) return (abs / size).toFixed(digits) + suffix;
    }
    return abs.toFixed(digits);
  }

  function usd(v) {
    if (!isNum(v)) return '—';
    return (v < 0 ? '-$' : '$') + compact(Math.abs(v));
  }

  function pct(v, nd = 2) { return isNum(v) ? v.toFixed(nd) + '%' : '—'; }

  function signed(v, nd = 2) {
    if (!isNum(v)) return '—';
    return (v > 0 ? '+' : '') + v.toFixed(nd) + '%';
  }

  function cls(v) { return !isNum(v) ? '' : v > 0 ? 'up' : v < 0 ? 'down' : ''; }

  function dateOf(ms) { return isNum(ms) ? new Date(ms).toISOString().slice(0, 10) : '—'; }

  function stampOf(iso) { return iso ? iso.replace('T', ' ').replace('Z', 'Z') : '—'; }

  function clock(iso) {
    const d = new Date(iso);
    if (isNaN(d.getTime())) return { utc: '—', sgt: '—' };
    const pad = (n) => String(n).padStart(2, '0');
    const f = (dt) =>
      `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())} ` +
      `${pad(dt.getUTCHours())}:${pad(dt.getUTCMinutes())}`;
    const sgt = new Date(d.getTime() + 8 * 3600e3);
    return { utc: f(d) + ' UTC', sgt: f(sgt) + ' SGT' };
  }

  function batchNo() {
    const b = state.latest && state.latest.batch;
    return isNum(b) ? b : state.series.length;
  }

  const UPDATE_MINUTE = 17;

  function nextUpdate() {
    const now = new Date();
    const next = new Date(Date.UTC(
      now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(),
      now.getUTCHours(), UPDATE_MINUTE, 0, 0,
    ));
    if (next.getTime() <= now.getTime() + 5000) next.setUTCHours(next.getUTCHours() + 1);
    return next;
  }

  function nextUpdateText() {
    const next = nextUpdate();
    const c = clock(next.toISOString());
    const mins = Math.max(0, Math.round((next.getTime() - Date.now()) / 60000));
    const eta = mins >= 60 ? `${Math.floor(mins / 60)}h ${mins % 60}m` : `${mins}m`;
    let text = `next ~${c.utc} · ${c.sgt} (in ${eta})`;
    if (state.latest) {
      const ageH = (Date.now() - Date.parse(state.latest.generated)) / 3600e3;
      if (ageH > 1.5) text += ' · overdue';
    }
    return text;
  }

  function renderNextUpdate() {
    const node = document.getElementById('nextUpdate');
    if (!node) return;
    node.textContent = nextUpdateText();
    node.title = 'Hourly at minute 17 UTC. GitHub may delay a run by a few minutes.';
  }

  function fgLabel(v) {
    if (!isNum(v)) return '';
    if (v <= 24) return 'Extreme fear';
    if (v <= 44) return 'Fear';
    if (v <= 55) return 'Neutral';
    if (v <= 74) return 'Greed';
    return 'Extreme greed';
  }

  function el(tag, attrs = {}, text) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'class') node.className = v;
      else if (k === 'html') node.innerHTML = v;
      else node.setAttribute(k, v);
    }
    if (text !== undefined) node.textContent = text;
    return node;
  }

  // ---------- data ----------
  async function load() {
    const bust = Date.now();
    const [latest, series] = await Promise.all([
      fetch(`data/latest.json?t=${bust}`, { cache: 'no-store' }).then((r) => r.json()),
      fetch(`data/series.json?t=${bust}`, { cache: 'no-store' }).then((r) => r.json()),
    ]);
    state.latest = latest;
    state.series = Array.isArray(series) ? series : [];
  }

  function visiblePoints() {
    const range = RANGES.find((r) => r.id === state.range) || RANGES[1];
    if (range.ms === Infinity) return state.series;
    const cutoff = Date.parse(state.series.length ? state.series[state.series.length - 1].t : 0) - range.ms;
    return state.series.filter((p) => Date.parse(p.t) >= cutoff);
  }

  // ---------- header ----------
  function renderHeader() {
    const snap = state.latest.snapshot;
    document.getElementById('price').textContent = isNum(snap.price)
      ? '$' + snap.price.toLocaleString('en-US', { maximumFractionDigits: 2 })
      : '—';

    const chg = document.getElementById('priceChg');
    chg.textContent = signed(snap.price_chg_24h) + ' 24h';
    chg.className = 'chg ' + cls(snap.price_chg_24h);

    const [label, hint] = REGIMES[snap.regime] || REGIMES.unknown;
    const regime = document.getElementById('regime');
    regime.textContent = label;
    regime.title = hint;

    const ageMs = Date.now() - Date.parse(state.latest.generated);
    const hours = ageMs / 3600e3;
    const fresh = document.getElementById('freshness');
    const mins = Math.max(0, Math.round(ageMs / 60000));
    fresh.textContent = hours < 1 ? `updated ${mins}m ago` : `updated ${hours.toFixed(1)}h ago`;
    fresh.className = 'badge ' + (hours < 2 ? 'ok' : hours < 8 ? 'warn' : 'bad');
    fresh.title = 'Collected ' + stampOf(state.latest.generated);

    const h = state.latest.health || {};
    const runs = state.series.length;
    document.getElementById('health').textContent =
      `${h.metrics_ok ?? 0}/${h.metrics_total ?? 0} metrics ok · ${runs} run${runs === 1 ? '' : 's'} logged`;

    document.getElementById('batch').textContent = `Batch #${batchNo()}`;

    const c = clock(state.latest.generated);
    const clockEl = document.getElementById('clock');
    clockEl.textContent = `${c.utc} · ${c.sgt}`;
    clockEl.title = 'Snapshot collected at ' + c.utc + ' / ' + c.sgt + ' (UTC+8)';
    renderNextUpdate();
  }

  // ---------- KPI cards ----------
  function card(label, value, foot, valueClass) {
    const node = el('div', { class: 'card' });
    node.appendChild(el('div', { class: 'label' }, label));
    node.appendChild(el('div', { class: 'value ' + (valueClass || '') }, value));
    if (foot) node.appendChild(foot);
    return node;
  }

  function footText(text) { return el('div', { class: 'foot' }, text); }

  function renderKpis() {
    const s = state.latest.snapshot;
    const wrap = document.getElementById('kpis');
    wrap.textContent = '';

    wrap.appendChild(card(
      'Open interest',
      usd(s.oi),
      footText(`24h ${signed(s.oi_chg_24h)} · OI/mcap ${pct(s.oi_mcap_pct, 0)} pct`),
    ));

    wrap.appendChild(card(
      'Funding rate',
      isNum(s.funding_rate) ? s.funding_rate.toFixed(4) + '%' : '—',
      footText(`${pct(s.funding_ann)} annualised · ${s.funding_interval_h ?? 8}h`),
      cls(s.funding_rate),
    ));

    const liqFoot = el('div');
    const split = el('div', { class: 'split' });
    const longShare = isNum(s.liq_short_share) ? 100 - s.liq_short_share : 50;
    const longBar = el('div', { class: 'long' });
    longBar.style.width = longShare + '%';
    const shortBar = el('div', { class: 'short' });
    shortBar.style.width = (100 - longShare) + '%';
    split.appendChild(longBar);
    split.appendChild(shortBar);
    liqFoot.appendChild(split);
    liqFoot.appendChild(footText(`longs ${usd(s.liq_long_24h)} · shorts ${usd(s.liq_short_24h)}`));
    wrap.appendChild(card('24h liquidations', usd(s.liq_total_24h), liqFoot));

    wrap.appendChild(card('Fear & Greed', isNum(s.fear_greed) ? String(s.fear_greed) : '—', footText(fgLabel(s.fear_greed))));

    wrap.appendChild(card('ETF net flow', usd(s.etf_net_flow_usd), footText('US spot · ' + (s.etf_date || '—')), cls(s.etf_net_flow_usd)));

    wrap.appendChild(card('vs 200-day MA', signed(s.ma200_dist_pct), footText('MA200 ' + usd(s.ma200)), cls(s.ma200_dist_pct)));

    wrap.appendChild(card('Taker buy/sell', isNum(s.taker_ratio) ? s.taker_ratio.toFixed(3) : '—', footText(`buy side ${pct(s.taker_buy_pct, 1)}`)));

    wrap.appendChild(card('Net flow 24h', usd(s.spot_net_24h) + ' spot', footText(usd(s.fut_net_24h) + ' futures')));

    wrap.appendChild(card('Futures / spot volume', isNum(s.fut_spot_vol_ratio) ? s.fut_spot_vol_ratio.toFixed(1) + '×' : '—', footText(`${usd(s.fut_vol)} vs ${usd(s.spot_vol)}`)));

    wrap.appendChild(card('30d volatility', pct(s.vol30, 1), footText(`YTD ${signed(s.perf_ytd)} · 1Y ${signed(s.perf_1y)}`)));
  }

  // ---------- charts ----------
  function buildCharts() {
    const wrap = document.getElementById('charts');
    wrap.textContent = '';
    state.charts.clear();

    for (const def of CHART_DEFS) {
      const box = el('div', { class: 'chart' });
      box.appendChild(el('div', { class: 'title' }, def.title));
      const readout = el('div', { class: 'readout' }, '');
      box.appendChild(readout);
      const canvas = el('canvas');
      box.appendChild(canvas);

      if (def.series) {
        const legend = el('div', { class: 'legend' });
        for (const s of def.series) {
          const item = el('span');
          const swatch = el('i');
          swatch.style.background = s.color;
          item.appendChild(swatch);
          item.appendChild(document.createTextNode(s.name));
          legend.appendChild(item);
        }
        box.appendChild(legend);
      }

      wrap.appendChild(box);
      state.charts.set(def.id, { def, canvas, readout, pts: [], hover: null });

      canvas.addEventListener('mousemove', (ev) => {
        const entry = state.charts.get(def.id);
        if (!entry.pts.length) return;
        const rect = canvas.getBoundingClientRect();
        const x = ev.clientX - rect.left;
        const padL = 6;
        const pw = rect.width - padL - 6;
        const idx = entry.pts.length === 1
          ? 0
          : Math.round(Math.min(1, Math.max(0, (x - padL) / pw)) * (entry.pts.length - 1));
        entry.hover = idx;
        drawChart(entry);
      });

      canvas.addEventListener('mouseleave', () => {
        const entry = state.charts.get(def.id);
        entry.hover = null;
        drawChart(entry);
      });
    }
  }

  function drawChart(entry) {
    const { def, canvas, readout, pts } = entry;
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth || 320;
    const h = canvas.clientHeight || 150;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const lines = def.series || [{ key: def.key, name: null, color: def.color }];
    const values = [];
    for (const line of lines) {
      for (const p of pts) if (isNum(p[line.key])) values.push(p[line.key]);
    }

    const readoutFor = (p) => {
      if (!p) return '';
      const parts = lines
        .filter((line) => isNum(p[line.key]))
        .map((line) => (line.name ? `${line.name} ${def.fmt(p[line.key])}` : def.fmt(p[line.key])));
      return `${stampOf(p.t)} · ${parts.join(' · ')}`;
    };

    if (!values.length) {
      ctx.fillStyle = '#8b98a8';
      ctx.font = '12px sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('no data in range', w / 2, h / 2);
      readout.textContent = '';
      return;
    }

    let min = def.fixed ? def.fixed[0] : Math.min(...values);
    let max = def.fixed ? def.fixed[1] : Math.max(...values);
    if (def.zero) { min = Math.min(min, 0); max = Math.max(max, 0); }
    if (min === max) {
      const pad = Math.abs(min) * 0.01 || 1;
      min -= pad;
      max += pad;
    }

    const padL = 6, padR = 6, padT = 10, padB = 8;
    const pw = w - padL - padR;
    const ph = h - padT - padB;
    const xAt = (i) => (pts.length === 1 ? padL + pw / 2 : padL + (i / (pts.length - 1)) * pw);
    const yAt = (v) => padT + ph - ((v - min) / (max - min)) * ph;

    ctx.strokeStyle = '#263040';
    ctx.lineWidth = 1;
    for (const frac of [0, 0.5, 1]) {
      const y = padT + ph * frac;
      ctx.beginPath();
      ctx.moveTo(padL, y);
      ctx.lineTo(padL + pw, y);
      ctx.stroke();
    }

    if (def.zero && min < 0 && max > 0) {
      ctx.strokeStyle = '#3a475a';
      ctx.beginPath();
      ctx.moveTo(padL, yAt(0));
      ctx.lineTo(padL + pw, yAt(0));
      ctx.stroke();
    }

    if (def.type === 'bar') {
      const bw = Math.max(1, Math.min(18, pw / pts.length - 1));
      pts.forEach((p, i) => {
        const v = p[def.key];
        if (!isNum(v)) return;
        const y0 = yAt(0);
        const y1 = yAt(v);
        ctx.fillStyle = v >= 0 ? '#2ecc71' : '#ff5c5c';
        ctx.fillRect(xAt(i) - bw / 2, Math.min(y0, y1), bw, Math.max(1, Math.abs(y1 - y0)));
      });
    } else {
      for (const line of lines) {
        ctx.strokeStyle = line.color;
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        let started = false;
        pts.forEach((p, i) => {
          const v = p[line.key];
          if (!isNum(v)) { started = false; return; }
          const x = xAt(i);
          const y = yAt(v);
          if (started) ctx.lineTo(x, y);
          else { ctx.moveTo(x, y); started = true; }
        });
        ctx.stroke();

        if (pts.length === 1) {
          const v = pts[0][line.key];
          if (isNum(v)) {
            ctx.fillStyle = line.color;
            ctx.beginPath();
            ctx.arc(xAt(0), yAt(v), 3, 0, Math.PI * 2);
            ctx.fill();
          }
        }
      }
    }

    if (entry.hover !== null && pts[entry.hover]) {
      const x = xAt(entry.hover);
      ctx.strokeStyle = '#8b98a8';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, padT);
      ctx.lineTo(x, padT + ph);
      ctx.stroke();
    }

    ctx.fillStyle = '#8b98a8';
    ctx.font = '10px sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText(def.fmt(max), padL + 2, padT - 2);
    ctx.textAlign = 'right';
    ctx.fillText(def.fmt(min), padL + pw - 2, padT + ph - 2);

    readout.textContent = readoutFor(entry.hover !== null ? pts[entry.hover] : pts[pts.length - 1]);
  }

  function renderCharts() {
    const pts = visiblePoints();
    for (const entry of state.charts.values()) {
      entry.pts = pts;
      entry.hover = null;
      drawChart(entry);
    }
  }

  function renderRanges() {
    const wrap = document.getElementById('ranges');
    wrap.textContent = '';
    for (const r of RANGES) {
      const btn = el('button', { class: r.id === state.range ? 'active' : '' }, r.label);
      btn.addEventListener('click', () => {
        state.range = r.id;
        renderRanges();
        renderCharts();
      });
      wrap.appendChild(btn);
    }
  }

  // ---------- metrics table ----------
  function metricValue(m) {
    if (!isNum(m.value)) return '—';
    if (m.unit) return `${compact(m.value)} ${m.unit}`;
    if (m.value >= 0 && m.value <= 1) return (m.value * 100).toFixed(2) + '%';
    return compact(m.value);
  }

  function renderMetrics() {
    const body = document.querySelector('#metrics tbody');
    body.textContent = '';
    const rows = state.latest.metrics || [];
    const groups = [...new Set(rows.map((m) => m.group || 'other'))]
      .sort((a, b) => (GROUP_ORDER.indexOf(a) + 1 || 99) - (GROUP_ORDER.indexOf(b) + 1 || 99));

    for (const group of groups) {
      const head = el('tr', { class: 'group-row' });
      head.appendChild(el('td', { colspan: '7' }, group.replace('_', ' ')));
      body.appendChild(head);

      for (const m of rows.filter((r) => (r.group || 'other') === group)) {
        const tr = el('tr');
        tr.appendChild(el('td', {}, m.name || m.slug));
        tr.appendChild(el('td', {}, metricValue(m)));
        for (const key of ['chg_1d_pct', 'chg_7d_pct', 'chg_30d_pct']) {
          tr.appendChild(el('td', { class: cls(m[key]) }, signed(m[key], 1)));
        }

        const pctCell = el('td');
        if (isNum(m.pct_recent)) {
          const bar = el('span', { class: 'pctbar' + (m.pct_recent >= 90 ? ' hot' : '') });
          const fill = el('i');
          fill.style.width = Math.max(0, Math.min(100, m.pct_recent)) + '%';
          bar.appendChild(fill);
          pctCell.appendChild(bar);
          pctCell.appendChild(document.createTextNode(m.pct_recent.toFixed(0)));
        } else {
          pctCell.textContent = '—';
        }
        tr.appendChild(pctCell);

        tr.appendChild(el('td', { class: 'muted' }, dateOf(m.data_ts)));
        body.appendChild(tr);
      }
    }
  }

  // ---------- copy data packet ----------
  const MASTER_PROMPT = [
    '# BTC MARKET INTERNALS — MASTER PROMPT v1.0',
    '',
    'Act as my independent, objective BTC market internals analyst. I am an unleveraged BTC/USDT spot swing trader with a weeks-to-months horizon. Capital preservation comes first. No trade is my default.',
    '',
    'Analyse the following CoinGlass Snapshot Data Packet and its historical progression.',
    '',
    'Evaluate:',
    '1. Market trend and underlying pressure.',
    '2. Spot demand versus derivatives-driven movement.',
    '3. Leverage buildup, deleveraging and liquidation cascade risk.',
    '4. Whale, miner and exchange supply behaviour.',
    '5. Holder distress, capitulation and potential seller exhaustion.',
    '6. Recovery quality and sustainability.',
    '7. Whether conditions are improving, deteriorating or stabilising.',
    '',
    'Rules:',
    '- Use only supplied data. Never fabricate missing information.',
    '- Check timestamps, data freshness and historical gaps.',
    '- Distinguish rolling 24H changes from changes between snapshots.',
    '- Never confuse extreme fear or deleveraging with a confirmed bottom.',
    '- Highlight contradictions and distinguish facts from interpretations.',
    '- Respect BTC Regime HUD as the primary structural regime authority.',
    '- No indicator voting, price predictions or trade instructions.',
    '',
    'Output:',
    '- Concise executive summary.',
    '- Colour-coded assessment table (🟢 constructive, 🟡 mixed, 🟠 fragile, 🔴 adverse, ⚪ insufficient evidence).',
    '- Three most significant historical developments.',
    '- Strongest bullish and bearish evidence.',
    '- Capitulation, seller exhaustion and recovery assessment.',
    '- What evidence would materially change your conclusion.',
    '- Final plain-English verdict for a patient spot swing trader, including confidence level.',
    '',
    'Be analytical, sceptical and concise. Avoid hype and false certainty.',
  ].join('\n');

  function buildPacket() {
    const L = state.latest;
    const s = L.snapshot || {};
    const batch = batchNo();
    const c = clock(L.generated);
    const h = L.health || {};
    const out = [MASTER_PROMPT, '', '---', ''];

    out.push(`# BTC SNAPSHOT PACKET — BATCH #${batch}`);
    out.push(`batch: ${batch}`);
    out.push(`generated_utc: ${c.utc}`);
    out.push(`generated_sgt: ${c.sgt} (UTC+8)`);
    const nc = clock(nextUpdate().toISOString());
    out.push(`next_scheduled_update_utc: ${nc.utc} (hourly, minute 17)`);
    out.push(`next_scheduled_update_sgt: ${nc.sgt}`);
    out.push('source: coinglass.com public HTML (__NEXT_DATA__) | repo: btc-coinglass-snapshot');
    out.push(`health: ${h.metrics_ok ?? 0}/${h.metrics_total ?? 0} metrics ok | runs_logged: ${state.series.length}`);
    out.push('');
    out.push('## SNAPSHOT (derivatives / ETF / sentiment / price)');
    for (const [k, v] of Object.entries(s)) {
      if (v === null || v === undefined || v === '') continue;
      out.push(`${k}: ${v}`);
    }

    out.push('');
    out.push('## ON-CHAIN METRICS (daily, latest observation per metric)');
    out.push('metric | group | value | unit | chg_1d_pct | chg_7d_pct | chg_30d_pct | pct_1y | pct_all | data_date');
    for (const m of L.metrics || []) {
      const cells = [
        m.name, m.group, m.value, m.unit ?? '',
        m.chg_1d_pct, m.chg_7d_pct, m.chg_30d_pct,
        m.pct_recent, m.pct_all, dateOf(m.data_ts),
      ];
      out.push(cells.map((x) => (x === null || x === undefined ? '' : String(x))).join(' | '));
    }

    const pts = state.series.slice(-24);
    if (pts.length) {
      out.push('');
      out.push(`## RECENT SNAPSHOT SERIES (last ${pts.length} runs, UTC)`);
      out.push('run_ts | price | oi | oi_chg_24h | funding_ann | liq_long | liq_short | fear_greed | etf_net_flow | oi_mcap_pct | taker');
      for (const p of pts) {
        const cells = [p.t, p.price, p.oi, p.oi_chg, p.funding_ann, p.liq_long, p.liq_short, p.fg, p.etf, p.oi_mcap_pct, p.taker];
        out.push(cells.map((x) => (x === null || x === undefined ? '' : String(x))).join(' | '));
      }
    }
    out.push('');
    out.push('Data for research only. Not investment advice.');
    return { text: out.join('\n'), batch };
  }

  async function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return;
    }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    if (!ok) throw new Error('clipboard unavailable');
  }

  let toastTimer = null;
  function toast(msg, ok = true) {
    const node = document.getElementById('toast');
    node.textContent = msg;
    node.style.background = ok ? '#238636' : '#b62324';
    node.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { node.hidden = true; }, 2400);
  }

  function setupCopy() {
    const btn = document.getElementById('copyBtn');
    if (!btn) return;
    btn.addEventListener('click', async () => {
      try {
        const { text, batch } = buildPacket();
        await copyText(text);
        toast(`Copied BATCH #${batch} — ${text.length.toLocaleString()} chars`);
        btn.textContent = `Copied ✓ #${batch}`;
        btn.classList.add('done');
        setTimeout(() => {
          btn.textContent = 'Copy data packet';
          btn.classList.remove('done');
        }, 1800);
      } catch (err) {
        toast('Copy failed: ' + (err && err.message ? err.message : err), false);
      }
    });
  }

  // ---------- boot ----------
  function renderAll() {
    renderHeader();
    renderKpis();
    renderRanges();
    renderCharts();
    renderMetrics();
  }

  async function boot() {
    try {
      await load();
      buildCharts();
      renderAll();
    } catch (err) {
      const fresh = document.getElementById('freshness');
      fresh.textContent = 'data unavailable';
      fresh.className = 'badge bad';
      console.error(err);
    }
  }

  window.addEventListener('resize', () => {
    for (const entry of state.charts.values()) drawChart(entry);
  });

  setupCopy();
  boot();
  setInterval(boot, 5 * 60 * 1000);
  setInterval(renderNextUpdate, 30 * 1000);
})();
