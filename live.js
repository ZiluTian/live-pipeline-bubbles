'use strict';
/*
 * live.js — dashboard for the live pipeline-bubble monitor (server.py).
 * Polls /api/snapshot?mode=<page mode> every 500 ms; draws four panels over
 * the last 2 min: requests in flight · KV cache · token throughput · latency.
 * The server can run both halves at once: /live polls the engine, /replay
 * drives a recorded trace (PAGE_MODE comes from the URL path).
 * Live mode: probe buttons POST /api/probe; the tail box follows the newest
 *   live probe; a "● REC" badge shows when the server is recording a trace.
 * Replay mode (server started with --replay TRACE): the probe buttons are
 *   replaced by a transport bar (play/pause, ±60 s, speed, scrub) that
 *   drives /api/replay; the panels show the recorded history up to the
 *   playback cursor.
 */

const WINDOW_S = 120;
const POLL_MS = 500;
const $ = s => document.querySelector(s);

let hist = [];
let serverInfo = {};
let lastNow = null;
let lastBubbles = null;
let tailId = null;
let mode = 'live';      // 'live' | 'replay' (from the snapshot)
let rep = null;         // latest replay state {playing, speed, pos_frac, ts, ...}
let scrubbing = false;  // suppress scrub-fill updates while the user drags

// One dashboard, two URLs: /live polls the engine, /replay drives the trace.
// The server can run both halves at once; the page path picks the half.
const PAGE_MODE = location.pathname.indexOf('/replay') === 0 ? 'replay' : 'live';
const SNAPSHOT_URL = '/api/snapshot?mode=' + PAGE_MODE;

/* ---------------- formatting ---------------- */

function fmt(n, d) {
  if (n == null) return '—';
  d = d || 0;
  return Number(n).toLocaleString('en-US', { maximumFractionDigits: d });
}
function fmtMs(x) {
  if (x == null) return '—';
  if (x < 10) return (x * 1000).toFixed(0) + ' ms';
  return x.toFixed(1) + ' s';
}
function fmtRate(x) { return x == null ? '—' : fmt(x) + ' tok/s'; }

/* ---------------- canvas helpers ---------------- */

function setupCanvas(canvas) {
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth, h = canvas.clientHeight;
  canvas.width = Math.max(1, w * dpr);
  canvas.height = Math.max(1, h * dpr);
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w, h };
}

function xFor(ts, t1, w) {
  const left = 48, right = w - 10;
  return left + (ts - (t1 - WINDOW_S)) / WINDOW_S * (right - left);
}

function drawGrid(ctx, w, h, t1, yMax, yFmt, gridEvery, yMap, ticks) {
  const left = 48, right = w - 10, top = 8, bottom = h - 16;
  const Y = yMap || (v => bottom - (v / yMax) * (bottom - top));
  ctx.clearRect(0, 0, w, h);
  ctx.font = '10.5px ui-monospace, monospace';
  // vertical time gridlines every 20 s
  ctx.strokeStyle = '#1a2234';
  ctx.fillStyle = '#5b6778';
  const t0 = Math.ceil((t1 - WINDOW_S) / 20) * 20;
  for (let t = t0; t <= t1; t += 20) {
    const x = xFor(t, t1, w);
    ctx.beginPath(); ctx.moveTo(x, top); ctx.lineTo(x, bottom); ctx.stroke();
    ctx.fillText('-' + Math.round(t1 - t) + 's', x + 3, h - 4);
  }
  // horizontal gridlines (uniform, or explicit tick values)
  const n = gridEvery || 4;
  const tickVals = ticks || Array.from({ length: n + 1 }, (_, i) => yMax * i / n);
  for (const v of tickVals) {
    const y = Y(v);
    if (y < top - 1 || y > bottom + 1) continue;
    ctx.strokeStyle = '#141a2a';
    ctx.beginPath(); ctx.moveTo(left, y); ctx.lineTo(right, y); ctx.stroke();
    ctx.fillText(yFmt(v), 4, y + 3);
  }
  return { top, bottom, left, right };
}

function seriesLine(ctx, pts, t1, w, h, key, color, width) {
  const left = 48, right = w - 10, top = 8, bottom = h - 16;
  ctx.strokeStyle = color;
  ctx.lineWidth = width || 1.6;
  ctx.beginPath();
  let started = false;
  for (const p of pts) {
    if (p[key] == null) { started = false; continue; }
    const x = xFor(p.ts, t1, w);
    const y = yMapFn(p[key]);
    if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
  }
  ctx.stroke();
}

