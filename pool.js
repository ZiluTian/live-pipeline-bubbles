/* Pipeline Bubbles — device-pool simulator (pool.html)
   A stripped-down model after LLMServingSim 2.0 (Cho et al., ISPASS 2026,
   arXiv:2602.23036): one server, two accelerators, a single runtime loop in
   which serving decisions (routing, batch formation, phase mapping) and
   hardware behavior (profile-based operator latency, three-state power,
   multi-tier memory) evolve together.

   No distributed setting: no other nodes, no network fabric. The only data
   movement is the intra-node KV handoff when prefill and decode live on
   different devices, and host-DRAM offload / prefix cache.

   All operator latencies, power states and pool sizes are ILLUSTRATIVE
   profiles — the paper's simulator ingests measured per-operator profiles.
   Story time: 1 tick = 1 ms, 40 ticks/s at 1×. */
(function () {
  'use strict';
  if (!document.getElementById('pool')) return;

  /* ------------------------------------------------------------- consts */
  var CHUNK = 4096;            // chunked-prefill budget per pass, per request
  var BUDGET = 8192;           // prefill batch token budget (2 requests)
  var SLOTS = 6;               // decode slots per device
  var GATE = 0.9;              // KV admission gate: 90% of device pool
  var LINK = 25;               // intra-node link, GB/s (PCIe 4.0 x16-class,
                               // as in the paper's A6000 config)
  var KVBYTES = 213e3;         // bytes of KV per token (FP8)
  var HOST_POOL = 120000;      // host DRAM tier, tokens
  var SYS = 2048;              // shared system-prompt prefix, tokens
  var HOST_PEN = 6;            // extra ms per decode pass with host-resident streams
  var WAKE = 30;               // standby -> active wake-up, ms
  var SLEEP_AFTER = 300;       // idle -> standby after this much empty time, ms
  var W_STANDBY = 20;          // watts, standby
  var TICKS_PER_SEC = 40;      // story ms per wall second at 1x
  var WARMUP = 2000;           // story ms simulated silently before first paint

  var CLASSES = {
    A: { label: 'compute-dense',  pRate: 0.0073, pOh: 4, dBase: 4, dRate: 2.75,
         kv: 80000, wAct: 700, wIdle: 80 },
    B: { label: 'bandwidth-dense', pRate: 0.0103, pOh: 4, dBase: 3, dRate: 1.5,
         kv: 36000, wAct: 450, wIdle: 50 }
  };

  function $(id) { return document.getElementById(id); }
  function fmt(n) { return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ','); }
  function kfmt(n) { return n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(n); }
  function tsec() { return 't=' + (S.now / 1000).toFixed(1) + 's'; }

  /* --------------------------------------------------------------- state */
  var S = {
    mode: 'split',             // 'all-a' | 'split' | 'all-b'  (phase mapping)
    hw: 'hetero',              // 'homog' | 'hetero'
    host: true,                // host DRAM tier on
    lambda: 2,                 // Poisson arrivals, req/s
    speed: 1, playing: true,
    now: 0, seq: 0, nextArrival: 50,
    queue: [],                 // fcfs prefill queue
    link: [],                  // FIFO handoffs
    pcache: false,             // system-prompt prefix resident on host tier
    energyMJ: 0,               // accumulated, millijoules
    tokTimes: [],              // story-ms of each output token
    completed: [],             // finished requests (capped)
    samples: [],               // {t, tps, w} every 100 ms
    linkWin: [],               // 0/1 every 100 ms (link busy)
    log: []
  };

  function mkDev(i) {
    return {
      i: i, cls: 'A', role: 'both',   // role: 'both' | 'P' | 'D' | 'idle'
      running: null,                  // active pass
      state: 'idle',                  // 'idle' | 'active' | 'waking' | 'standby'
      wake: null, lastWorkEnd: -1e9,
      inFlight: [], ready: [], decoders: [], hostDecoders: []
    };
  }
  var D0, D1;

  function pDev() { return S.mode === 'all-b' ? D1 : D0; }
  function dDev() { return S.mode === 'split' ? D1 : (S.mode === 'all-a' ? D0 : D1); }

  function log(line) {
    S.log.push(tsec() + '  ' + line);
    if (S.log.length > 40) S.log.shift();
  }

  /* ----------------------------------------------------------- workload */
  function sampleRequest() {
    var r = Math.random();
    var lo, hi;
    if (r < 0.45) { lo = 512; hi = 2048; }
    else if (r < 0.8) { lo = 2048; hi = 4096; }
    else { lo = 4096; hi = 8192; }
    var prompt = Math.round((lo + Math.random() * (hi - lo)) / 8) * 8;
    // ShareGPT-like: most replies are short, a few are long
    var rg = Math.random();
    if (rg < 0.6) { lo = 64; hi = 256; }
    else if (rg < 0.9) { lo = 256; hi = 512; }
    else { lo = 512; hi = 1024; }
    var maxGen = Math.round((lo + Math.random() * (hi - lo)) / 8) * 8;
    return { prompt: prompt, maxGen: maxGen, sys: Math.random() < 0.3 };
  }

  function pushArrival(p, m, sys) {
    S.seq += 1;
    var r = {
      id: S.seq, prompt: p, maxGen: m, sys: sys,
      prefilled: sys && S.pcache ? Math.min(SYS, p) : 0,   // cached prefix: no compute
      gen: 0, host: false,
      state: 'queue',
      arrived: S.now, prefillStart: null, prefillEnd: null,
      handoffStart: null, handoffEnd: null, admit: null,
      firstTok: null, done: null, dots: []
    };
    S.queue.push(r);
    return r;
  }

  /* --------------------------------------------------------- kv & power */
  function devUsage(dev) {
    var u = 0, i, r;
    for (i = 0; i < dev.inFlight.length; i++) u += dev.inFlight[i].prefilled;
    for (i = 0; i < dev.ready.length; i++) u += dev.ready[i].prompt;
    for (i = 0; i < dev.decoders.length; i++) { r = dev.decoders[i]; u += r.prompt + r.gen; }
    for (i = 0; i < dev.hostDecoders.length; i++) u += dev.hostDecoders[i].gen;
    return u;
  }
  function hostUsage() {
    var h = S.pcache ? SYS : 0, i, r;
    for (i = 0; i < D0.hostDecoders.length; i++) h += D0.hostDecoders[i].prompt;
    for (i = 0; i < D1.hostDecoders.length; i++) h += D1.hostDecoders[i].prompt;
    return h;
  }
  function devHasWork(dev) {
    if (dev.role === 'both') return dev.inFlight.length || dev.ready.length ||
      dev.decoders.length || dev.hostDecoders.length || S.queue.length;
    if (dev.role === 'P') return dev.inFlight.length || S.queue.length;
    if (dev.role === 'D') return dev.ready.length || dev.decoders.length ||
      dev.hostDecoders.length || S.link.length;
    return false;
  }
  function devPower(dev) {
    if (dev.running) return CLASSES[dev.cls].wAct;
    if (dev.state === 'standby') return W_STANDBY;
    if (dev.state === 'waking') return CLASSES[dev.cls].wAct;
    return CLASSES[dev.cls].wIdle;
  }

  /* ------------------------------------------------------------ planning */
  function finishOnePrefill(dev, r) {
    r.prefillEnd = S.now;
    if (dev.role === 'both') {
      dev.ready.push(r); r.state = 'ready';
    } else {
      var gb = r.prompt * KVBYTES / 1e9;
      var dur = Math.max(1, Math.round(gb * 1000 / LINK));
      S.link.push({ r: r, start: S.now, dur: dur, gb: gb });
      r.state = 'handoff'; r.handoffStart = S.now;
      log('r#' + r.id + ' prefill done → KV ' + kfmt(r.prompt) + ' tok (' +
        gb.toFixed(2) + ' GB) → handoff @ ' + LINK + ' GB/s');
      if (r.sys && !S.pcache) {
        S.pcache = true;
        log('system-prompt prefix (' + fmt(SYS) + ' tok) cached on host tier');
      }
    }
  }

  function formPrefillBatch(dev) {
    var items = [], i, r;
    for (i = 0; i < dev.inFlight.length && items.length < 2; i++) items.push(dev.inFlight[i]);
    while (items.length < 2 && S.queue.length) {
      r = S.queue[0];
      if (r.prefilled >= r.prompt) {            // fully cached / already done
        S.queue.shift();
        var ix = dev.inFlight.indexOf(r);
        if (ix >= 0) dev.inFlight.splice(ix, 1);
        finishOnePrefill(dev, r);
        continue;
      }
      var c = Math.min(CHUNK, r.prompt - r.prefilled);
      var add = 0;
      for (i = 0; i < items.length; i++) add += Math.min(CHUNK, items[i].prompt - items[i].prefilled);
      if (devUsage(dev) + add + c > CLASSES[dev.cls].kv * GATE) break;   // KV gate
      S.queue.shift();
      dev.inFlight.push(r);
      r.state = 'prefill';
      if (r.prefillStart == null) r.prefillStart = S.now;
      items.push(r);
    }
    return items.length ? items : null;
  }

  function startPrefill(dev, items) {
    var C = CLASSES[dev.cls], total = 0, i, r;
    var chunks = [];
    for (i = 0; i < items.length; i++) {
      r = items[i];
      var c = Math.max(0, Math.min(CHUNK, r.prompt - r.prefilled));
      chunks.push(c); total += c;
    }
    if (!total) return null;                       // nothing left to compute
    var dur = Math.max(1, Math.round(C.pOh + total * C.pRate));
    dev.running = { kind: 'P', start: S.now, dur: dur, items: items, chunks: chunks };
    log(dev.iName(dev) + ': prefill batch ' +
      items.map(function (x, j) { return 'r#' + x.id + ' (' + kfmt(chunks[j]) + ')'; }).join(' + ') +
      ' → ' + dur + ' ms');
    return dev.running;
  }

  function admitDecoders(dev) {
    while (dev.ready.length) {
      var b = dev.decoders.length + dev.hostDecoders.length;
      if (b >= SLOTS) break;
      var r = dev.ready[0];
      var gate = CLASSES[dev.cls].kv * GATE;
      if (devUsage(dev) + r.gen <= gate) {
        dev.ready.shift(); dev.decoders.push(r);
        r.state = 'decoding'; r.admit = S.now; r.host = false;
      } else if (S.host && hostUsage() + r.prompt <= HOST_POOL) {
        dev.ready.shift(); dev.hostDecoders.push(r);
        r.state = 'decoding'; r.admit = S.now; r.host = true;
        log('r#' + r.id + ' admitted via host tier — prompt ' + kfmt(r.prompt) +
          ' on DRAM, +' + HOST_PEN + ' ms/pass');
      } else break;
    }
    var nb = dev.decoders.length + dev.hostDecoders.length;
    if (!nb) return false;
    var C = CLASSES[dev.cls];
    var dur = Math.max(1, Math.round(C.dBase + C.dRate * nb +
      (dev.hostDecoders.length ? HOST_PEN : 0)));
    dev.running = { kind: 'D', start: S.now, dur: dur, b: nb, host: dev.hostDecoders.length };
    return true;
  }

  function tryStart(dev) {
    if (dev.role === 'idle') return;
    if (!devHasWork(dev)) return;
    if (dev.state === 'standby') {
      dev.state = 'waking'; dev.wake = S.now + WAKE;
      log(dev.iName(dev) + ': wake-up ' + WAKE + ' ms (standby → active)');
      return;
    }
    if (dev.state === 'waking') {
      if (S.now < dev.wake) return;
      dev.state = 'idle';
    }
    if (dev.role !== 'D') {
      var items = formPrefillBatch(dev);
      if (items) { startPrefill(dev, items); return; }
    }
    if (dev.role !== 'P') {
      admitDecoders(dev);
    }
  }

  /* ------------------------------------------------------------- ticking */
  function finishPrefill(dev, p) {
    for (var i = 0; i < p.items.length; i++) {
      var r = p.items[i];
      r.prefilled += p.chunks[i];
      if (r.prefilled >= r.prompt) {
        var ix = dev.inFlight.indexOf(r);
        if (ix >= 0) dev.inFlight.splice(ix, 1);
        finishOnePrefill(dev, r);
      }
    }
  }

  function finishDecode(dev, p) {
    var streams = dev.decoders.concat(dev.hostDecoders).slice();
    for (var i = 0; i < streams.length; i++) {
      var r = streams[i];
      r.gen += 1;
      if (r.firstTok == null) r.firstTok = S.now;
      r.dots.push(1);
      if (r.dots.length > 22) r.dots.shift();
      S.tokTimes.push(S.now);
      if (r.gen >= r.maxGen) {
        var list = r.host ? dev.hostDecoders : dev.decoders;
        var ix = list.indexOf(r);
        if (ix >= 0) list.splice(ix, 1);
        r.state = 'done'; r.done = S.now;
        var ttft = r.firstTok - r.arrived;
        var tpot = r.gen > 1 ? (r.done - r.firstTok) / (r.gen - 1) : 0;
        S.completed.push({ r: r, ttft: ttft, tpot: tpot, e2e: r.done - r.arrived });
        if (S.completed.length > 60) S.completed.shift();
        log('r#' + r.id + ' done · ' + r.gen + ' tok · TTFT ' + ttft +
          ' ms · TPOT ' + tpot.toFixed(1) + ' ms' + (r.host ? ' · host-resident' : ''));
      }
    }
  }

  function step1ms() {
    S.now += 1;
    // arrivals (Poisson)
    while (S.now >= S.nextArrival) {
      var a = sampleRequest();
      pushArrival(a.prompt, a.maxGen, a.sys);
      var dx = -Math.log(1 - Math.random()) * 1000 / S.lambda;
      S.nextArrival = S.now + Math.max(1, dx);
    }
    // link: FIFO handoffs
    if (S.link.length) {
      var h = S.link[0];
      if (S.now >= h.start + h.dur) {
        S.link.shift();
        h.r.state = 'ready'; h.r.handoffEnd = S.now;
        dDev().ready.push(h.r);
        log('r#' + h.r.id + ' KV landed on ' + dDev().iName(dDev()) + ' — ready for decode');
      }
    }
    // devices
    for (var d = 0; d < 2; d++) {
      var dev = d === 0 ? D0 : D1;
      if (dev.running && S.now >= dev.running.start + dev.running.dur) {
        if (dev.running.kind === 'P') finishPrefill(dev, dev.running);
        else finishDecode(dev, dev.running);
        dev.running = null;
        dev.lastWorkEnd = S.now;
        tryStart(dev);
      } else if (!dev.running) {
        tryStart(dev);
      }
      // power states
      if (dev.running) dev.state = 'active';
      else if (dev.state === 'waking' && S.now >= dev.wake) dev.state = 'idle';
      else if (!devHasWork(dev) && dev.state !== 'standby' &&
               dev.state !== 'waking' && S.now - dev.lastWorkEnd >= SLEEP_AFTER) {
        dev.state = 'standby';
        log(dev.iName(dev) + ' → standby (' + W_STANDBY + ' W)');
      }
      if (devHasWork(dev) || dev.running) dev.lastWorkEnd = S.now;
    }
    S.energyMJ += devPower(D0) + devPower(D1);
    if (S.tokTimes.length && S.tokTimes[0] < S.now - 6000) S.tokTimes.shift();
    if (S.now % 100 === 0) {
      var tps = 0;
      for (var i = S.tokTimes.length - 1; i >= 0 && S.tokTimes[i] > S.now - 5000; i--) tps++;
      S.samples.push({ t: S.now, tps: tps / 5, w: devPower(D0) + devPower(D1) });
      if (S.samples.length > 240) S.samples.shift();
      S.linkWin.push(S.link.length ? 1 : 0);
      if (S.linkWin.length > 50) S.linkWin.shift();
    }
  }

  /* -------------------------------------------------------- config / remap */
  function applyConfig(namelog) {
    // classes
    D0.cls = 'A';
    D1.cls = S.hw === 'hetero' ? 'B' : 'A';
    // drop any in-flight passes (a re-plan invalidates the current graph)
    D0.running = null; D1.running = null;
    // migrate in-flight prefills back to the queue (their chunks continue)
    [D0, D1].forEach(function (dev) {
      dev.inFlight.forEach(function (r) { r.state = 'queue'; S.queue.push(r); });
      dev.inFlight.length = 0;
    });
    // dedupe queue (order stable enough for a teaching model)
    var seen = {};
    S.queue = S.queue.filter(function (r) {
      if (seen[r.id]) return false; seen[r.id] = true; return true;
    });
    // ready / decoders migrate to the (new) decode device
    var target = dDev(), movedReady = {}, movedD = {}, movedH = {};
    [D0, D1].forEach(function (dev) {
      dev.ready.forEach(function (r) {
        if (movedReady[r.id]) return;
        dev.ready.splice(dev.ready.indexOf(r), 1);
        movedReady[r.id] = true;
        target.ready.push(r); r.state = 'ready';
      });
      dev.decoders.forEach(function (r) {
        if (movedD[r.id]) return;
        dev.decoders.splice(dev.decoders.indexOf(r), 1);
        movedD[r.id] = true; target.decoders.push(r); r.state = 'decoding';
      });
      dev.hostDecoders.forEach(function (r) {
        if (movedH[r.id]) return;
        dev.hostDecoders.splice(dev.hostDecoders.indexOf(r), 1);
        movedH[r.id] = true; target.hostDecoders.push(r); r.state = 'decoding';
      });
    });
    // in-flight handoffs: absorb (single-node, so they complete instantly)
    S.link.forEach(function (h) {
      h.r.state = 'ready'; h.r.handoffEnd = S.now;
      target.ready.push(h.r);
    });
    S.link.length = 0;
    // roles
    var pd = pDev(), dd = dDev();
    D0.role = D1.role = 'idle';
    if (pd === dd) { pd.role = 'both'; } else { pd.role = 'P'; dd.role = 'D'; }
    [D0, D1].forEach(function (dev) {
      dev.state = 'idle'; dev.wake = null; dev.lastWorkEnd = S.now;
    });
    if (namelog) {
      log('planner: ' + (S.hw === 'hetero' ? 'A compute-dense + B bandwidth-dense' : 'A + A homogeneous') +
        ' · mapping ' + policyName() + (S.host ? ' · host tier on' : ' · host tier off'));
    }
  }

  function policyName() {
    return S.mode === 'split' ? 'split (P→dev0, D→dev1)'
         : S.mode === 'all-a' ? 'all on dev0' : 'all on dev1';
  }

  function reset() {
    S.now = 0; S.seq = 0; S.nextArrival = 50;
    S.queue.length = 0; S.link.length = 0; S.completed.length = 0;
    S.samples.length = 0; S.linkWin.length = 0; S.tokTimes.length = 0;
    S.pcache = false; S.energyMJ = 0; S.log.length = 0;
    D0 = mkDev(0); D1 = mkDev(1);
    mkNames();
    applyConfig(true);
    for (var i = 0; i < WARMUP; i++) step1ms();
    render();
  }

  function mkNames() {
    D0.iName = function (d) { return 'dev' + d.i; };
    D1.iName = function (d) { return 'dev' + d.i; };
  }

  /* ------------------------------------------------------------ metrics */
  function stats() {
    var tps = 0;
    for (var i = S.tokTimes.length - 1; i >= 0 && S.tokTimes[i] > S.now - 5000; i--) tps++;
    tps /= 5;
    var last = S.completed.filter(function (c) {
      return c.r.done != null && c.r.done > S.now - 5000;
    }), tt = 0, tp = 0, n = 0;
    for (i = 0; i < last.length; i++) { tt += last[i].ttft; if (last[i].tpot) { tp += last[i].tpot; n++; } }
    var inSystem = S.queue.length + D0.inFlight.length + D1.inFlight.length +
      D0.ready.length + D1.ready.length + S.link.length +
      D0.decoders.length + D1.decoders.length + D0.hostDecoders.length + D1.hostDecoders.length;
    var lb = 0;
    for (i = 0; i < S.linkWin.length; i++) lb += S.linkWin[i];
    return {
      tps: tps,
      ttft: last.length ? tt / last.length : 0,
      tpot: n ? tp / n : 0,
      inSystem: inSystem,
      energy: S.energyMJ / 1000,
      power: devPower(D0) + devPower(D1),
      linkBusy: S.linkWin.length ? lb / S.linkWin.length * 100 : 0
    };
  }

  /* --------------------------------------------------------------- render */
  function devCard(dev) {
    var C = CLASSES[dev.cls];
    var pwr = devPower(dev);
    var pcls = dev.running ? 'pwr-active' : (dev.state === 'standby' ? 'pwr-standby' :
              (dev.state === 'waking' ? 'pwr-wake' : 'pwr-idle'));
    var head = '<div class="dev-head">' +
      '<span class="dev-name">dev ' + dev.i + '</span>' +
      '<span class="dev-class">' + C.label + '</span>' +
      '<span class="dev-role" title="phase mapping">' +
        (dev.role === 'both' ? 'P+D' : dev.role === 'idle' ? '—' : dev.role) + '</span>' +
      '<span class="dev-pwr ' + pcls + '"><i></i>' + pwr + ' W · ' +
        (dev.running ? 'active' : dev.state === 'standby' ? 'standby' :
         dev.state === 'waking' ? 'waking' : 'idle') + '</span></div>';

    var pass, prog = '';
    if (dev.running) {
      var p = dev.running;
      var name = p.kind === 'P' ? 'PREFILL' : 'DECODE';
      var detail = p.kind === 'P'
        ? p.items.map(function (x, j) { return 'r#' + x.id + ' ' + kfmt(p.chunks[j]); }).join(' + ')
        : p.b + ' stream' + (p.b === 1 ? '' : 's') + (p.host ? ' (' + p.host + ' host-resident)' : '') +
          ', one token each';
      pass = '<div class="dev-pass"><b class="k-' + p.kind + '">' + name + '</b> ' +
        '<small>' + detail + ' · ' + p.dur + ' ms</small></div>' +
        '<div class="dev-prog"><i style="width:' + ((S.now - p.start) / p.dur * 100).toFixed(1) + '%"></i></div>';
    } else if (dev.state === 'standby') {
      pass = '<div class="dev-pass"><b class="k-I">STANDBY</b> <small>' + W_STANDBY +
        ' W · wakes in ' + WAKE + ' ms on next work</small></div>';
    } else if (dev.state === 'waking') {
      pass = '<div class="dev-pass"><b class="k-I">WAKING</b> <small>' +
        (dev.wake - S.now) + ' ms left</small></div>';
    } else {
      pass = '<div class="dev-pass"><b class="k-I">IDLE</b> <small>' +
        (dev.role === 'idle' ? 'parked by the mapping policy' : 'no pass due') + '</small></div>';
    }

    var u = devUsage(dev), pct = Math.min(100, u / C.kv * 100);
    var kv = '<div class="dev-kv"><span class="dev-kv-label">KV ' + fmt(u) + ' / ' + fmt(C.kv) +
      ' · gate ' + Math.round(GATE * 100) + '%</span>' +
      '<div class="kvbar"><i style="width:' + pct.toFixed(2) + '%"></i><em style="left:' +
      (GATE * 100).toFixed(0) + '%"></em></div></div>';

    var misc = [];
    var nb = dev.decoders.length + dev.hostDecoders.length;
    misc.push('decoding ' + nb + '/' + SLOTS + (dev.hostDecoders.length ? ' (' + dev.hostDecoders.length + ' host)' : ''));
    if (dev.inFlight.length) {
      misc.push('in-flight ' + dev.inFlight.map(function (r) {
        return 'r#' + r.id + ' ' + Math.round(r.prefilled / r.prompt * 100) + '%';
      }).join(', '));
    }
    if (dev.ready.length) misc.push('ready ' + dev.ready.length);

    return '<div class="dev-card">' + head + pass + kv +
      (misc.length ? '<div class="dev-misc">' + misc.join(' · ') + '</div>' : '') + '</div>';
  }

  function linkCard() {
    var top = S.link[0];
    var body;
    if (S.mode !== 'split') {
      body = '<div class="link-note">idle — ' + policyName() + ': prefill and decode share one device, nothing to hand off</div>';
    } else if (top) {
      var h = top, frac = Math.min(1, (S.now - h.start) / h.dur);
      body = '<div class="link-live"><b>r#' + h.r.id + '</b> · ' + kfmt(h.r.prompt) +
        ' tok · ' + h.gb.toFixed(2) + ' GB — ' + Math.round(frac * 100) + '%</div>' +
        '<div class="dev-prog"><i style="width:' + (frac * 100).toFixed(1) + '%"></i></div>' +
        (S.link.length > 1 ? '<div class="link-note">queued behind: ' + (S.link.length - 1) +
          ' (one link, FIFO — handoffs serialize)</div>' : '');
    } else {
      body = '<div class="link-note">no handoff in flight · ' + fmt(Math.round(LINK * 1e3)) +
        ' MB/s · busy ' + Math.round(stats().linkBusy) + '% (5 s)</div>';
    }
    return '<div class="io-card"><div class="io-head">Intra-node link <small>PCIe 4.0 ×16-class · ' + LINK + ' GB/s</small></div>' +
      body + '</div>';
  }

  function hostCard() {
    if (!S.host) {
      return '<div class="io-card"><div class="io-head">Host tier <small>CPU DRAM</small></div>' +
        '<div class="link-note">off — DRAM is not in the serving path; the device pools are the only KV memory</div></div>';
    }
    var u = hostUsage(), frac = Math.min(1, u / HOST_POOL);
    var rows = [];
    if (S.pcache) rows.push('<span class="host-chip">system prompt ' + fmt(SYS) +
      ' cached · ' + fmt(SYS) + ' tok</span>');
    var off = D0.hostDecoders.concat(D1.hostDecoders);
    if (off.length) rows.push('<span class="host-chip warn">offloaded: ' +
      off.map(function (r) { return 'r#' + r.id + ' (' + kfmt(r.prompt) + ')'; }).join(', ') +
      ' · +' + HOST_PEN + ' ms/pass</span>');
    return '<div class="io-card"><div class="io-head">Host tier <small>CPU DRAM · ' +
      fmt(HOST_POOL) + ' tok</small></div>' +
      '<div class="kvbar"><i style="width:' + (frac * 100).toFixed(2) + '%"></i></div>' +
      '<div class="host-rows">' + (rows.length ? rows.join('') :
        '<span class="link-note">empty — prefix cache fills after the first system-prompt request</span>') +
      '</div></div>';
  }

  function reqRow(r) {
    var now = r.done != null ? r.done : S.now;
    var t = now - r.arrived;
    var q = (r.prefillStart || now) - r.arrived;
    var p = r.prefillEnd ? r.prefillEnd - (r.prefillStart || r.arrived)
           : (r.prefillStart ? now - r.prefillStart : 0);
    var ho = r.handoffEnd ? r.handoffEnd - r.handoffStart :
             (r.handoffStart ? now - r.handoffStart : 0);
    var dec = r.done ? r.done - (r.admit || now) : (r.admit ? now - r.admit : 0);
    if (t <= 0) t = 1;
    var seg = function (w, cls) {
      return w > 0 ? '<i class="seg-' + cls + '" style="width:' + (w / t * 100).toFixed(1) + '%"></i>' : '';
    };
    var chip = r.state === 'done' ? 'done' : r.state;
    var meta = kfmt(r.prompt) + (r.sys && r.prefilled >= SYS && r.prefilled === SYS ? ' · cached' : '') +
      ' → ' + r.gen + '/' + r.maxGen;
    var tail = r.state === 'done'
      ? 'TTFT ' + Math.round(r.firstTok - r.arrived) + ' ms · TPOT ' +
        (r.gen > 1 ? ((r.done - r.firstTok) / (r.gen - 1)).toFixed(1) : '—') + ' ms'
      : '';
    return '<div class="req-row"><span class="req-id">#' + r.id + '</span>' +
      '<span class="req-meta">' + meta + '</span>' +
      '<span class="req-chip c-' + chip + '">' + chip + '</span>' +
      '<span class="req-bar">' + seg(q, 'q') + seg(p, 'p') + seg(ho, 'h') + seg(dec, 'd') + '</span>' +
      '<span class="req-tail">' + tail + '</span></div>';
  }

  function reqList() {
    var live = [], i;
    for (i = 0; i < S.queue.length; i++) live.push(S.queue[i]);
    [D0.inFlight, D1.inFlight, S.link.map(function (x) { return x.r; }),
     D0.ready, D1.ready, D0.decoders, D1.decoders, D0.hostDecoders, D1.hostDecoders]
      .forEach(function (arr) { for (i = 0; i < arr.length; i++) live.push(arr[i]); });
    var rows = [];
    for (i = live.length - 1; i >= 0 && rows.length < 8; i--) rows.push(reqRow(live[i]));
    var done = S.completed.slice(-4).reverse();
    for (i = 0; i < done.length; i++) rows.push(reqRow(done[i].r));
    return rows.join('') || '<p class="empty-note">no requests yet</p>';
  }

  function sparkline(key, max, color) {
    var pts = S.samples.slice(-200);
    if (pts.length < 2) return '';
    var hi = Math.max(10, 0);
    for (var i = 0; i < pts.length; i++) hi = Math.max(hi, pts[i][key]);
    hi = Math.max(hi, max || 10);
    var str = '';
    for (i = 0; i < pts.length; i++) {
      var x = (i / (pts.length - 1) * 240).toFixed(1);
      var y = (44 - 2 - pts[i][key] / hi * 38).toFixed(1);
      str += (i ? ' ' : '') + x + ',' + y;
    }
    return '<svg viewBox="0 0 240 44" preserveAspectRatio="none" class="spark">' +
      '<polyline points="' + str + '" fill="none" stroke="' + color +
      '" stroke-width="1.5"/></svg>';
  }

  function render() {
    $('devList').innerHTML = devCard(D0) + devCard(D1);
    $('ioList').innerHTML = linkCard() + hostCard();
    $('reqList').innerHTML = reqList();
    var st = stats();
    $('statsRow').innerHTML =
      '<span>λ <b>' + S.lambda + '/s</b></span>' +
      '<span>in system <b>' + st.inSystem + '</b></span>' +
      '<span>throughput <b>' + st.tps.toFixed(0) + '</b> tok/s</span>' +
      '<span>TTFT̄ <b>' + (st.ttft ? Math.round(st.ttft) : '—') + '</b> ms</span>' +
      '<span>TPOT̄ <b>' + (st.tpot ? st.tpot.toFixed(1) : '—') + '</b> ms</span>' +
      '<span>energy <b>' + st.energy.toFixed(1) + '</b> J</span>' +
      '<span>power <b>' + st.power + '</b> W</span>' +
      '<span>link <b>' + Math.round(st.linkBusy) + '</b>%</span>';
    $('sparkTps').innerHTML = sparkline('tps', 120, '#3b82f6');
    $('sparkPow').innerHTML = sparkline('w', 100, '#f59e0b');
    $('tsTps').textContent = 'last 20 s · avg ' +
      (function () { var s = 0, n = 0; S.samples.slice(-200).forEach(function (x) { s += x.tps; n++; }); return n ? (s / n).toFixed(0) : '0'; })() + ' tok/s';
    $('tsPow').textContent = 'last 20 s · now ' + st.power + ' W';
    $('logList').innerHTML = S.log.slice(-9).map(function (l) {
      return '<span>' + l.replace(/</g, '&lt;') + '</span>';
    }).join('');
  }

  /* --------------------------------------------------------------- wiring */
  function syncSeg(segId, btn) {
    Array.prototype.forEach.call(document.querySelectorAll('#' + segId + ' button'), function (b) {
      b.classList.toggle('on', b === btn);
    });
  }
  Array.prototype.forEach.call(document.querySelectorAll('#hwSeg button'), function (b) {
    b.onclick = function () { S.hw = b.getAttribute('data-hw'); syncSeg('hwSeg', b); applyConfig(true); };
  });
  Array.prototype.forEach.call(document.querySelectorAll('#mapSeg button'), function (b) {
    b.onclick = function () { S.mode = b.getAttribute('data-mode'); syncSeg('mapSeg', b); applyConfig(true); };
  });
  Array.prototype.forEach.call(document.querySelectorAll('#hostSeg button'), function (b) {
    b.onclick = function () {
      S.host = b.getAttribute('data-host') === 'on';
      syncSeg('hostSeg', b);
      if (!S.host) {
        // host-resident streams come back on-device; pools may briefly over the gate
        [D0, D1].forEach(function (dev) {
          dev.hostDecoders.forEach(function (r) {
            r.host = false; dev.decoders.push(r);
          });
          dev.hostDecoders.length = 0;
        });
        S.pcache = false;
        log('host tier off — DRAM leaves the serving path; prefix cache dropped');
      } else {
        log('host tier on — DRAM joins the serving path (prefix cache + overflow)');
      }
    };
  });
  Array.prototype.forEach.call(document.querySelectorAll('#lamSeg button'), function (b) {
    b.onclick = function () {
      S.lambda = parseFloat(b.getAttribute('data-lambda'));
      S.nextArrival = S.now + 1000 / S.lambda;
      syncSeg('lamSeg', b);
      log('arrival rate → ' + S.lambda + ' req/s (Poisson)');
    };
  });
  Array.prototype.forEach.call(document.querySelectorAll('#speedSeg button'), function (b) {
    b.onclick = function () { S.speed = parseFloat(b.getAttribute('data-speed')); syncSeg('speedSeg', b); };
  });
  function setPlayBtn() {
    $('btnPlay').textContent = S.playing ? '⏸ Pause' : '▶ Play';
    $('btnPlay').setAttribute('aria-pressed', String(S.playing));
  }
  $('btnPlay').onclick = function () { S.playing = !S.playing; setPlayBtn(); };
  $('btnStep').onclick = function () {
    S.playing = false; setPlayBtn();
    var target = S.now + 100, i;
    for (i = 0; i < 2; i++) {
      var dev = i === 0 ? D0 : D1;
      if (dev.running) target = Math.min(target, dev.running.start + dev.running.dur);
    }
    if (S.link.length) target = Math.min(target, S.link[0].start + S.link[0].dur);
    target = Math.min(target, S.nextArrival);
    var guard = 0;
    while (S.now < target && guard++ < 20000) step1ms();
    if (S.now <= target) step1ms();
    render();
  };
  $('btnAdd').onclick = function () {
    var a = sampleRequest();
    pushArrival(a.prompt, a.maxGen, a.sys);
    render();
  };
  $('btnBurst').onclick = function () {
    for (var i = 0; i < 3; i++) { var a = sampleRequest(); pushArrival(a.prompt, a.maxGen, a.sys); }
    render();
  };
  $('btnReset').onclick = function () { reset(); };
  window.addEventListener('keydown', function (e) {
    var t = e.target;
    if (e.key === ' ' && t && !/INPUT|TEXTAREA|SELECT|BUTTON/.test(t.tagName)) {
      e.preventDefault(); S.playing = !S.playing; setPlayBtn();
    }
  });

  /* --------------------------------------------------------------- timer */
  var acc = 0;
  setInterval(function () {
    if (!S.playing) return;
    acc += 2 * S.speed;
    var n = Math.floor(acc);
    acc -= n;
    if (n <= 0) return;
    for (var i = 0; i < n; i++) step1ms();
    render();
  }, 50);

  /* --------------------------------------------------------------- start */
  D0 = mkDev(0); D1 = mkDev(1);
  mkNames();
  applyConfig(false);
  for (var w = 0; w < WARMUP; w++) step1ms();
  render();
})();
