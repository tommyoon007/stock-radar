/* 📡 이평선 레이더
 * - data/radar.json: 매일 장 마감 후 GitHub Actions가 갱신하는 기준 데이터
 * - 열려 있는 동안 60초마다 Yahoo 시세를 받아 150/300 일·주선 대비 근접도를 다시 계산
 * - 개인 자산 정보(수량·평단·평가액)는 담지 않는다.
 */
'use strict';

const LINE_DEFS = [
  { key: 'd150', label: '150일' },
  { key: 'd300', label: '300일' },
  { key: 'w150', label: '150주' },
  { key: 'w300', label: '300주' },
];
const REFRESH_MS = 60000;
const FETCH_TIMEOUT_MS = 7000;

const S = {
  data: null,
  live: {},          // ticker -> { price, changePct, at }
  mode: 'init',      // 'live' | 'fallback' | 'init'
  lastLiveAt: 0,
  filter: 'all',
  sort: 'near',
  timer: null,
  busy: false,
};

const $ = (sel) => document.querySelector(sel);
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
const fmt2 = (v) => v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const signed = (v, digits = 2) => `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(digits)}`;

/* ---------------- 시장 시간 ---------------- */
function etParts() {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(new Date());
  const get = (type) => parts.find((p) => p.type === type)?.value || '';
  return { weekday: get('weekday'), hour: Number(get('hour')) % 24, minute: Number(get('minute')) };
}

function isRegularSession() {
  const { weekday, hour, minute } = etParts();
  if (weekday === 'Sat' || weekday === 'Sun') return false;
  const mins = hour * 60 + minute;
  return mins >= 570 && mins < 960; // 09:30~16:00 ET
}

function sessionLabel() {
  return isRegularSession() ? '장중' : '장 마감';
}

/* ---------------- 데이터 로드 ---------------- */
async function loadData() {
  const res = await fetch(`data/radar.json?v=${Date.now()}`, { cache: 'no-store' });
  if (!res.ok) throw new Error(`radar.json HTTP ${res.status}`);
  const json = await res.json();
  if (!json || !json.tickers) throw new Error('radar.json 형식 오류');
  S.data = json;
  $('#dataStamp').textContent = json.generated_at_kst || '—';
}

/* ---------------- 실시간 시세 ---------------- */
function sparkUrl() {
  const symbols = Object.keys(S.data.tickers).join(',');
  return `https://query1.finance.yahoo.com/v7/finance/spark?symbols=${encodeURIComponent(symbols)}` +
    `&range=1d&interval=1m&includePrePost=true&_=${Date.now()}`;
}

const PROXIES = [
  (u) => `https://proxy.cors.dev/${u}`,
  (u) => `https://cors.tools/proxy?url=${encodeURIComponent(u)}`,
  (u) => `https://api.allorigins.win/raw?url=${encodeURIComponent(u)}`,
  (u) => `https://api.cors.lol/?url=${encodeURIComponent(u)}`,
];

async function fetchWithTimeout(url) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), FETCH_TIMEOUT_MS);
  try {
    return await fetch(url, { signal: ctl.signal, cache: 'no-store' });
  } finally {
    clearTimeout(timer);
  }
}

function pickPrice(meta) {
  const reg = num(meta.regularMarketPrice);
  const full = num(meta.fulldayPrice);
  if (reg === null && full === null) return null;
  if (isRegularSession()) return reg ?? full;
  return full ?? reg;
}

function parseSpark(json) {
  const out = {};
  const result = json && json.spark && json.spark.result;
  if (!Array.isArray(result)) return out;
  for (const item of result) {
    const meta = item && item.response && item.response[0] && item.response[0].meta;
    if (!meta || !meta.symbol) continue;
    const price = pickPrice(meta);
    if (price === null || price <= 0) continue;
    const prev = num(meta.previousClose);
    const change = prev ? (price / prev - 1) * 100 : num(meta.regularMarketChangePercent);
    out[meta.symbol] = { price, changePct: change ?? 0, at: Date.now() };
  }
  return out;
}

async function fetchLive() {
  const url = sparkUrl();
  for (const wrap of PROXIES) {
    try {
      const res = await fetchWithTimeout(wrap(url));
      if (!res || !res.ok) continue;
      const json = await res.json();
      const quotes = parseSpark(json);
      if (Object.keys(quotes).length >= Math.max(5, Math.floor(Object.keys(S.data.tickers).length * 0.5))) {
        return quotes;
      }
    } catch (e) {
      /* 다음 프록시 */
    }
  }
  return null;
}

async function refreshLive(manual = false) {
  if (S.busy || !S.data) return;
  S.busy = true;
  const btn = $('#refreshBtn');
  btn.classList.add('busy');
  try {
    const quotes = await fetchLive();
    if (quotes) {
      S.live = { ...S.live, ...quotes };
      S.lastLiveAt = Date.now();
      S.mode = 'live';
    } else if (!S.lastLiveAt) {
      S.mode = 'fallback';
    }
  } finally {
    S.busy = false;
    btn.classList.remove('busy');
    render();
  }
  if (manual) schedule();
}