function seriesArea(ctx, pts, t1, w, h, key, color, lineColor) {
  const left = 48, right = w - 10, top = 8, bottom = h - 16;
  ctx.beginPath();
  let started = false, firstX = 0;
  const ys = [];
  for (const p of pts) {
    if (p[key] == null) { continue; }
    const x = xFor(p.ts, t1, w);
    const y = yMapFn(p[key]);
    if (!started) { ctx.moveTo(x, y); firstX = x; started = true; } else ctx.lineTo(x, y);
    ys.push([x, y]);
  }
  if (!started) return;
  const lastX = xFor(pts[pts.length - 1].ts, t1, w);
  ctx.lineTo(lastX, bottom);
  ctx.lineTo(firstX, bottom);
  ctx.closePath();
  ctx.fillStyle = color;
  ctx.fill();
  if (lineColor) {
    ctx.strokeStyle = lineColor;
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    started = false;
    for (const [x, y] of ys) {
      if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
    }
    ctx.stroke();
  }
}

let yMaxCached = 1;
let yMapFn = v => v;   // per-panel value→y mapper, set by each draw*()

/* ---------------- panels ---------------- */

function drawReq(s) {
  const { ctx, w, h } = setupCanvas($('#pReq'));
  const t1 = s.ts, t0 = t1 - WINDOW_S;
  const pts = hist.filter(p => p.ts >= t0);
  const slots = serverInfo.max_running || 4;
  let m = slots + 1;
  for (const p of pts) m = Math.max(m, (p.running || 0) + (p.queue || 0) + 1);
  yMaxCached = Math.ceil(m);
  const ticks = yMaxCached <= 8 ? Array.from({ length: yMaxCached + 1 }, (_, i) => i) : null;
  drawGrid(ctx, w, h, t1, yMaxCached, v => fmt(Math.round(v)), 0, null, ticks);
  const left = 48, right = w - 10, top = 8, bottom = h - 16;
  const X = ts => xFor(ts, t1, w);
  const Y = v => bottom - (v / yMaxCached) * (bottom - top);
  // running (filled) + queue stacked on top
  const runningPts = pts.filter(p => p.running != null);
  if (runningPts.length > 1) {
    ctx.beginPath();
    ctx.moveTo(X(runningPts[0].ts), Y(0));
    for (const p of runningPts) ctx.lineTo(X(p.ts), Y(p.running || 0));
    ctx.lineTo(X(runningPts[runningPts.length - 1].ts), Y(0));
    ctx.closePath();
    ctx.fillStyle = 'rgba(59,130,246,.85)';
    ctx.fill();
    // queue stacked
    ctx.beginPath();
    ctx.moveTo(X(runningPts[0].ts), Y(runningPts[0].running || 0));
    for (const p of runningPts) ctx.lineTo(X(p.ts), Y((p.running || 0) + (p.queue || 0)));
    for (let i = runningPts.length - 1; i >= 0; i--) ctx.lineTo(X(runningPts[i].ts), Y(runningPts[i].running || 0));
    ctx.closePath();
    ctx.fillStyle = 'rgba(148,163,184,.45)';
    ctx.fill();
  }
  // slot limit
  ctx.strokeStyle = '#7d889e';
  ctx.setLineDash([5, 4]);
  ctx.beginPath(); ctx.moveTo(left, Y(slots)); ctx.lineTo(right, Y(slots)); ctx.stroke();
  ctx.setLineDash([]);
  ctx.fillStyle = '#7d889e';
  ctx.fillText(slots + ' slots', right - 44, Y(slots) - 4);
  // retraction ticks
  for (const p of pts) {
    if (p.retractedDelta && p.retractedDelta > 0) {
      ctx.fillStyle = '#ef4444';
      ctx.beginPath(); ctx.arc(X(p.ts), top + 3, 3, 0, 7); ctx.fill();
    }
  }
}

