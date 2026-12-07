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

/* 상단 요약 겸 필터 버튼 (3열 × 2줄) */
const STAT_DEFS = [
  { filter: 'all', label: '전체 종목', icon: '', cls: '' },
  { filter: 'buy', label: '매수 관심', icon: '🟢', cls: 'buy' },
  { filter: 'trim', label: '익절 검토', icon: '🔴', cls: 'trim' },
  { filter: 'near', label: '95%+', icon: '🔥', cls: 'hot' },
  { filter: 'approach', label: '접근중', icon: '▲', cls: 'up' },
  { filter: 'rsi', label: 'RSI 68+', icon: '⚠️', cls: 'warn' },
];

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
function sparkUrl(symbols) {
  return `https://query1.finance.yahoo.com/v7/finance/spark?symbols=${encodeURIComponent(symbols.join(','))}` +
    `&range=1d&interval=1m&includePrePost=true&_=${Date.now()}`;
}

const PROXIES = [
  (u) => `https://cors.tools/proxy?url=${encodeURIComponent(u)}`,
  (u) => `https://proxy.cors.dev/${u}`,
  (u) => `https://api.cors.lol/?url=${encodeURIComponent(u)}`,
  (u) => `https://api.allorigins.win/raw?url=${encodeURIComponent(u)}`,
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

async function fetchBatch(symbols) {
  const url = sparkUrl(symbols);
  for (const wrap of PROXIES) {
    try {
      const res = await fetchWithTimeout(wrap(url));
      if (!res || !res.ok) continue;
      const json = await res.json();
      const quotes = parseSpark(json);
      if (Object.keys(quotes).length) return quotes;
    } catch (e) {
      /* 다음 프록시 */
    }
  }
  return {};
}

// Yahoo spark 는 한 번에 20심볼까지만 받는다 → 15개씩 나누어 병렬 조회
async function fetchLive() {
  const all = Object.keys(S.data.tickers);
  const chunks = [];
  for (let i = 0; i < all.length; i += 15) chunks.push(all.slice(i, i + 15));

  const settled = await Promise.all(chunks.map((c) => fetchBatch(c)));
  const quotes = Object.assign({}, ...settled);
  const need = Math.max(5, Math.floor(all.length * 0.5));
  return Object.keys(quotes).length >= need ? quotes : null;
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

  let best = { prox: -1, label: '', dist: 0 };
  const lines = LINE_DEFS.map((def) => {
    const L = entry.lines && entry.lines[def.key];
    if (!L || !L.ok || !L.ma) return { def, ok: false };
    const dist = ((price - L.ma) / L.ma) * 100;
    const prox = Math.max(0, Math.min(100, Math.round(100 - Math.abs(dist))));
    const diff = Math.abs(dist) - Math.abs(L.dist5 ?? dist);
    let arrow = 'hold';
    if (diff < -0.03) arrow = 'approach';
    else if (diff > 0.03) arrow = 'recede';
    if (prox > best.prox) best = { prox, label: def.label, dist };
    return { def, ok: true, ma: L.ma, dist, prox, arrow };
  });

  const approaching = lines.some((l) => l.ok && l.arrow === 'approach');
  const high52 = num(entry.high52);
  const gap52 = high52 ? ((price - high52) / high52) * 100 : null;
  const m = { ticker, entry, price, changePct, lines, best, approaching, rsi: entry.rsi14, high52, gap52, trendPct: entry.trend_pct ?? 0 };
  m.tip = makeTip(m);
  return m;
}

/* ---------------- 모아의 매수·매도 팁 ----------------
 * 입력: 실시간 현재가, 150·300일/150·300주선 근접도와 ▲/▼, RSI(14), 52주 전고점 여력
 * 우선순위: 과열 익절 > 지지 초근접 매수 > 전고점 저항 > 지지선 하회 관망 > 근접/중립 코멘트
 */
function makeTip(m) {
  const rsi = m.rsi;
  const rsiTxt = rsi === null || rsi === undefined ? '—' : rsi.toFixed(1);
  const ok = m.lines.filter((l) => l.ok);
  const near = ok.find((l) => l.def.label === m.best.label) || null;
  const gap = m.gap52;
  const gapLabel = gap === null ? '' : `${gap > 0 ? '+' : ''}${gap.toFixed(1)}%`;
  const day150 = m.lines.find((l) => l.def.key === 'd150');
  const day300 = m.lines.find((l) => l.def.key === 'd300');
  const bothUnder = day150.ok && day300.ok && day150.dist < 0 && day300.dist < 0;
  const anyRecede = ok.some((l) => l.arrow === 'recede');
  const nearApproach = Boolean(near && near.arrow === 'approach');

  // 1) RSI 과열 → 익절
  if (rsi !== null && rsi !== undefined && rsi >= 68) {
    return { tone: 'hot', tag: '익절 검토', text: `🔴 과열 구간(RSI ${rsiTxt}) · 전고점 ${gapLabel} · 분할 익절 검토` };
  }

  // 2) 이평선 95%+ 초근접 + ▲ 접근 + RSI 여유 → 매수
  if (m.best.prox >= 95 && nearApproach && rsi !== null && rsi !== undefined && rsi < 60) {
    if (near && near.dist < 0) {
      return {
        tone: 'buy', tag: '매수 관심',
        text: `🟢 ${m.best.label}선 ${near.dist.toFixed(1)}% 아래 · 돌파 확인 후 분할매수 검토`,
      };
    }
    return {
      tone: 'buy', tag: '매수 관심',
      text: `🟢 ${m.best.label}선 지지 바짝 근접(${m.best.prox}%) · 반등 확인 후 분할매수 유효`,
    };
  }

  // 3) 전고점 저항 근접 + RSI 60+ → 익절 라인 점검
  if (gap !== null && gap >= -8 && rsi !== null && rsi !== undefined && rsi >= 60) {
    return { tone: 'trim', tag: '익절 검토', text: `🟡 전고점 저항 근접(${gapLabel}) · 익절 라인 미리 점검` };
  }

  // 4) 150·300일선 모두 아래 + ▼ 이탈 → 관망
  if (bothUnder && anyRecede) {
    return {
      tone: 'watch', tag: '관망',
      text: `🟠 150·300일선 하회 · 150일선까지 ${Math.abs(day150.dist).toFixed(1)}% 회복 필요`,
    };
  }

  // 5) 88%+ 근접 + ▲ 접근 (RSI 중립)
  if (m.best.prox >= 88 && nearApproach && near) {
    if (near.dist > 0) {
      return { tone: 'buy', tag: '매수 관심', text: `🟢 ${m.best.label}선 ${near.dist.toFixed(1)}% 위에서 접근 · 지지 확인 시 분할매수 관점` };
    }
    return { tone: 'neutral', tag: '관망', text: `🟡 ${m.best.label}선 ${Math.abs(near.dist).toFixed(1)}% 아래서 접근 · 돌파 확인 전 관망` };
  }

  // 6) 전고점 8% 이내
  if (gap !== null && gap >= -8) {
    return { tone: 'trim', tag: '익절 검토', text: `🟡 전고점 ${gapLabel} · 돌파 시도 구간, 익절선 점검` };
  }

  // 7) 모든 이평선 아래로 멀리
  if (ok.length && ok.every((l) => l.dist < 0) && m.best.prox < 60) {
    const d = near ? Math.abs(near.dist).toFixed(1) : '';
    return { tone: 'watch', tag: '관망', text: `🟠 주요 이평선 모두 아래 · ${m.best.label}선까지 ${d}% 회복 필요` };
  }

  // 8) 모든 이평선 위 → 추세 유지
  if (ok.length && ok.every((l) => l.dist > 0) && m.best.prox < 70 && near) {
    return { tone: 'neutral', tag: '중립', text: `⚪ 이평선 위 흐름 유지 · 최근접 ${m.best.label} ${near.dist.toFixed(1)}% · 눌림 대기` };
  }

  // 9) 기본: 지지/저항 거리
  if (near) {
    const side = near.dist > 0 ? '위' : '아래';
    return { tone: 'neutral', tag: '중립', text: `⚪ ${m.best.label}선 ${Math.abs(near.dist).toFixed(1)}% ${side} · 방향 확인 후 대응` };
  }
  return { tone: 'neutral', tag: '데이터 부족', text: '⚪ 이평선 데이터가 부족합니다' };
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
  // 지지/저항: 현재가가 그 선 위에 있으면 위에서 지지 확인, 아래에 있으면 아래에서 저항 돌파 시도
  const above = l.dist >= 0;
  const sideCls = above ? 'sup' : 'res';
  const sideTxt = above ? '지지' : '저항';
  const sideTitle = above
    ? `${l.def.label}선 위 · 위에서 내려와 지지 확인하는 자리`
    : `${l.def.label}선 아래 · 아래에서 올라와 저항 돌파를 시도하는 자리`;
  return `<div class="line">
    <span class="lbl" title="${l.def.label}선 ${fmt2(l.ma)} · 현재가 ${Math.abs(l.dist).toFixed(1)}% ${above ? '위' : '아래'}">${l.def.label}<span class="meta"><em class="${distClass}">${signed(l.dist, 1)}%</em><b class="side ${sideCls}" title="${sideTitle}">${sideTxt}</b></span></span>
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

function cardHtml(m, rank, live) {
  const e = m.entry;
  const chgCls = m.changePct > 0.005 ? 'up' : m.changePct < -0.005 ? 'down' : 'flat';
  const hot = m.best.prox >= 95;
  const closes = (e.closes || []).slice();
  if (live) closes.push(m.price);
  const bestChip = m.best.prox >= 0
    ? `<span class="chip best">최근접 ${m.best.prox}% · ${m.best.label} <b class="side ${m.best.dist >= 0 ? 'sup' : 'res'}">${m.best.dist >= 0 ? '지지' : '저항'}</b></span>`
    : '<span class="chip">데이터 부족</span>';

  const rankCls = rank === 1 ? 'top1' : rank === 2 ? 'top2' : rank === 3 ? 'top3' : '';

  return `<article class="card${hot ? ' hot' : ''}">
    <div class="card-head">
      <div class="ident">
        <span class="rank ${rankCls}" title="현재 필터·정렬 기준 ${rank}위" aria-label="순위 ${rank}">${rank}</span>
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
    <div class="tip ${m.tip.tone}"><span class="tip-tag">모아</span><span class="tip-text">${m.tip.text}</span></div>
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
    buy: rows.filter((m) => m.tip.tone === 'buy').length,
    trim: rows.filter((m) => m.tip.tone === 'hot' || m.tip.tone === 'trim').length,
  };

  $('#stats').innerHTML = STAT_DEFS.map((d) => {
    const on = S.filter === d.filter;
    const icon = d.icon ? `<i class="ic" aria-hidden="true">${d.icon}</i>` : '';
    return `<button class="stat ${d.cls}${on ? ' active' : ''}" type="button" data-filter="${d.filter}" aria-pressed="${on}" aria-label="${d.label} ${counts[d.filter] ?? 0}종목 보기">` +
      `<b>${counts[d.filter] ?? 0}</b><span>${icon}${d.label}</span></button>`;
  }).join('');

  let list = rows.filter((m) => {
    if (S.filter === 'near') return m.best.prox >= 95;
    if (S.filter === 'approach') return m.approaching;
    if (S.filter === 'rsi') return m.rsi >= 68;
    if (S.filter === 'buy') return m.tip.tone === 'buy';
    if (S.filter === 'trim') return m.tip.tone === 'hot' || m.tip.tone === 'trim';
    return true;
  });

  if (S.sort === 'ticker') list.sort((a, b) => a.ticker.localeCompare(b.ticker));
  else if (S.sort === 'change') list.sort((a, b) => b.changePct - a.changePct);
  else list.sort((a, b) => (b.best.prox - a.best.prox) || a.ticker.localeCompare(b.ticker));

  const activeDef = STAT_DEFS.find((d) => d.filter === S.filter);
  if (activeDef && S.filter !== 'all') {
    $('#shown').innerHTML = `<span class="f-label">${activeDef.icon} ${activeDef.label}</span> ${list.length}개`;
  } else {
    $('#shown').textContent = `${list.length}개 표시`;
  }

  const listEl = $('#list');
  if (!list.length) {
    listEl.innerHTML = '<div class="empty">조건에 맞는 종목이 없습니다</div>';
  } else {
    listEl.innerHTML = list.map((m, i) => cardHtml(m, i + 1, Boolean(S.live[m.ticker]))).join('');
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

  // 상단 요약 버튼: 누르면 그 조건만, 같은 버튼을 다시 누르면 전체로
  $('#stats').addEventListener('click', (ev) => {
    const btn = ev.target.closest('.stat[data-filter]');
    if (!btn) return;
    const next = btn.dataset.filter;
    S.filter = (S.filter === next && next !== 'all') ? 'all' : next;
    render();
    focusResults();
  });

  $('#sortSel').addEventListener('change', (ev) => {
    S.sort = ev.target.value;
    render();
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') refreshLive();
  });
}

/* ---------------- 필터 후 카드 상단으로 ---------------- */
function focusResults() {
  const list = $('#list');
  if (!list) return;
  const rect = list.getBoundingClientRect();
  const vh = window.innerHeight || document.documentElement.clientHeight;
  // 카드 상단이 화면 위·아래로 벗어났거나 너무 아래에 있으면 맨 위로 부드럽게
  if (rect.top < 8 || rect.top > vh * 0.55) {
    list.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
}

/* ---------------- PWA (설치 · 오프라인) ---------------- */
let installPrompt = null;

function setupPwa() {
  if ('serviceWorker' in navigator) {
    const registerSw = () => {
      navigator.serviceWorker.register('service-worker.js').catch(() => {});
    };
    // load 이벤트가 이미 지나갔을 수 있으므로 readyState를 확인해 바로 등록
    if (document.readyState === 'complete') registerSw();
    else window.addEventListener('load', registerSw, { once: true });
  }

  const btn = $('#installBtn');
  window.addEventListener('beforeinstallprompt', (ev) => {
    ev.preventDefault();
    installPrompt = ev;
    if (btn) btn.hidden = false;
  });
  window.addEventListener('appinstalled', () => {
    installPrompt = null;
    if (btn) btn.hidden = true;
  });
  if (btn) {
    btn.addEventListener('click', async () => {
      if (!installPrompt) return;
      installPrompt.prompt();
      try { await installPrompt.userChoice; } catch (e) { /* 무시 */ }
      installPrompt = null;
      btn.hidden = true;
    });
  }
  if (window.matchMedia('(display-mode: standalone)').matches) {
    document.documentElement.classList.add('standalone');
  }
}

/* ---------------- 시작 ---------------- */
(async function init() {
  setupPwa();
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