function schedule() {
  if (S.timer) clearInterval(S.timer);
  S.timer = setInterval(() => {
    if (document.visibilityState === 'visible') refreshLive();
  }, REFRESH_MS);
}

/* ---------------- 계산 ---------------- */
function metrics(ticker) {
  const entry = S.data.tickers[ticker];
  const live = S.live[ticker];
  const price = live ? live.price : entry.close;
  const changePct = live && Number.isFinite(live.changePct) ? live.changePct : entry.change_pct;

  let best = { prox: -1, label: '' };
  const lines = LINE_DEFS.map((def) => {
    const L = entry.lines && entry.lines[def.key];
    if (!L || !L.ok || !L.ma) return { def, ok: false };
    const dist = ((price - L.ma) / L.ma) * 100;
    const prox = Math.max(0, Math.min(100, Math.round(100 - Math.abs(dist))));
    const diff = Math.abs(dist) - Math.abs(L.dist5 ?? dist);
    let arrow = 'hold';
    if (diff < -0.03) arrow = 'approach';
    else if (diff > 0.03) arrow = 'recede';
    if (prox > best.prox) best = { prox, label: def.label };
    return { def, ok: true, ma: L.ma, dist, prox, arrow };
  });

  const approaching = lines.some((l) => l.ok && l.arrow === 'approach');
  return { ticker, entry, price, changePct, lines, best, approaching, rsi: entry.rsi14 };
}

function allMetrics() {
  return Object.keys(S.data.tickers).map(metrics);
}

/* ---------------- 그리기 ---------------- */
function gaugeHtml(prox, ok) {
  const filled = ok ? Math.round((prox / 100) * 12) : 0;
  const tier = prox >= 95 ? 't4' : prox >= 90 ? 't3' : prox >= 70 ? 't2' : 't1';
  let segs = '';
  for (let i = 0; i < 12; i += 1) segs += `<i class="seg${i < filled ? ' on' : ''}"></i>`;
  return `<div class="gauge ${tier}">${segs}</div>`;
}