function drawKV(s) {
  const { ctx, w, h } = setupCanvas($('#pKV'));
  const t1 = s.ts, t0 = t1 - WINDOW_S;
  const pts = hist.filter(p => p.ts >= t0);
  let total = serverInfo.kv_total || 400491;
  for (const p of pts) if (p.kvTotal) total = Math.max(total, p.kvTotal);
  const chunk = serverInfo.chunk_prefill || 4096;
  yMaxCached = total;
  drawGrid(ctx, w, h, t1, total, v => (v / 1000).toFixed(0) + 'k', 4);
  const left = 48, right = w - 10, top = 8, bottom = h - 16;
  const X = ts => xFor(ts, t1, w);
  const Y = v => bottom - (v / total) * (bottom - top);
  const usedPts = pts.filter(p => p.kvUsed != null);
  // pool occupancy = active (in a pass) + cached (radix, evictable); free = total - occupancy
  const occ = p => Math.min(total, (p.kvUsed || 0) + (p.kvEvict || 0));
  if (usedPts.length > 1) {
    // headroom shade where the gate is closed (free < one chunk)
    ctx.beginPath();
    for (let i = 0; i < usedPts.length; i++) {
      const p = usedPts[i];
      const x = X(p.ts);
      const gateClosed = (p.kvAvail != null && p.kvAvail < chunk);
      if (i === 0) ctx.moveTo(x, gateClosed ? top : Y(occ(p)));
      else ctx.lineTo(x, gateClosed ? top : Y(occ(p)));
    }
    for (let i = usedPts.length - 1; i >= 0; i--) ctx.lineTo(X(usedPts[i].ts), Y(occ(usedPts[i])));
    ctx.closePath();
    ctx.fillStyle = 'rgba(245,158,11,.16)';
    ctx.fill();
    // radix-cache band, stacked above active
    ctx.beginPath();
    for (let i = 0; i < usedPts.length; i++) {
      const p = usedPts[i], x = X(p.ts);
      if (i === 0) ctx.moveTo(x, Y(p.kvUsed || 0)); else ctx.lineTo(x, Y(p.kvUsed || 0));
    }
    for (let i = usedPts.length - 1; i >= 0; i--) ctx.lineTo(X(usedPts[i].ts), Y(occ(usedPts[i])));
    ctx.closePath();
    ctx.fillStyle = 'rgba(148,163,184,.20)';
    ctx.fill();
    // active area (bottom)
    ctx.beginPath();
    ctx.moveTo(X(usedPts[0].ts), Y(0));
    for (const p of usedPts) ctx.lineTo(X(p.ts), Y(p.kvUsed || 0));
    ctx.lineTo(X(usedPts[usedPts.length - 1].ts), Y(0));
    ctx.closePath();
    ctx.fillStyle = 'rgba(139,92,246,.22)';
    ctx.fill();
    ctx.strokeStyle = '#8b5cf6';
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    for (let i = 0; i < usedPts.length; i++) {
      const p = usedPts[i];
      if (i === 0) ctx.moveTo(X(p.ts), Y(p.kvUsed || 0)); else ctx.lineTo(X(p.ts), Y(p.kvUsed || 0));
    }
    ctx.stroke();
    // stacked top (active + cached)
    ctx.strokeStyle = 'rgba(148,163,184,.85)';
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    let st0 = false;
    for (const p of usedPts) {
      const x = X(p.ts), y = Y(occ(p));
      if (!st0) { ctx.moveTo(x, y); st0 = true; } else ctx.lineTo(x, y);
    }
    ctx.stroke();
  }
  // gate line: occupancy >= total - chunk  <=>  free <= chunk
  const gate = total - chunk;
  ctx.strokeStyle = '#f59e0b';
  ctx.setLineDash([5, 4]);
  ctx.beginPath(); ctx.moveTo(left, Y(gate)); ctx.lineTo(right, Y(gate)); ctx.stroke();
  ctx.setLineDash([]);
  ctx.fillStyle = '#f59e0b';
  ctx.fillText('free ≥ ' + fmt(chunk) + ' (one chunk)', right - 190, Y(gate) - 4);
  // current label: true pool occupancy (active + cached) and free tokens
  const p = s;
  const occNow = occ(p);
  ctx.fillStyle = '#e2e8f0';
  ctx.font = '11.5px ui-monospace, monospace';
  ctx.fillText(fmt(occNow) + ' / ' + fmt(total) + ' (' + fmt(occNow / total * 100) + '%) · free ' + fmt(p.kvAvail != null ? p.kvAvail : 0), left + 4, top + 10);
}

function drawTok(s) {
  const { ctx, w, h } = setupCanvas($('#pTok'));
  const t1 = s.ts, t0 = t1 - WINDOW_S;
  const pts = hist.filter(p => p.ts >= t0);
  let m = 100;
  for (const p of pts) m = Math.max(m, p.decodeRate || 0);
  const nice = [50, 100, 150, 200, 300, 500, 750, 1000, 1500, 2000, 3000, 5000];
  yMaxCached = nice.find(v => v >= m) || Math.ceil(m / 500) * 500;
  drawGrid(ctx, w, h, t1, yMaxCached, v => fmt(v), 4);
  const left = 48, right = w - 10, top = 8, bottom = h - 16;
  yMapFn = v => bottom - Math.min(1, v / yMaxCached) * (bottom - top);
  // big-prefill windows (④): prompt tokens are batched at completion, so show
  // them as labeled spikes, not a competing line (label only the latest spike)
  let lastSpike = null;
  for (const p of pts) if (p.b4) lastSpike = p;
  for (const p of pts) {
    if (!p.b4) continue;
    const x = xFor(p.ts, t1, w);
    ctx.fillStyle = 'rgba(139,92,246,.14)';
    ctx.fillRect(x - 1.5, top, 3, bottom - top);
    if (p === lastSpike) {
      ctx.fillStyle = '#8b5cf6';
      ctx.fillText(fmt(p.promptTokRate) + ' tok', x + 5, top + 10);
    }
  }
  // idle band (⑤)
  ctx.fillStyle = 'rgba(120,130,150,.35)';
  for (const p of pts) {
    if (p.idleFrac == null) continue;
    const x = xFor(p.ts, t1, w);
    const bh = Math.min(bottom - top, p.idleFrac * (bottom - top) * 0.35);
    ctx.fillRect(x - 0.5, bottom - bh, 1.5, bh);
  }
  seriesArea(ctx, pts, t1, w, h, 'decodeRate', 'rgba(16,185,129,.25)', '#10b981');
  const p = s;
  ctx.fillStyle = '#e2e8f0';
  ctx.font = '11.5px ui-monospace, monospace';
  ctx.fillText('decode ' + (p.decodeRate == null ? '—' : fmt(p.decodeRate) + ' tok/s') +
    (p.promptTokRate ? ' · prompt Δ ' + fmt(p.promptTokRate) + ' tok' : ''), left + 4, top + 10);
}

