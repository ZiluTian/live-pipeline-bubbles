/* Pipeline Bubbles — scheduler simulator (sim.html)
   Companion to Chapter 02. Vanilla JS, no deps.

   Models the reference engine's event loop: fcfs, 4 running slots,
   4,096-token chunk budget, 400,491-token KV pool (admission gate at 90%),
   separate or mixed passes.

   Pass costs are ILLUSTRATIVE — one tick reads as ~1 ms of story time:
   prefill is a compute-bound chunk (cost grows with tokens), decode is a
   bandwidth-bound one-token-per-stream pass, a mixed pass pays both in a
   single pass, and every pass carries a small launch/sync overhead.
   The reference engine's metrics are the ground truth; this page is a
   teaching model. Retraction (Chapter 4) is not modeled. */
(function () {
  'use strict';
  if (!document.getElementById('sim')) return;

  /* ------------------------------------------------------------- consts */
  var CHUNK = 4096;            // chunked-prefill budget: tokens per prefill pass
  var SLOTS = 4;               // max_running_requests
  var POOL = 400491;           // KV pool, tokens
  var GATE = 0.9;              // ② admission gate: usage must stay below this
  var OH = 2;                  // per-pass overhead ticks (launch + TP sync + plan)
  var TICKS_PER_SEC = 40;      // wall rate at 1x (1 tick ≈ 1 ms of story)

  function costP(chunk) { return Math.max(4, Math.round(28 * chunk / CHUNK)) + 2; }
  function costD(b) { return 4 + 3 * b; }

  function $(id) { return document.getElementById(id); }
  function fmt(n) { return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ','); }
  function sfx(n, singular, plural) { return n + ' ' + (n === 1 ? singular : plural); }

  /* --------------------------------------------------------------- state */
  var S = { mode: 'separate', passNo: 0, tick: 0, playing: true, speed: 1 };

  function mkReq(id, prompt, maxGen, gen, arrivedTick) {
    return {
      id: id, prompt: prompt, maxGen: maxGen,
      prefilled: prompt, gen: gen,            // seeds arrive already mid-decode
      state: 'running', arrivedTick: arrivedTick,
      prefillDoneTick: null, dots: [], lastTokenTick: 0, gotLast: true,
      joinedAt: 0
    };
  }

  function seed() {
    S.passNo = 0; S.tick = 0; S.cur = null;
    S.seq = 3;
    S.running = [
      mkReq(1, 8000, 512, 148, -1),
      mkReq(2, 6400, 384, 96, -1),
      mkReq(3, 10240, 640, 232, -1)
    ];
    S.queue = [];
    S.arrivals = [
      { at: 1, prompt: 9000, maxGen: 512 },   // the chapter-02 trace request
      { at: 5, prompt: 4096, maxGen: 256 },
      { at: 9, prompt: 1808, maxGen: 192 }
    ];
    S.log = [];
    S.lastDone = null;
    S.recentTok = [];
  }

  /* -------------------------------------------------------- kv & admit */
  function kvUsed() {
    var u = 0, i, r;
    for (i = 0; i < S.running.length; i++) { r = S.running[i]; u += r.prompt + r.gen; }
    if (S.queue.length) {
      var h = S.queue[0];
      if (h.prefilled > 0 && h.prefilled < h.prompt) u += h.prefilled;
    }
    return u;
  }
  function inflightCount() {
    var h = S.queue[0];
    return (h && h.prefilled > 0 && h.prefilled < h.prompt) ? 1 : 0;
  }
  function canAdmit() { return S.running.length + inflightCount() < SLOTS; }
  function chunkIdxOf(req) { return Math.floor(req.prefilled / CHUNK) + 1; }
  function chunkCountOf(req) { return Math.ceil(req.prompt / CHUNK); }

  /* ------------------------------------------------------------ planning */
  // "prefill first": if there is prefill work (an in-flight chunk, or a new
  // chunk that passes the slot and KV gates), it runs. Otherwise decode.
  function nextPass() {
    var head = S.queue[0];
    var chunk = head ? Math.min(CHUNK, head.prompt - head.prefilled) : 0;
    var prefillReq = null, prefillChunk = 0;
    if (inflightCount() > 0) {                 // in-flight chunk keeps going
      prefillReq = head; prefillChunk = chunk;
    } else if (chunk > 0 && canAdmit() && kvUsed() + chunk <= POOL * GATE) {
      prefillReq = head; prefillChunk = chunk;  // ① slot + ② KV gate
    }
    var b = S.running.length;
    var base = { chunk: prefillChunk, req: prefillReq, b: b, chunkIdx: prefillReq ? chunkIdxOf(prefillReq) : 0 };
    if (S.mode === 'mixed' && prefillReq && b > 0) {
      base.kind = 'M'; base.dur = costP(prefillChunk) + costD(b) + OH;
      return base;
    }
    if (prefillReq) { base.kind = 'P'; base.dur = costP(prefillChunk) + OH; return base; }
    if (b > 0) { base.kind = 'D'; base.dur = costD(b) + OH; return base; }
    base.kind = 'I'; base.dur = 6; return base;
  }

  function shapeOf(p) {
    if (p.kind === 'P') return '[1, ' + fmt(p.chunk) + ', h]';
    if (p.kind === 'D') return '[' + p.b + ', 1, h]';
    if (p.kind === 'M') return '[1, ' + fmt(p.chunk + p.b) + ', h]';
    return '—';
  }

  /* ------------------------------------------------------------ ticking */
  function startPass() { S.cur = nextPass(); S.cur.done = 0; return S.cur; }

  function step() {
    S.tick += 1;
    while (S.arrivals.length && S.arrivals[0].at <= S.passNo) {
      var a = S.arrivals.shift();
      pushArrival(a.prompt, a.maxGen);
    }
    if (!S.cur) { startPass(); return; }
    S.cur.done += 1;
    if (S.cur.done >= S.cur.dur) {
      finishPass(S.cur);
      startPass();
    }
  }

  function pushArrival(prompt, maxGen) {
    S.seq += 1;
    S.queue.push({
      id: S.seq, prompt: prompt, maxGen: maxGen,
      prefilled: 0, gen: 0, state: 'queue', arrivedTick: S.tick,
      prefillDoneTick: null, dots: [], lastTokenTick: 0, gotLast: false,
      joinedAt: 0
    });
  }

  function stepToken(r) {
    r.gen += 1;
    r.gotLast = true;
    r.lastTokenTick = S.tick;
    r.dots.push(1);
    if (r.dots.length > 22) r.dots.shift();
    S.recentTok.push(S.tick);
    if (S.recentTok.length > 900) S.recentTok.shift();
    if (r.gen >= r.maxGen) {
      var ix = S.running.indexOf(r);
      if (ix >= 0) S.running.splice(ix, 1);
      r.state = 'done';
      S.lastDone = {
        id: r.id, gen: r.gen,
        ttft: (r.arrivedTick >= 0 && r.prefillDoneTick != null)
              ? r.prefillDoneTick - r.arrivedTick : null
      };
    }
  }

  function finishPass(p) {
    var i;
    if (p.kind === 'D' || p.kind === 'M') {
      var rs = S.running.slice();              // tokens: the running batch at pass start
      for (i = 0; i < rs.length; i++) stepToken(rs[i]);
    }
    if (p.kind === 'P') {
      for (i = 0; i < S.running.length; i++) markNoToken(S.running[i]);
    }
    if (p.kind === 'I') {
      for (i = 0; i < S.running.length; i++) markNoToken(S.running[i]);
    }
    if (p.kind === 'P' || p.kind === 'M') {
      p.req.prefilled += p.chunk;
      if (p.req.prefilled >= p.req.prompt) {   // prefill complete: join the decoders
        p.req.state = 'running';
        p.req.prefillDoneTick = S.tick;
        p.req.joinedAt = Date.now();
        S.running.push(p.req);
        S.queue.shift();
      }
    }
    S.passNo += 1;
    S.log.push(logEntry(p));
    if (S.log.length > 72) S.log.shift();
    S.cur = null;
    renderLists();
  }

  function markNoToken(r) {
    r.gotLast = false;
    r.dots.push(0);
    if (r.dots.length > 22) r.dots.shift();
  }

  function logEntry(p) {
    var e = { no: S.passNo, kind: p.kind, dur: p.dur, shape: shapeOf(p) };
    if (p.kind === 'P') {
      e.detail = '#' + p.req.id + ' · chunk ' + p.chunkIdx + '/' + chunkCountOf(p.req) +
        ' · ' + fmt(p.chunk) + ' tokens · ' + sfx(p.b, 'decoder', 'decoders') + ' wait';
    } else if (p.kind === 'D') {
      e.detail = sfx(p.b, 'stream', 'streams') + ' · one token each';
    } else if (p.kind === 'M') {
      e.detail = '#' + p.req.id + ' · chunk ' + p.chunkIdx + '/' + chunkCountOf(p.req) +
        ' + ' + sfx(p.b, 'decode tail', 'decode tails') + ' in one list';
    } else {
      e.detail = 'no work — bubble ⑤';
    }
    return e;
  }

  /* ------------------------------------------------------------- render */
  function queueBadge(q) {
    var head = S.queue[0] === q;
    if (head && q.prefilled > 0) {
      return '<span class="req-badge">in flight · chunk ' + chunkIdxOf(q) + '/' + chunkCountOf(q) + '</span>';
    }
    if (head && !canAdmit()) return '<span class="req-badge slot">waiting for slot ①</span>';
    if (head && kvUsed() + Math.min(CHUNK, q.prompt - q.prefilled) > POOL * GATE) {
      return '<span class="req-badge gate">KV gate ②</span>';
    }
    return '<span class="req-badge">queued</span>';
  }

  function queueCard(q) {
    var p = S.cur;
    var live = 0;
    if (p && (p.kind === 'P' || p.kind === 'M') && p.req === q) {
      live = p.done / p.dur * p.chunk;         // the in-flight chunk, mid-pass
    }
    var filled = q.prefilled + live;
    var pct = Math.min(100, filled / q.prompt * 100).toFixed(2);
    var cuts = '';
    for (var c = CHUNK; c < q.prompt; c += CHUNK) {
      cuts += '<span class="cut" style="left:' + (c / q.prompt * 100).toFixed(2) + '%"></span>';
    }
    var chunks = chunkCountOf(q);
    var sub;
    if (q.prefilled === 0 && q.prefilled + live === 0) {
      sub = '0 / ' + fmt(q.prompt) + ' prefilled · ' + chunks + ' chunk' + (chunks === 1 ? '' : 's') + ' of 4,096';
    } else {
      sub = fmt(Math.round(filled)) + ' / ' + fmt(q.prompt) + ' prefilled · chunk ' +
        Math.min(chunkIdxOf(q) + 1, chunks) + ' of ' + chunks;
    }
    return '<div class="req q">' +
      '<div class="req-top"><span class="req-id">#' + q.id + '</span>' +
      '<span class="req-meta">prompt ' + fmt(q.prompt) + ' · out ' + q.maxGen + '</span>' +
      queueBadge(q) + '</div>' +
      '<div class="req-bar q"><i style="width:' + pct + '%"></i>' + cuts + '</div>' +
      '<div class="req-sub">' + sub + '</div>' +
      '</div>';
  }

  function runCard(r) {
    var pct = (r.gen / r.maxGen * 100).toFixed(2);
    var cur = S.cur;
    var badge;
    if (cur && (cur.kind === 'P' || cur.kind === 'I')) {
      // no decode token comes from this pass — count the wait out loud
      var wait = Math.max(0, S.tick - r.lastTokenTick);
      badge = '<span class="req-badge wait">⏸ waiting ' + wait + ' ms</span>';
    } else if (r.gotLast) {
      badge = '<span class="req-badge tok">+1 tok</span>';
    } else {
      badge = '<span class="req-badge">first token at end of this pass</span>';
    }
    var dots = r.dots.map(function (d) { return d ? '<b>●</b>' : '○'; }).join(' ');
    var joined = (Date.now() - r.joinedAt < 900) ? ' joined' : '';
    return '<div class="req r' + joined + '">' +
      '<div class="req-top"><span class="req-id">#' + r.id + '</span>' +
      '<span class="req-meta">out ' + r.gen + ' / ' + r.maxGen + '</span>' +
      badge + '</div>' +
      '<div class="req-bar r"><i style="width:' + pct + '%"></i></div>' +
      '<div class="req-dots">' + (dots || '—') + '</div>' +
      '</div>';
  }

  function renderGpu() {
    var p = S.cur, el = $('gpuCard');
    if (!p) {
      el.innerHTML = '<div class="gpu-head"><span class="gpu-kind k-I">IDLE</span></div>' +
        '<div class="gpu-shape">—</div>' +
        '<div class="gpu-foot">no pass in flight</div>';
      return;
    }
    var kindName = { P: 'PREFILL', D: 'DECODE', M: 'MIXED', I: 'IDLE' }[p.kind];
    var head = '<div class="gpu-head"><span class="gpu-kind k-' + p.kind + '">' + kindName + '</span>' +
      (p.kind === 'M' ? '<span class="gpu-mixnote">one list, both jobs</span>' : '') +
      '<span class="gpu-passno">pass ' + (S.passNo + 1) + ' · ' + p.dur + ' ms</span></div>';

    var shape = p.kind === 'I'
      ? '<div class="gpu-shape">—</div>'
      : '<div class="gpu-shape">' + shapeOf(p) +
        (p.kind === 'M' ? ' <small>= ' + fmt(p.chunk) + ' prefill + ' + p.b + ' tails</small>' : '') +
        '</div>';

    var comp = '';
    if (p.kind === 'P') {
      comp = '<div class="compo-seg compo-p" style="flex:1"><span>#' + p.req.id +
        ' · chunk ' + p.chunkIdx + ' · ' + fmt(p.chunk) + ' prompt tokens</span></div>';
    } else if (p.kind === 'D') {
      comp = S.running.slice(0, p.b).map(function (r) {
        return '<div class="compo-seg compo-d" style="flex:1"><span>#' + r.id + '</span></div>';
      }).join('');
    } else if (p.kind === 'M') {
      comp = '<div class="compo-seg compo-p" style="flex:' + p.chunk + '"><span>#' + p.req.id +
        ' · ' + fmt(p.chunk) + ' prefill</span></div>' +
        S.running.slice(0, p.b).map(function (r) {
          return '<div class="compo-seg compo-d" style="flex:1.6"><span>#' + r.id + '</span></div>';
        }).join('');
    }

    var foot;
    if (p.kind === 'P' && p.b > 0) {
      foot = '<div class="gpu-foot"><span class="pause">⏸</span> ' + sfx(p.b, 'decoder', 'decoders') +
        ' wait through this pass — <b>no decode tokens</b> until the next pass</div>';
    } else if (p.kind === 'M') {
      foot = '<div class="gpu-foot">one flat list: the chunk\'s tokens attend their own prompt; the ' +
        p.b + ' tail' + (p.b === 1 ? ' gets' : 's get') + ' its token at the end of <em>this</em> pass</div>';
    } else if (p.kind === 'D') {
      foot = '<div class="gpu-foot">' + sfx(p.b, 'stream', 'streams') + ', one token each — bandwidth-bound</div>';
    } else {
      foot = '<div class="gpu-foot">the loop ran and found nothing — bubble ⑤</div>';
    }

    var prog = '<div class="gpu-prog"><i style="width:' + (p.done / p.dur * 100).toFixed(1) + '%"></i></div>';
    el.innerHTML = head + shape + (comp ? '<div class="gpu-compo">' + comp + '</div>' : '') + prog + foot;
  }

  function renderLists() {
    $('queueList').innerHTML = S.queue.length
      ? S.queue.map(queueCard).join('')
      : '<p class="empty-note">empty — nothing queued (① off)</p>';
    $('queueCount').textContent = S.queue.length;
    $('runList').innerHTML = S.running.length
      ? S.running.map(runCard).join('')
      : '<p class="empty-note">none running — ⑥ light decode, or ⑤ idle</p>';
    $('runCount').textContent = S.running.length;
    renderTimeline();
    renderKv();
    renderStats();
    renderModeNote();
  }

  function renderTimeline() {
    var tl = $('timeline');
    tl.innerHTML = S.log.map(function (e) {
      var w = Math.max(8, Math.round(6 + e.dur * 0.9));
      return '<span class="tl tl-' + e.kind + '" style="width:' + w + 'px" title="pass ' +
        e.no + ' · ' + e.kind + ' · ' + e.shape + ' — ' + e.detail + '"></span>';
    }).join('');
    tl.scrollLeft = tl.scrollWidth;
  }

  function renderKv() {
    var u = kvUsed();
    $('kvFill').style.width = (u / POOL * 100).toFixed(2) + '%';
    $('kvLabel').textContent = 'KV pool · ' + fmt(u) + ' / ' + fmt(POOL) + ' tokens';
  }

  function renderStats() {
    var cutoff = S.tick - 180, n = 0, i;
    for (i = 0; i < S.recentTok.length; i++) if (S.recentTok[i] > cutoff) n++;
    var rate = (n / 180 * TICKS_PER_SEC).toFixed(1);
    var parts = [
      'pass <b>' + S.passNo + '</b>',
      'mode <b>' + S.mode + '</b>',
      'decode <b>' + rate + ' tok/s</b>'
    ];
    if (S.lastDone) {
      parts.push('last done <b>#' + S.lastDone.id + '</b> · ' +
        (S.lastDone.ttft != null ? 'TTFT ' + S.lastDone.ttft + ' ms · ' : '') +
        S.lastDone.gen + ' tok');
    }
    $('statsRow').innerHTML = parts.join(' · ');
  }

  function renderModeNote() {
    $('modeNote').innerHTML = S.mode === 'separate'
      ? '<b>Separate passes</b> (the reference engine): a pass carries one kind of work. While a ' +
        'prefill pass runs, every running decoder <em>waits</em> — no decode tokens until the next ' +
        'pass. Watch the ⏸ badges and the hollow ITL dots.'
      : '<b>Mixed passes</b> (<code>enable_mixed_chunk</code>): the chunk\'s prompt tokens and one ' +
        'decode tail per running stream go into <em>one</em> flat list, <code>[1, C+B, h]</code>. ' +
        'Tails get their token at the end of that same pass — one pass instead of two, but the chunk ' +
        'finishes later, so TTFT pays about one decode pass.';
  }

  // per-tick refresh: GPU progress, in-flight chunk fill, waiting counters
  function renderTick() {
    renderGpu();
    $('queueList').innerHTML = S.queue.length
      ? S.queue.map(queueCard).join('')
      : '<p class="empty-note">empty — nothing queued (① off)</p>';
    $('runList').innerHTML = S.running.length
      ? S.running.map(runCard).join('')
      : '<p class="empty-note">none running — ⑥ light decode, or ⑤ idle</p>';
  }

  /* ------------------------------------------------------------- wiring */
  function setPlayBtn() {
    $('btnPlay').textContent = S.playing ? '⏸ Pause' : '▶ Play';
    $('btnPlay').setAttribute('aria-pressed', String(S.playing));
  }

  function syncSeg(segId, active) {
    Array.prototype.forEach.call(document.querySelectorAll('#' + segId + ' button'), function (b) {
      b.classList.toggle('on', b === active);
    });
  }

  Array.prototype.forEach.call(document.querySelectorAll('#modeSeg button'), function (b) {
    b.onclick = function () {
      S.mode = b.getAttribute('data-mode');
      syncSeg('modeSeg', b);
      renderModeNote(); renderGpu();
    };
  });
  Array.prototype.forEach.call(document.querySelectorAll('#speedSeg button'), function (b) {
    b.onclick = function () {
      S.speed = parseFloat(b.getAttribute('data-speed'));
      syncSeg('speedSeg', b);
    };
  });
  $('btnPlay').onclick = function () { S.playing = !S.playing; setPlayBtn(); };
  $('btnStep').onclick = function () {
    S.playing = false; setPlayBtn();
    var p = S.cur || startPass();
    while (S.cur === p && p.done < p.dur) step();
    renderTick();
  };
  function addRandom() {
    pushArrival(
      Math.round((1500 + Math.random() * 10500) / 8) * 8,
      Math.round((128 + Math.random() * 384) / 16) * 16
    );
    renderTick();
  }
  $('btnAdd').onclick = addRandom;
  $('btnBurst').onclick = function () { addRandom(); addRandom(); addRandom(); };
  $('btnReset').onclick = function () {
    seed();
    startPass();
    renderLists();
    renderTick();
  };
  window.addEventListener('keydown', function (e) {
    var t = e.target;
    if (e.key === ' ' && t && !/INPUT|TEXTAREA|SELECT|BUTTON/.test(t.tagName)) {
      e.preventDefault();
      S.playing = !S.playing; setPlayBtn();
    }
  });

  /* --------------------------------------------------------------- timer */
  var acc = 0;
  setInterval(function () {
    if (!S.playing) return;
    acc += 2 * S.speed;                 // 2 ticks per 50 ms frame at 1x
    var n = Math.floor(acc);
    acc -= n;
    if (n <= 0) return;
    for (var i = 0; i < n; i++) step();
    renderTick();
  }, 50);

  /* --------------------------------------------------------------- start */
  seed();
  startPass();
  renderLists();
  renderTick();
})();