function sparkSvg(closes, change) {
  if (!Array.isArray(closes) || closes.length < 2) return '';
  const w = 64, h = 22, pad = 1.5;
  const min = Math.min(...closes), max = Math.max(...closes);
  const span = max - min || 1;
  const pts = closes.map((c, i) => {
    const x = pad + (i / (closes.length - 1)) * (w - pad * 2);
    const y = h - pad - ((c - min) / span) * (h - pad * 2);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(' ');
  const color = change > 0.05 ? '#37d67a' : change < -0.05 ? '#ff5c72' : '#8494a8';
  return `<svg class="spark" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" aria-hidden="true">
    <polyline points="${pts}" fill="none" stroke="${color}" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round" opacity=".95"/>
  </svg>`;
}

function lineRow(l) {
  if (!l.ok) {
    return `<div class="line na">
      <span class="lbl">${l.def.label}<em>—</em></span>
      ${gaugeHtml(0, false)}
      <span class="prox">—<small>%</small></span>
      <span class="arrow none">·</span>
    </div>`;
  }
  const arrowChar = l.arrow === 'approach' ? '▲' : l.arrow === 'recede' ? '▼' : '·';
  const arrowText = l.arrow === 'approach' ? '접근' : l.arrow === 'recede' ? '이탈' : '유지';
  const distClass = l.dist > 0 ? 'pos' : 'neg';
  return `<div class="line">
    <span class="lbl" title="${l.def.label}선 ${fmt2(l.ma)}">${l.def.label}<em class="${distClass}">${signed(l.dist, 1)}%</em></span>
    ${gaugeHtml(l.prox, true)}
    <span class="prox">${l.prox}<small>%</small></span>
    <span class="arrow ${l.arrow}" title="${arrowText}">${arrowChar}<em>${arrowText}</em></span>
  </div>`;
}

function trendChip(entry) {
  const t = entry.trend;
  const cls = t === 'up' ? 'up' : t === 'down' ? 'down' : '';
  const icon = t === 'up' ? '↗' : t === 'down' ? '↘' : '→';
  const text = t === 'up' ? '상승' : t === 'down' ? '하락' : '횡보';
  return `<span class="chip ${cls}" title="최근 5거래일 ${signed(entry.trend_pct, 1)}%">${icon} ${text}</span>`;
}

function rsiChip(rsi) {
  if (rsi === null || rsi === undefined) return '<span class="chip">RSI —</span>';
  const cls = rsi >= 68 ? 'rsi-warn' : rsi <= 30 ? 'rsi-calm' : '';
  return `<span class="chip ${cls}" title="일봉 RSI(14)">RSI ${rsi.toFixed(1)}</span>`;
}

function cardHtml(m, live) {
  const e = m.entry;
  const chgCls = m.changePct > 0.005 ? 'up' : m.changePct < -0.005 ? 'down' : 'flat';
  const hot = m.best.prox >= 95;
  const closes = (e.closes || []).slice();
  if (live) closes.push(m.price);

  const bestChip = m.best.prox >= 0
    ? `<span class="chip best">최근접 ${m.best.prox}% · ${m.best.label}</span>`
    : '<span class="chip">데이터 부족</span>';

  return `<article class="card${hot ? ' hot' : ''}">
    <div class="card-head">
      <div class="ident">
        <span class="ticker">${m.ticker}</span>
        <span class="name">${e.name || ''}</span>
      </div>
      <div class="quote">
        <span class="price">${fmt2(m.price)}</span>
        <span class="chg ${chgCls}">${signed(m.changePct, 2)}%</span>
      </div>
    </div>
    <div class="card-sub">
      ${trendChip(e)}
      ${rsiChip(m.rsi)}
      ${bestChip}
      ${sparkSvg(closes, m.changePct)}
    </div>
    <div class="lines">
      ${m.lines.map(lineRow).join('')}
    </div>
  </article>`;
}

function statusHtml() {
  const zone = 'KST';
  const now = new Date().toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' });
  const asof = Object.values(S.data.tickers).find((t) => t.asof)?.asof;
  if (S.lastLiveAt) {
    const at = new Date(S.lastLiveAt).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' });
    const stale = Date.now() - S.lastLiveAt > 3 * 60000;
    const stamp = `${sessionLabel()} · ${asof} 종가 · ${at} ${zone} 갱신${stale ? ' (지연)' : ''}`;
    return { cls: 'live', text: '실시간 60초', stamp };
  }
  if (S.mode === 'fallback') {
    return { cls: 'fallback', text: '종가 기준', stamp: `실시간 연결 실패 · ${asof} 종가로 계산 (${now} ${zone})` };
  }
  return { cls: 'muted', text: '불러오는 중', stamp: '—' };
}

function render() {
  if (!S.data) return;

  const rows = allMetrics();
  const counts = {
    all: rows.length,
    near: rows.filter((m) => m.best.prox >= 95).length,
    approach: rows.filter((m) => m.approaching).length,
    rsi: rows.filter((m) => m.rsi >= 68).length,
  };

  document.querySelectorAll('[data-count]').forEach((el) => {
    el.textContent = counts[el.dataset.count] ?? 0;
  });

  $('#stats').innerHTML = `
    <div class="stat"><b>${counts.all}</b><span>전체 종목</span></div>
    <div class="stat hot"><b>${counts.near}</b><span>95%+ 초근접</span></div>
    <div class="stat up"><b>${counts.approach}</b><span>▲ 접근중</span></div>
    <div class="stat warn"><b>${counts.rsi}</b><span>RSI 68+</span></div>`;

  let list = rows.filter((m) => {
    if (S.filter === 'near') return m.best.prox >= 95;
    if (S.filter === 'approach') return m.approaching;
    if (S.filter === 'rsi') return m.rsi >= 68;
    return true;
  });

  if (S.sort === 'ticker') list.sort((a, b) => a.ticker.localeCompare(b.ticker));
  else if (S.sort === 'change') list.sort((a, b) => b.changePct - a.changePct);
  else list.sort((a, b) => (b.best.prox - a.best.prox) || a.ticker.localeCompare(b.ticker));

  $('#shown').textContent = `${list.length}개 표시`;

  const listEl = $('#list');
  if (!list.length) {
    listEl.innerHTML = '<div class="empty">조건에 맞는 종목이 없습니다</div>';
  } else {
    listEl.innerHTML = list.map((m) => cardHtml(m, Boolean(S.live[m.ticker]))).join('');
  }

  const status = statusHtml();
  const badge = $('#liveBadge');
  badge.className = `badge ${status.cls}`;
  badge.innerHTML = `<i class="dot"></i>${status.text}`;
  $('#stamp').textContent = status.stamp;
}

/* ---------------- 이벤트 ---------------- */
function bindEvents() {
  $('#refreshBtn').addEventListener('click', () => refreshLive(true));

  $('#filters').addEventListener('click', (ev) => {
    const btn = ev.target.closest('.chip-btn');
    if (!btn) return;
    S.filter = btn.dataset.filter;
    document.querySelectorAll('.chip-btn').forEach((b) => {
      const on = b === btn;
      b.classList.toggle('active', on);
      b.setAttribute('aria-pressed', String(on));
    });
    render();
  });

  $('#sortSel').addEventListener('change', (ev) => {
    S.sort = ev.target.value;
    render();
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') refreshLive();
  });
}

/* ---------------- 시작 ---------------- */
(async function init() {
  try {
    await loadData();
  } catch (err) {
    $('#list').innerHTML = `<div class="empty">기준 데이터를 불러오지 못했습니다.<br>${err.message}</div>`;
    return;
  }
  bindEvents();
  render();
  await refreshLive();
  schedule();
})();