function drawLat(s) {
  const { ctx, w, h } = setupCanvas($('#pLat'));
  const t1 = s.ts, t0 = t1 - WINDOW_S;
  const pts = hist.filter(p => p.ts >= t0);
  let m = 0.2;
  for (const p of pts) m = Math.max(m, p.avgTTFT || 0, p.avgITL || 0, p.avgE2E || 0);
  // log scale: ITL is ms, TTFT/E2E can be s — a linear axis hides one or the other
  const lo = 0.001, hi = Math.max(m * 1.25, 0.01);
  const top = 8, bottom = h - 16;
  const yOf = v => bottom - (Math.log10(Math.max(v, lo)) - Math.log10(lo)) /
    (Math.log10(hi) - Math.log10(lo)) * (bottom - top);
  yMapFn = v => yOf(v);
  const ticks = [0.005, 0.01, 0.05, 0.1, 0.5, 1, 5, 10, 30].filter(v => v >= lo && v <= hi);
  drawGrid(ctx, w, h, t1, hi, v => v < 1 ? Math.round(v * 1000) + 'ms' : v.toFixed(0) + 's', 0, yOf, ticks);
  seriesLine(ctx, pts, t1, w, h, 'avgTTFT', '#3b82f6', 1.8);
  seriesLine(ctx, pts, t1, w, h, 'avgITL', '#10b981', 1.8);
  seriesLine(ctx, pts, t1, w, h, 'avgE2E', '#8b5cf6', 1.8);
  ctx.font = '11.5px ui-monospace, monospace';
  ctx.fillStyle = '#3b82f6';
  ctx.fillText('TTFT ' + fmtMs(s.avgTTFT), 52, 18);
  ctx.fillStyle = '#10b981';
  ctx.fillText('ITL ' + fmtMs(s.avgITL), 140, 18);
  ctx.fillStyle = '#8b5cf6';
  ctx.fillText('E2E ' + fmtMs(s.avgE2E), 228, 18);
}

/* ---------------- chips / bubbles / label ---------------- */

const CHIPS = [
  ['running', 'running'],
  ['queue', 'queued ①'],
  ['kv', 'KV cache'],
  ['decode', 'decode tok/s (per-token)'],
  ['prefill', 'prompt Δ / window'],
  ['hit', 'cache hit'],
  ['done', 'completed / s'],
  ['ttft', 'TTFT (window)'],
  ['itl', 'ITL (window)'],
  ['e2e', 'E2E (window)'],
  ['retr', 'retracted'],
];

function buildChips() {
  $('#chips').innerHTML = CHIPS.map(([k, label]) =>
    `<span class="chip" id="chip-${k}"><span class="k">${label}</span><b>…</b></span>`).join('');
}

function setChip(k, html) {
  const el = document.getElementById('chip-' + k);
  if (el) el.querySelector('b').innerHTML = html;
}

function updateChips(s, info) {
  const slots = info.max_running || 4;
  setChip('running', `${fmt(s.running)} <span style="color:#5b6778">/ ${slots}</span>`);
  setChip('queue', fmt(s.queue));
  const occNow = Math.min(s.kvTotal || 0, (s.kvUsed || 0) + (s.kvEvict || 0));
  setChip('kv', s.kvTotal ? `${fmt(occNow)} <span style="color:#5b6778">/ ${fmt(s.kvTotal)} · ${fmt(occNow / s.kvTotal * 100)}% · free ${fmt(s.kvAvail != null ? s.kvAvail : '—')}</span>` : '—');
  setChip('decode', s.decodeRate == null ? '—' : fmt(s.decodeRate) + ' tok/s');
  setChip('prefill', s.promptTokRate == null ? '—' : fmt(s.promptTokRate) + ' tok');
  setChip('hit', s.hitRate == null ? '—' : (s.hitRate * 100).toFixed(1) + '%');
  setChip('done', s.completions == null ? '—' : s.completions.toFixed(1));
  setChip('ttft', fmtMs(s.avgTTFT));
  setChip('itl', fmtMs(s.avgITL));
  setChip('e2e', fmtMs(s.avgE2E));
  setChip('retr', fmt(s.retracted));
}

function updateBubbles(s) {
  if (!s.bubbles) return;
  for (let b = 1; b <= 6; b++) {
    const el = document.querySelector(`.bubble[data-b="${b}"]`);
    el.classList.toggle('active', !!s.bubbles['b' + b]);
    el.querySelector('[data-s]').textContent = (s.bubble_notes || {})['b' + b] || '';
  }
}

function updateEngineLabel(s) {
  const i = s.server_info || {};
  let host = s.engine || '';
  const ci = host.indexOf('://');
  if (ci >= 0) host = host.slice(ci + 3);
  const eng = i.version ? 'SGLang ' + i.version : 'engine';
  $('#engineLabel').textContent =
    `${eng} · ${i.model || s.model_id || 'model'} · TP=${i.tp != null ? i.tp : '?'} · ` +
    `KV ${fmt(i.kv_total)} tok · ${i.max_running || '?'} running slots · chunk ${fmt(i.chunk_prefill)} · ` +
    `${i.schedule_policy || '?'} · spec ${i.spec_draft || 0} draft` +
    ` · ${host}`;
  $('#srcHost').textContent = s.engine;
  if (s.mode === 'replay') {
    $('#liveDot').style.color = '#8b5cf6';
    $('#liveState').textContent = rep && rep.playing ? 'replay' : (rep && rep.ended ? 'replay · end' : 'replay · paused');
  } else {
    const ok = s.poll.ok && (s.poll.stale_ms == null || s.poll.stale_ms < 2500);
    $('#liveDot').style.color = ok ? '#22c55e' : '#ef4444';
    $('#liveState').textContent = ok ? 'live' : (s.history.length ? 'stale' : 'connecting');
  }
}

/* mode chrome: header tag, REC badge, probe vs transport visibility, blurb/footer */

function updateModeChrome(s) {
  const isRep = s.mode === 'replay';
  const tag = $('#modeTag');
  tag.textContent = isRep ? 'replay · recorded trace' : 'real engine · /metrics @ 2 Hz';
  tag.style.color = isRep ? '#8b5cf6' : '';
  tag.style.borderColor = isRep ? 'rgba(139,92,246,.45)' : '';
  $('#transport').hidden = !isRep;
  $('#probeBtns').style.display = isRep ? 'none' : '';
  const rec = s.record;
  $('#recBadge').hidden = !(!isRep && rec && rec.active);
  if (rec && rec.active) $('#recFile').textContent = rec.path || '';
  $('#blurb').innerHTML = isRep
    ? 'Offline <b>replay</b> of a recorded trace — the exact same pipeline ' +
      '(parse → aggregate → bubble flags) over the raw /metrics dumps captured at recording time. ' +
      'Probes are disabled (a trace has no engine to talk to); use the transport to scrub the session.'
    : 'Live view of a <b>SGLang scheduler</b>. Engine-level gauges arrive every 0.5&nbsp;s; the “probe” buttons send small synthetic requests so you can follow a <i>named</i> request through queue&nbsp;→&nbsp;prefill&nbsp;→&nbsp;decode in real time.';
  $('#srcNote').innerHTML = isRep
    ? 'Replayed trace: raw <code>sglang:*</code> dumps recorded from <span id="srcHost">…</span>, fed through the live pipeline at their recorded timestamps.'
    : 'Source: SGLang <code>sglang:*</code> gauges from <span id="srcHost">…</span>/metrics (0.5 s poll, read-only).';
}

/* ---------------- replay transport ---------------- */

function fmtClock(ts) { return new Date(ts * 1000).toLocaleTimeString('en-GB', { hour12: false }); }
function fmtDur(sec) {
  sec = Math.max(0, Math.round(sec || 0));
  return Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0');
}

function updateReplayUI() {
  if (!rep) return;
  $('#btnPlay').textContent = rep.playing ? '⏸' : (rep.ended ? '↻' : '▶');
  document.querySelectorAll('#speeds button').forEach(b =>
    b.classList.toggle('on', Math.abs(parseFloat(b.dataset.speed) - rep.speed) < 0.01));
  if (rep.ts != null && rep.start_ts != null && rep.end_ts != null) {
    const dur = rep.end_ts - rep.start_ts;
    $('#repTime').textContent = fmtDur(rep.pos_frac * dur) + ' / ' + fmtDur(dur) + ' · ' + fmtClock(rep.ts);
  }
  if (!scrubbing) $('#scrubFill').style.width = (rep.pos_frac * 100).toFixed(2) + '%';
}

function postReplay(body) {
  return fetch('/api/replay', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }).then(r => r.json()).catch(() => null);
}

function wireTransport() {
  $('#btnPlay').addEventListener('click', () => postReplay({ action: 'toggle' }));
  $('#btnBack').addEventListener('click', () => { if (rep && rep.ts != null) postReplay({ ts: rep.ts - 60 }); });
  $('#btnFwd').addEventListener('click', () => { if (rep && rep.ts != null) postReplay({ ts: rep.ts + 60 }); });
  document.querySelectorAll('#speeds button').forEach(b =>
    b.addEventListener('click', () => postReplay({ speed: parseFloat(b.dataset.speed) })));
  const scrub = $('#scrub');
  const fracFrom = e => {
    const r = scrub.getBoundingClientRect();
    return Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
  };
  scrub.addEventListener('pointerdown', e => {
    if (!rep || !rep.ready) return;
    scrubbing = true;
    scrub.setPointerCapture(e.pointerId);
    const f = fracFrom(e);
    $('#scrubFill').style.width = (f * 100).toFixed(2) + '%';
    postReplay({ frac: f });
    e.preventDefault();
  });
  scrub.addEventListener('pointermove', e => {
    if (!scrubbing) return;
    const f = fracFrom(e);
    $('#scrubFill').style.width = (f * 100).toFixed(2) + '%';
    postReplay({ frac: f });
  });
  const stop = () => { scrubbing = false; };
  scrub.addEventListener('pointerup', stop);
  scrub.addEventListener('pointercancel', stop);
}

/* ---------------- guided walkthrough (replay) ---------------- */

let steps = [];        // from the snapshot's replay.steps (server-detected)
let stepOpen = true;   // the walkthrough is on by default in replay; the card's
                       // ✕ closes it, and the "how it works" button in the
                       // transport (shown only while the card is closed)
                       // brings it back. Harmless in live: there are no steps
                       // and the replay branch never runs
let stepIdx = -1;
let dotsFor = -1;      // steps.length when the scrubber dots were last drawn

const KIND_INFO = {
  idle:       { label: 'idle',       bubbles: [5, 2], panel: 'pKV'  },
  arrival:    { label: 'arrival',    bubbles: [1, 2], panel: 'pReq' },
  admission:  { label: 'admission',  bubbles: [1, 2], panel: 'pReq' },
  queued:     { label: 'queue ①',    bubbles: [1],    panel: 'pReq' },
  decode:     { label: 'decode',     bubbles: [6],    panel: 'pTok' },
  completion: { label: 'completion', bubbles: [4, 2], panel: 'pTok' },
  retraction: { label: 'retraction', bubbles: [2],    panel: 'pReq' },
};

function narrate(s) {
  const i = serverInfo;
  const chunk = i.chunk_prefill || 4096;
  const slots = i.max_running || 4;
  const spec = i.spec_draft || 0;
  const st = s.stats || {};
  const pl = (x) => (x === 1 ? '' : 's');
  switch (s.kind) {
    case 'idle':
      return ['The engine is idle',
        `<b>⑤ idle:</b> no running requests, no queue — but the KV pool is not empty. ` +
        `${fmt(st.occ)} of ${fmt(st.total)} tokens (${st.total ? fmt(st.occ / st.total * 100) : 0}%) still hold ` +
        `<b>evictable radix-cache prefixes</b> from earlier conversations (grey band in the KV panel), so the next ` +
        `request's prefill will be mostly a cache hit. When this client is the engine's only load, the pauses ` +
        `<i>between</i> its tool calls look exactly like this.`];
    case 'arrival':
      return [`Concurrent arrival — ${st.n} request${pl(st.n)}`,
        `<b>${st.n === 1 ? 'A request arrives' : fmt(st.n) + ' requests arrive at the same time'}</b> ` +
        `and ${st.n === 1 ? 'is' : 'are all'} admitted at once: running slots are free ` +
        `and the KV gate (②) is open, so no queue forms (① stays off). What happens next is the heart of ` +
        `<b>continuous batching</b>: each prompt is prefilled in chunks of ≤ ${fmt(chunk)} tokens, and those chunks ` +
        `<i>share forward passes</i> with the one decode token every running stream produces — the <b>mixed pass</b>. ` +
        `All ${fmt(st.run)} streams progress in the same passes.`];
    case 'admission':
      return [`Admission from the queue`,
        `<b>${st.n} queued request${pl(st.n)} moved into the running batch.</b> Admissions happen pass by pass, under the ` +
        `${slots}-slot cap: a slot freed by a completion is filled from ① on the next pass. The queue drains one request ` +
        `per freed slot — and only while the KV gate (②) has room for a prefill chunk.`];
    case 'queued':
      return [`Requests are waiting (①)`,
        `<b>Up to ${st.qmax} request${pl(st.qmax)} queued</b> for ${st.dur}s, waiting for a free slot. Nothing moves until ` +
        `a slot frees <i>and</i> the KV gate (②) has room for a prefill chunk — the queue depth and the KV panel tell the ` +
        `same story from two sides. This is where the <code>queue_time</code> histogram accumulates.`];
    case 'decode': {
      const per = st.n ? ' ≈ ' + fmt(st.rate / st.n) + ' per stream' : '';
      const rate = st.rate == null ? 'decode in progress' : '~' + fmt(st.rate) + ' tok/s total' + per;
      return [`Steady-state decode${st.rate == null ? '' : ' · ' + fmt(st.rate) + ' tok/s'}`,
        `<b>${st.n ? '~' + st.n + ' stream' + pl(st.n) + ' in flight, ' : ''}${rate}.</b> Every forward pass produces up to ` +
        `one token <i>per stream</i> (speculative decoding tries ${spec} draft tokens and keeps whatever verifies). The ` +
        `pass's wall time is the <b>ITL for every stream in the batch</b> — which is exactly why the slot count is a ` +
        `throughput-vs-latency trade: more streams per pass → more tokens/second, slower passes.`];
    }
    case 'completion': {
      const tokLine = (st.tok || 0) >= 100
        ? `the counter jumps in this window (${fmt(st.tok)} prompt tokens)`
        : 'prompt tokens are batched into the counter <i>at completion</i>, so the ④ spike lands here — not when the prefill started';
      return [`Completion — ${st.n} request${pl(st.n)}`,
        `<b>${st.n} request${pl(st.n)} ${st.n === 1 ? 'finishes' : 'finish'}.</b> Two things to notice. (1) ${tokLine} — this is why the ④ big-prefill bubble ` +
        `lights up at the <i>end</i> of a request's life. (2) The finished requests' KV is <b>not freed</b> — it becomes ` +
        `radix-cache (evictable, grey band), so the next turn of those conversations is mostly a cache hit. The freed ` +
        `slot${st.n === 1 ? ' is' : 's are'} available immediately.`];
    }
    case 'retraction':
      return [`KV pressure — retraction`,
        `<b>${st.n} running request${pl(st.n)} ${st.n === 1 ? 'was' : 'were'} retracted</b> — pushed out of the running batch to make room for a ` +
        `prefill chunk (watch ②). Their KV is evicted to the cache, not discarded; they re-enter as prefill on a later ` +
        `pass. Retraction is the engine's admission control under memory pressure: it prefers to delay a running stream ` +
        `rather than stall a new one.`];
    default:
      return [s.kind, ''];
  }
}

function stepForTs(ts) {
  if (!steps.length || ts == null) return -1;
  let best = 0;
  for (let i = 0; i < steps.length; i++) {
    if (steps[i].start <= ts + 0.25) best = i; else break;
  }
  return best;
}

function clearHl() {
  document.querySelectorAll('.hl').forEach(el => el.classList.remove('hl'));
}

function applyHl(s) {
  clearHl();
  const info = KIND_INFO[s.kind] || {};
  (info.bubbles || []).forEach(b => {
    const el = document.querySelector(`.bubble[data-b="${b}"]`);
    if (el) el.classList.add('hl');
  });
  if (info.panel) {
    const p = document.getElementById(info.panel);
    if (p) p.closest('.panel').classList.add('hl');
  }
}

function renderStepCard() {
  const card = $('#stepCard');
  if (!stepOpen || !steps.length) {
    card.hidden = true;
    clearHl();
    // card closed -> offer the way back (only meaningful in replay)
    $('#btnWalk').hidden = !(mode === 'replay' && steps.length);
    $('#btnWalk').classList.remove('on');
    return;
  }
  const s = steps[stepIdx];
  if (!s) { card.hidden = true; return; }
  card.hidden = false;
  $('#btnWalk').hidden = true;   // the card is on -> no toggle needed
  $('#btnWalk').classList.remove('on');
  $('#stepCount').textContent = `step ${stepIdx + 1} / ${steps.length} · ${fmtClock(s.start)}–${fmtClock(s.end)}`;
  const [title, body] = narrate(s);
  $('#stepTitle').textContent = title;
  $('#stepBody').innerHTML = `<span class="k">${(KIND_INFO[s.kind] || {}).label || s.kind}</span>` + body;
  applyHl(s);
}

function renderStepDots() {
  if (dotsFor === steps.length) return;
  dotsFor = steps.length;
  const scrub = $('#scrub');
  scrub.querySelectorAll('.scrub-dot').forEach(d => d.remove());
  if (!steps.length || rep.start_ts == null || rep.end_ts == null) return;
  const dur = Math.max(1e-9, rep.end_ts - rep.start_ts);
  steps.forEach(s => {
    const dot = document.createElement('div');
    dot.className = 'scrub-dot';
    dot.style.left = (Math.max(0, Math.min(1, (s.start - rep.start_ts) / dur)) * 100).toFixed(3) + '%';
    dot.title = (KIND_INFO[s.kind] || {}).label || s.kind;
    dot.addEventListener('click', e => { e.stopPropagation(); postReplay({ ts: s.start }); });
    scrub.appendChild(dot);
  });
}

function wireWalkthrough() {
  $('#btnWalk').addEventListener('click', () => {
    if (mode !== 'replay' || !steps.length) return;
    stepOpen = true;   // the button only shows while the card is closed
    stepIdx = Math.max(0, stepForTs(rep && rep.ts));
    renderStepCard();
  });
  $('#stepClose').addEventListener('click', () => { stepOpen = false; renderStepCard(); });
  $('#stepPrev').addEventListener('click', () => {
    if (!steps.length) return;
    stepIdx = Math.max(0, stepIdx - 1);
    postReplay({ ts: steps[stepIdx].start });
    renderStepCard();
  });
  $('#stepNext').addEventListener('click', () => {
    if (!steps.length) return;
    stepIdx = Math.min(steps.length - 1, stepIdx + 1);
    postReplay({ ts: steps[stepIdx].start });
    renderStepCard();
  });
  $('#stepAuto').addEventListener('change', e => {
    if (e.target.checked) postReplay({ action: 'play', speed: 1 });
  });
}

/* ---------------- probes ---------------- */

async function fireProbe(kind, burst) {
  try {
    const r = await fetch('/api/probe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind, burst: burst || 1 }),
    });
    const j = await r.json();
    if (j.error) {
      document.querySelector('#probeTail .head').textContent = '⚠ ' + j.error;
    }
  } catch (e) { /* server unreachable */ }
}

function updateProbeTable(s) {
  if (s.mode === 'replay') {
    $('#probeTable tbody').innerHTML =
      '<tr><td colspan="9" style="color:#5b6778">probes are disabled in replay — a trace has no engine to talk to</td></tr>';
    tailId = null;
    return;
  }
  const rows = (s.probes || []).map(p => {
    const now = s.poll ? new Date().getTime() / 1000 : 0;
    const elapsed = p.live ? Math.max(0, (Date.now() / 1000 - p.submitted)).toFixed(1) + 's'
      : (p.done && p.submitted ? (p.done - p.submitted).toFixed(1) + 's' : '—');
    const status = p.status === 'waiting' ? 'queued ①' : p.status;
    return `<tr class="${p.live ? 'live' : ''}">
      <td class="mono">${p.id}</td><td>${p.kind}</td><td>${status}</td>
      <td class="mono">${fmt(p.prompt_tokens)}</td><td class="mono">${fmt(p.completion_tokens)}</td>
      <td class="mono">${fmtMs(p.ttft)}</td><td class="mono">${fmtMs(p.itl)}</td>
      <td class="mono">${fmtMs(p.e2e)}</td><td class="mono">${elapsed}</td></tr>`;
  }).join('');
  $('#probeTable tbody').innerHTML = rows ||
    '<tr><td colspan="9" style="color:#5b6778">no probes yet — press <b>+ probe</b></td></tr>';
  // follow the newest live probe (or the most recent one if none live)
  const live = (s.probes || []).find(p => p.live);
  const target = live || (s.probes || [])[0];
  if (target && (target.live || (target.done && Date.now() / 1000 - target.done < 60))) {
    if (target.id !== tailId) tailId = target.id;
  } else {
    tailId = null;
  }
}

async function pollTail() {
  if (!tailId) return;
  try {
    const r = await fetch('/api/probe/tail?id=' + encodeURIComponent(tailId));
    if (!r.ok) { tailId = null; return; }
    const t = await r.json();
    const head = `<div class="head"><span><b>${t.id}</b> · ${t.status}</span>` +
      (t.ttft != null ? `<span>TTFT ${fmtMs(t.ttft)}</span>` : '') +
      (t.chunks ? `<span>${t.chunks} chunks</span>` : '') + '</div>';
    $('#probeTail').innerHTML = head + '<div>' +
      (t.text || (t.status === 'waiting' ? 'waiting for the engine to admit this request (watch the queue gauge…)' : '')) +
      '</div>';
  } catch (e) { /* ignore */ }
}

/* ---------------- main loop ---------------- */

async function tick() {
  let s;
  try {
    s = await (await fetch(SNAPSHOT_URL)).json();
  } catch (e) { return; }
  mode = s.mode || 'live';
  rep = s.replay || null;
  steps = (rep && rep.steps) || [];
  updateModeChrome(s);
  if (mode === 'replay') {
    updateReplayUI();
    renderStepDots();
    if (stepOpen && rep.ts != null) {
      const idx = stepForTs(rep.ts);
      if (idx >= 0) stepIdx = idx;   // card follows the cursor
      renderStepCard();
    }
  }
  hist = s.history || [];
  serverInfo = s.server_info || {};
  lastNow = s.now;
  if (!hist.length) {
    $('#engineLabel').textContent = mode === 'replay'
      ? 'loading trace… ' + ((rep && rep.total) || 0) + ' polls recorded'
      : 'polling engine…';
    return;
  }
  updateEngineLabel(s);
  updateChips(s.now, serverInfo);
  updateBubbles(s);
  drawReq(s.now);
  drawKV(s.now);
  drawTok(s.now);
  drawLat(s.now);
  updateProbeTable(s);
  pollTail();
}

buildChips();
wireTransport();
wireWalkthrough();
$('#btnProbe').addEventListener('click', () => fireProbe('med', 1));
$('#btnBurst').addEventListener('click', () => fireProbe('med', 4));
$('#btnLong').addEventListener('click', () => fireProbe('long', 1));
setInterval(tick, POLL_MS);
setInterval(pollTail, 400);
tick();
