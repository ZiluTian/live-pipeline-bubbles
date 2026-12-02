#!/usr/bin/env python3
"""
server.py — Pipeline Bubbles: live monitor for a running LLM inference engine.

Online mode (/live)
  * polls the engine's /metrics every N seconds (read-only, no impact on serving)
  * aggregates TP-rank duplicate series (take max) and sums label-split series
    (e.g. is_streaming) so every value is engine-level
  * derives per-window rates/averages from counter & histogram deltas
  * serves the live dashboard on http://<host>:<port>/live
  * can inject small synthetic "probe" requests (POST /api/probe) so you can
    watch a *named* request move through queue -> prefill -> decode in real time
  * --record TRACE.jsonl  appends every raw /metrics dump to a trace file, so a
    session can be replayed later, offline

Offline mode (/replay)
  * --replay TRACE.jsonl  replays a recorded trace through the *same* pipeline
    (no engine needed). The dashboard becomes a transport: play/pause, speed
    (1x..64x), ±60 s skips, and a scrub bar. Probes are disabled in replay.
  * a "how it works" walkthrough narrates the scheduling story step by step
    (arrivals, queueing, admissions, completions, steady decode, idle).

One process can run both modes at once:
    py server.py --engine http://h:30000 --replay traces/s1.jsonl
    -> /live (the engine) and /replay (the trace) side by side;
    / picks between the two. --no-engine disables the live half.

No third-party dependencies (Python 3 stdlib only).

Point it at any engine:
    py server.py --engine http://YOUR-HOST:PORT            # SGLang / any /metrics engine
    py server.py --engine http://h:30000 --model my-model  # pin the probe model
    py server.py --metrics metrics.vllm.json --port 9000   # remap metric names for other engines
    py server.py --engine http://h:30000 --record traces/s1.jsonl   # record a session
    py server.py --engine http://h:30000 --replay traces/s1.jsonl   # live + replay at once
    py server.py --replay traces/s1.jsonl --no-engine --speed 4    # replay only (4x)

Environment:
    SGLANG_BASE_URL  (or ENGINE_BASE_URL)  default engine base URL if --engine is not given

Defaults assume a SGLang engine on http://127.0.0.1:30000. To monitor a different
engine (vLLM, TGI, ...), pass --metrics with a JSON file that maps each *logical*
signal to that engine's Prometheus metric name — see metrics.example.json.
"""

import argparse
import bisect
import json
import os
import re
import sys
import threading
import time
import urllib.error
import urllib.request
from collections import deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

POLL = 0.5                 # default seconds between /metrics polls
HISTORY_MAX = 2400         # ~20 min at 2 Hz
LINE_RE = re.compile(r'^([a-zA-Z_:][\w:]*)(?:\{(.*)\})? ([-]?[\d.eE+]+|nan)$')
RANK_LABELS = {'tp_rank', 'pp_rank', 'moe_ep_rank', 'dp_rank', 'pid'}

# ---------------------------------------------------------------------------
# Logical signal -> (prometheus metric name, kind)
#
#   kind in {gauge, counter, hist_c, hist_s}
#     gauge  : latest value (rank-dup => max, label-split => sum)
#     counter: monotonic; deltas drive window rates
#     hist_c / hist_s : histogram _count / _sum (averages come from their deltas)
#
# These are the SGLang defaults. To target a different engine, pass --metrics
# with a JSON file {"logicalName": "engine_metric_name"} that overrides any of
# the values below. The dashboard only ever reads the *logical* names.
# ---------------------------------------------------------------------------
LOGICAL = {
    # gauges
    'running':       ('sglang:num_running_reqs', 'gauge'),
    'queue':         ('sglang:num_queue_reqs', 'gauge'),
    'retracted':     ('sglang:num_retracted_reqs', 'gauge'),
    'kvUsed':        ('sglang:kv_used_tokens', 'gauge'),
    'kvAvail':       ('sglang:kv_available_tokens', 'gauge'),
    'kvEvict':       ('sglang:kv_evictable_tokens', 'gauge'),
    'kvTotal':       ('sglang:max_total_num_tokens', 'gauge'),
    'usage':         ('sglang:token_usage', 'gauge'),
    'hitRate':       ('sglang:cache_hit_rate', 'gauge'),
    'genThroughput': ('sglang:gen_throughput', 'gauge'),
    'decodeSeqLens': ('sglang:decode_sum_seq_lens', 'gauge'),
    # counters
    'promptTok':     ('sglang:prompt_tokens_total', 'counter'),
    'genTok':        ('sglang:generation_tokens_total', 'counter'),
    'cachedTok':     ('sglang:cached_tokens_total', 'counter'),
    'evictTok':      ('sglang:evicted_tokens_total', 'counter'),
    'idleSec':       ('sglang:scheduler_idle_seconds_total', 'counter'),
    # histograms (count / sum)
    'e2eC':          ('sglang:e2e_request_latency_seconds_count', 'hist_c'),
    'e2eS':          ('sglang:e2e_request_latency_seconds_sum', 'hist_s'),
    'ttftC':         ('sglang:time_to_first_token_seconds_count', 'hist_c'),
    'ttftS':         ('sglang:time_to_first_token_seconds_sum', 'hist_s'),
    'itlC':          ('sglang:inter_token_latency_seconds_count', 'hist_c'),
    'itlS':          ('sglang:inter_token_latency_seconds_sum', 'hist_s'),
    'queueC':        ('sglang:queue_time_seconds_count', 'hist_c'),
    'queueS':        ('sglang:queue_time_seconds_sum', 'hist_s'),
}

KIND = {}        # actual metric name -> kind  (built from LOGICAL)
HIST_NAMES = set()  # histogram base names, for _bucket series


def _rebuild_maps():
    global KIND, HIST_NAMES
    KIND = {actual: kind for actual, kind in LOGICAL.values()}
    HIST_NAMES = set()
    for l in ('e2eC', 'ttftC', 'itlC', 'queueC'):
        HIST_NAMES.add(LOGICAL[l][0][:-len('_count')])


_rebuild_maps()


def load_metrics_override(path):
    """Merge a {logical: actual_metric_name} JSON file into LOGICAL."""
    with open(path) as f:
        ov = json.load(f)
    for logical, actual in ov.items():
        if logical not in LOGICAL:
            print(f'[server] metrics: unknown logical name {logical!r} ignored', file=sys.stderr)
            continue
        LOGICAL[logical] = (actual, LOGICAL[logical][1])
        print(f'[server] metrics: {logical} -> {actual}', file=sys.stderr)
    _rebuild_maps()


def fetch(url, timeout=6):
    with urllib.request.urlopen(url, timeout=timeout) as r:
        return r.read().decode('utf-8', 'replace')


def _parse_collapsed(text):
    """Series-level parse: {(name, canon): value} with rank-dup collapsed (max)."""
    series = {}
    for line in text.splitlines():
        if not line or line[0] == '#':
            continue
        m = LINE_RE.match(line)
        if not m:
            continue
        name, labels, raw = m.group(1), m.group(2) or '', m.group(3)
        kind = KIND.get(name)
        if kind is None and name.endswith('_bucket') and name[:-len('_bucket')] in HIST_NAMES:
            kind = 'bucket'
        if kind is None:
            continue
        try:
            val = float(raw)
        except ValueError:
            continue
        canon = ''
        if labels:
            keep = []
            for p in labels.split(','):
                if '=' in p:
                    k, v = p.split('=', 1)
                    if k not in RANK_LABELS:
                        keep.append(p)
            canon = ','.join(keep)
        key = (name, canon)
        if key in series:
            series[key] = max(series[key], val)   # rank duplicate
        else:
            series[key] = val
    return series


def aggregate(series):
    """Fold series into {name: value} (sum over label-split groups) plus
    bucket arrays {hist_name: [(le, count)]}, summed per bucket edge."""
    gauges = {}
    buckets = {}
    for (name, canon), val in series.items():
        if name.endswith('_bucket'):
            base = name[:-len('_bucket')]
            le = _le_from_labels(canon)
            if le is not None:
                arr = buckets.setdefault(base, {})
                arr[le] = arr.get(le, 0.0) + val   # sum across is_streaming etc.
            continue
        gauges[name] = gauges.get(name, 0.0) + val
    out_buckets = {}
    for base, arr in buckets.items():
        pts = sorted(arr.items(), key=lambda p: (p[0] == float('inf'), p[0]))
        out_buckets[base] = pts
    return gauges, out_buckets


def _le_from_labels(canon):
    for p in canon.split(','):
        if p.startswith('le='):
            v = p[3:].strip('"').strip("'")
            return float('inf') if v == '+Inf' else float(v)
    return None


class ReplaySource:
    """A recorded trace: JSONL of raw /metrics dumps (+ one session header).

    Line 1 (type "session"): {"ts", "engine", "model_id", "server_info"}
    Then one per poll:        {"ts": <poll epoch>, "type": "metrics", "text": <raw /metrics>}
    """

    def __init__(self, path):
        self.path = path
        self.engine = '(trace)'
        self.model_id = None
        self.server_info = {}
        self.records = []   # (ts, byte_offset)
        fh = open(path, 'rb')
        offset = 0
        for raw in fh:
            if raw.strip():
                try:
                    obj = json.loads(raw)
                except ValueError:
                    obj = None
                if isinstance(obj, dict):
                    if obj.get('type') == 'session':
                        self.engine = obj.get('engine') or self.engine
                        self.model_id = obj.get('model_id')
                        si = obj.get('server_info')
                        if isinstance(si, dict):
                            self.server_info = si
                    elif obj.get('type') == 'metrics' and 'ts' in obj and 'text' in obj:
                        self.records.append((float(obj['ts']), offset))
            offset += len(raw)
        fh.close()
        if not self.records:
            raise ValueError('no metrics records in ' + path)
        self.total = len(self.records)
        self.ts_list = [t for t, _ in self.records]
        self.start_ts = self.ts_list[0]
        self.end_ts = self.ts_list[-1]
        self.fh = open(path, 'rb')

    def read_text(self, i):
        """(ts, raw metrics text) for record i."""
        ts, off = self.records[i]
        self.fh.seek(off)
        obj = json.loads(self.fh.readline())
        return ts, obj.get('text', '')


class LiveMonitor:
    def __init__(self, engine_base, http_port, model_id=None, poll=POLL,
                 replay=None, speed=1.0, record_path=None, live_enabled=True):
        self.engine_base = engine_base.rstrip('/')
        self.http_port = http_port
        self.poll = poll
        self.live_enabled = live_enabled      # live half of the dual-mode server
        self.lock = threading.Lock()
        self.history = deque(maxlen=HISTORY_MAX)
        self.gauges = {}
        self.buckets = {}
        self.last_counters = None
        self.last_hist = None
        self.last_poll_ok = False
        self.last_poll_at = None
        self.start_at = time.time()
        self.server_info = {}
        self.model_id = model_id
        self.probes = {}
        self.probe_order = deque(maxlen=30)
        self.probe_seq = 0
        self._poll_thread = None
        # recording (live mode)
        self.record_path = record_path
        self._rec_fh = None
        # replay (offline mode)
        self.replay = replay
        self.replay_points = []
        self.replay_ready = False
        self._steps = []           # guided-walkthrough steps (replay only)
        if replay:
            self._rp_total = replay.total
            self._rp_ts = replay.ts_list
            self._rp_cursor = 0          # number of records "played"
            self._rp_playing = True
            self._rp_speed = max(0.25, min(64.0, float(speed)))
            self._rp_anchor_wall = time.time()
            self._rp_anchor_ts = replay.ts_list[0]

    # ---------------- engine info ----------------

    def refresh_server_info(self):
        # /get_server_info is SGLang-specific; treat it as optional.
        try:
            info = json.loads(fetch(self.engine_base + '/get_server_info', timeout=8))
            self.server_info = {
                'model': info.get('model_path'),
                'version': info.get('version'),
                'tp': info.get('tp_size'),
                'max_running': info.get('max_running_requests'),
                'kv_total': info.get('max_total_num_tokens'),
                'chunk_prefill': info.get('chunked_prefill_size'),
                'max_prefill_tokens': info.get('max_prefill_tokens'),
                'mem_fraction_static': info.get('mem_fraction_static'),
                'schedule_policy': info.get('schedule_policy'),
                'spec_draft': info.get('speculative_num_draft_tokens'),
                'attention_backend': info.get('attention_backend'),
            }
        except Exception as e:
            print(f'[server] /get_server_info unavailable (non-SGLang engine?): {e!r}', file=sys.stderr)
            self.server_info = {}
        # Auto-discover the model id (OpenAI-compatible) unless one was pinned.
        if not self.model_id:
            try:
                models = json.loads(fetch(self.engine_base + '/v1/models', timeout=8))
                data = models.get('data') or []
                self.model_id = data[0]['id'] if data else None
            except Exception as e:
                print(f'[server] /v1/models unavailable (probes may need --model): {e!r}', file=sys.stderr)

    # ---------------- metrics ingest (shared by live poll & replay) ----------------

    def _make_point(self, now, gauges, prev_c, prev_h, prev_ts=None):
        g = gauges

        def G(logical):
            return g.get(LOGICAL[logical][0])

        if prev_ts is None:
            prev_ts = self.history[-1]['ts'] if self.history else None
        dt = None
        win = {}
        if prev_c is not None and prev_ts:
            dt = now - prev_ts
            if dt > 0:
                def delta(logical):
                    a, b = prev_c.get(LOGICAL[logical][0]), g.get(LOGICAL[logical][0])
                    if a is None or b is None:
                        return None
                    d = b - a
                    return d if d >= 0 else None     # counter reset (engine restart)

                def rate(logical):
                    d = delta(logical)
                    return d / dt if d is not None else None

                def hist_avg(c_logical, s_logical):
                    ca, sa = delta(c_logical), delta(s_logical)
                    if ca and ca > 0 and sa is not None:
                        return sa / ca
                    return None

                win = {
                    'dt': dt,
                    'completions': delta('e2eC'),
                    'avgE2E': hist_avg('e2eC', 'e2eS'),
                    'ttftEvents': delta('ttftC'),
                    'avgTTFT': hist_avg('ttftC', 'ttftS'),
                    'avgITL': hist_avg('itlC', 'itlS'),
                    'avgQueue': hist_avg('queueC', 'queueS'),
                    # per-token decode rate: each generated token adds one ITL sample
                    'decodeRate': rate('itlC'),
                    # prompt/generation token counters are batched at request
                    # completion -> windowed spikes, not a continuous rate
                    'promptTokRate': rate('promptTok'),
                    'genTokRate': rate('genTok'),
                    'cachedRate': rate('cachedTok'),
                    'evictRate': rate('evictTok'),
                    'idleFrac': rate('idleSec'),
                    'retractedDelta': delta('retracted'),
                }
        return {
            'ts': now,
            'running': G('running'),
            'queue': G('queue'),
            'kvUsed': G('kvUsed'),
            'kvTotal': G('kvTotal'),
            'kvAvail': G('kvAvail'),
            'kvEvict': G('kvEvict'),
            'usage': G('usage'),
            'genThroughput': G('genThroughput'),
            'hitRate': G('hitRate'),
            'retracted': G('retracted'),
            'decodeSeqLens': G('decodeSeqLens'),
            **win,
        }

    def _flag_point(self, point, prior=None, info=None):
        """Bubble flags for a history point (b3 needs a lookback over history)."""
        if prior is None:
            prior = self.history
        info = info or self.server_info
        chunk = info.get('chunk_prefill') or 4096
        running = point.get('running') or 0
        queue = point.get('queue') or 0
        kv_avail = point.get('kvAvail')
        prompt_rate = point.get('promptTokRate')
        decode_rate = point.get('decodeRate')
        point['b1'] = queue > 0
        point['b2'] = kv_avail is not None and kv_avail < chunk
        point['b4'] = prompt_rate is not None and prompt_rate >= 2000
        point['b5'] = running == 0 and queue == 0
        point['b6'] = running > 0 and (decode_rate is None or decode_rate < 150)
        point['b3'] = False
        if running > 0:
            # deque has no slicing: materialize (C-level, cheap) then slice the
            # ~10 s before `point`. Replay passes a list, which slices directly.
            recent = (prior if isinstance(prior, list) else list(prior))[-21:-1]
            dr = [p.get('decodeRate') for p in recent if p.get('decodeRate') is not None]
            pr = [p.get('promptTokRate') for p in recent if p.get('promptTokRate')]
            if len(dr) >= 10 and sum(dr) / len(dr) > 250 and not pr:
                point['b3'] = True

    def bubbles(self, point, info=None):
        """Live bubble status for the latest point + human notes."""
        info = info or self.server_info
        chunk = info.get('chunk_prefill') or 4096
        running = point.get('running') or 0
        queue = point.get('queue') or 0
        kv_avail = point.get('kvAvail')
        prompt_rate = point.get('promptTokRate')
        decode_rate = point.get('decodeRate')
        out = {k: bool(point.get(k)) for k in ('b1', 'b2', 'b3', 'b4', 'b5', 'b6')}
        notes = {
            'b1': (f'{int(queue)} request(s) queued' + (f' for {int(info["max_running"])} slots' if info.get('max_running') else '')) if out['b1'] else 'queue clear',
            'b2': (f'only {int(kv_avail):,} free tokens < {chunk:,}-token chunk' if kv_avail is not None and kv_avail < chunk else 'gate open') if out['b2'] else 'gate open',
            'b3': 'decode dominant ~10 s, no prefill tokens (inferred)' if out['b3'] else 'no starvation signal',
            'b4': f'big prefill observed: ~{int(prompt_rate):,} prompt tok this window' if out['b4'] else 'no big prefill',
            'b5': 'engine idle' if out['b5'] else 'engine busy',
            'b6': f'light decode: {int(running)} req, {int(decode_rate or 0)} tok/s' if out['b6'] else 'decode batch normal',
        }
        return out, notes

    def _ingest(self, text, now):
        """Live-mode ingest: parse -> aggregate -> point -> history (all under lock)."""
        series = _parse_collapsed(text)
        gauges, buckets = aggregate(series)
        with self.lock:
            prev_c = self.last_counters
            prev_h = self.last_hist
            self.last_counters = gauges
            self.last_hist = {name: buckets.get(name, []) for name in HIST_NAMES}
            self.gauges = gauges
            self.buckets = buckets
            point = self._make_point(now, gauges, prev_c, prev_h)
            self._flag_point(point)
            self.history.append(point)
            self.last_poll_ok = True
            self.last_poll_at = now

    # ---------------- metrics poll (live mode) ----------------

    def _poll(self):
        try:
            text = fetch(self.engine_base + '/metrics', timeout=6)
            now = time.time()
            self._ingest(text, now)
            if self._rec_fh is not None:
                try:
                    self._rec_fh.write(json.dumps(
                        {'ts': now, 'type': 'metrics', 'text': text}) + '\n')
                    self._rec_fh.flush()
                except OSError as e:
                    print(f'[record] write failed: {e!r}', file=sys.stderr)
        except Exception as e:
            with self.lock:
                self.last_poll_ok = False
            print(f'[server] metrics poll failed: {e!r}', file=sys.stderr)

    # ---------------- replay (offline mode) ----------------

    def _replay_load(self):
        """Pre-ingest the whole trace into a points array (O(n), no clock)."""
        src = self.replay
        pts = []
        prev_c = None
        prev_h = None
        for i in range(src.total):
            ts, text = src.read_text(i)
            series = _parse_collapsed(text)
            gauges, buckets = aggregate(series)
            point = self._make_point(ts, gauges, prev_c, prev_h,
                                     prev_ts=pts[-1]['ts'] if pts else None)
            self._flag_point(point, prior=pts, info=src.server_info)
            pts.append(point)
            prev_c = gauges
            prev_h = {name: buckets.get(name, []) for name in HIST_NAMES}
        with self.lock:
            self.replay_points = pts
            self._steps = self._detect_steps(pts, info=src.server_info)
            self.replay_ready = True

    # ---------------- guided walkthrough (replay only) ----------------

    def _detect_steps(self, pts, info=None):
        """Turn the recorded points into a step-by-step account of what the
        scheduler did. Walks the timeline phase by phase and emits
        {kind, start, end, stats} steps: idle stretches, arrivals, queueing,
        admissions, steady decode, completions, and retractions. The UI
        narrates them in order. Robust to both clean bursts and a busy
        shared engine."""
        n = len(pts)
        if n < 10:
            return []
        info = info or self.server_info
        total = info.get('kv_total') or (pts[-1].get('kvTotal') or 0)

        def run(i):  return pts[i].get('running') or 0
        def que(i):  return pts[i].get('queue') or 0
        def retr(i): return pts[i].get('retractedDelta') or 0
        def ts(i):   return pts[i]['ts']

        def stats(a, b, kind, extra):
            """Window aggregates + the evidence the narration cites."""
            a, b = a, min(b, n - 1)
            sl = pts[a:b + 1]
            first, last = sl[0], sl[-1]
            st = dict(extra or {})
            st.update(
                dur=round(ts(b) - ts(a), 1),
                run=int(max((p.get('running') or 0) for p in sl)),
                qmax=int(max((p.get('queue') or 0) for p in sl)),
                kvAvail=last.get('kvAvail'),
                occ=min(total or 1, (last.get('kvUsed') or 0) + (last.get('kvEvict') or 0)),
                total=total,
                hit=last.get('hitRate'),
            )
            # counters are batched at completion -> window sums, not max rates
            st['tok'] = round(sum((p.get('promptTokRate') or 0) * (p.get('dt') or 0) for p in sl))
            st['gen'] = round(sum((p.get('genTokRate') or 0) * (p.get('dt') or 0) for p in sl))
            if kind in ('arrival', 'admission'):
                st['q'] = int(first.get('queue') or 0)
            if kind in ('completion', 'retraction'):
                st['retr'] = int(sum((p.get('retractedDelta') or 0) for p in sl))
            if kind == 'queued':
                st['qstart'] = int(first.get('queue') or 0)
                qs = [p.get('avgQueue') for p in sl if p.get('avgQueue')]
                st['qavg'] = round(sum(qs) / len(qs), 2) if qs else None
            if kind == 'decode':
                runs = [p.get('running') or 0 for p in sl]
                rates = [p.get('decodeRate') for p in sl if p.get('decodeRate')]
                st['n'] = int(round(sum(runs) / len(runs))) if runs else 0
                st['rate'] = round(sum(rates) / len(rates)) if rates else None
                itls = [p.get('avgITL') for p in sl if p.get('avgITL')]
                st['itl'] = round(1000 * sum(itls) / len(itls), 1) if itls else None
            return st

        steps = []

        def add(a, b, kind, extra):
            if b <= a:
                return None
            b = min(b, n - 1)
            steps.append({'kind': kind, 'start': ts(a), 'end': ts(b),
                          'stats': stats(a, b, kind, extra)})
            return steps[-1]

        # --- active runs: maximal ranges where running > 0 --------------
        runs = []
        i = 0
        while i < n:
            if run(i) > 0:
                j = i
                while j < n and run(j) > 0:
                    j += 1
                runs.append((i, j))          # [i, j)
                i = j
            else:
                i += 1

        # --- event points inside the trace (running / queue transitions) -
        events = []   # (idx, kind, extra)
        for k in range(1, n):
            r, q, pr, pq = run(k), que(k), run(k - 1), que(k - 1)
            if pr == 0 and r > 0:
                events.append((k, 'arrival', {'n': int(r)}))
            elif pr > 0 and r < pr:
                events.append((k, 'retraction' if retr(k) > 0 else 'completion',
                               {'n': int(pr - r)}))
            elif pr > 0 and r > pr:
                events.append((k, 'admission', {'n': int(r - pr)}))
            if pq == 0 and q > 0:
                events.append((k, 'queued', {'q': int(q)}))
            elif pq > 0 and q == 0:
                events.append((k, 'drain', {}))

        def events_in(a, b):
            return [(k, kd, ex) for (k, kd, ex) in events if a <= k < b]

        for (a, b) in runs:
            evs = [(k, kd, ex) for (k, kd, ex) in events_in(a, b) if k > a]
            # opening of the run: it started from idle (maximal run). If
            # requests were already queued, the beat is an admission, not an arrival.
            head_kind = 'admission' if (a > 0 and que(a - 1) > 0) else 'arrival'
            head_end = evs[0][0] if evs else b - 1
            add(a, head_end, head_kind, {'n': int(run(a))})
            # interior events, in order; decode fills the quiet gaps between them
            anchor = a + 1
            for (k, kd, ex) in evs:
                if kd == 'drain':
                    continue
                if kd == 'queued':
                    # the queued window lasts until the next drain/leaving the run
                    dend = b
                    for (k2, kd2, _) in evs:
                        if k2 > k and kd2 == 'drain':
                            dend = k2
                            break
                    add(k, dend, 'queued', ex)
                    anchor = dend
                    continue
                # quiet decode stretch before this event
                if ts(k) - ts(anchor) >= 4.0 and run(anchor) > 0:
                    add(anchor, k, 'decode', None)
                # beat window: a couple of points past the event, clamped to
                # the trace end (never back into this run's own tail) — the
                # completion counter jump typically lands *after* the running
                # count already dropped, so a few post-event points matter
                add(k, min(k + 2, n - 1), kd, ex)
                anchor = k + 1
            # trailing decode to the end of the run
            if anchor < b and ts(b - 1) - ts(anchor) >= 4.0 and run(anchor) > 0:
                add(anchor, b - 1, 'decode', None)

        # --- idle stretches (running == 0 and queue == 0) ---------------
        i = 0
        while i < n:
            if run(i) == 0 and que(i) == 0:
                j = i
                while j < n and run(j) == 0 and que(j) == 0:
                    j += 1
                if ts(j - 1) - ts(i) >= 3.0:
                    add(i, j - 1, 'idle', None)
                i = j
            else:
                i += 1

        steps.sort(key=lambda s: s['start'])
        # drop short filler blips, but never the story beats themselves:
        # a 0.5 s arrival/completion is still a beat worth narrating
        filler = ('decode', 'idle')
        steps = [s for j, s in enumerate(steps)
                 if j in (0, len(steps) - 1) or s['kind'] not in filler
                 or (s['end'] - s['start']) >= 1.5]
        # a very busy trace can produce a long beat list; keep the most
        # story-worthy 60 (arrivals/queues/retractions first, then duration)
        if len(steps) > 60:
            prio = {'arrival': 3, 'queued': 3, 'retraction': 3, 'idle': 2,
                    'admission': 1, 'decode': 1, 'completion': 1}
            steps.sort(key=lambda s: (prio.get(s['kind'], 0), s['end'] - s['start']),
                       reverse=True)
            steps = steps[:60]
            steps.sort(key=lambda s: s['start'])
        return steps

    def _replay_pump(self):
        """Advance the playback cursor on the recorded clock."""
        while True:
            time.sleep(0.1)
            with self.lock:
                if not self.replay_ready or not self._rp_playing:
                    continue
                if self._rp_cursor >= self._rp_total:
                    self._rp_playing = False
                    continue
                wall = time.time()
                t_max = self._rp_anchor_ts + (wall - self._rp_anchor_wall) * self._rp_speed
                i = bisect.bisect_right(self._rp_ts, t_max)
                if i > self._rp_cursor:
                    self._rp_cursor = i
                if self._rp_cursor >= self._rp_total:
                    self._rp_playing = False

    def _replay_state_locked(self):
        total = self._rp_total
        ts_list = self._rp_ts
        cursor = min(self._rp_cursor, total)
        ts = ts_list[cursor - 1] if cursor > 0 else (ts_list[0] if total else None)
        start, end = (ts_list[0], ts_list[-1]) if total else (None, None)
        frac = 0.0
        if total > 1 and ts is not None:
            frac = max(0.0, min(1.0, (ts - start) / max(1e-9, end - start)))
        return {
            'ready': self.replay_ready,
            'playing': self._rp_playing,
            'ended': total > 0 and cursor >= total and not self._rp_playing,
            'speed': self._rp_speed,
            'cursor': cursor, 'total': total,
            'ts': ts, 'start_ts': start, 'end_ts': end, 'pos_frac': frac,
            'steps': self._steps,
        }

    def replay_state(self):
        with self.lock:
            return self._replay_state_locked()

    def live_step(self):
        """The current scheduling situation, for the live narration card.

        Same 'kinds' as the replay walkthrough, judged from the last two
        ingested points (a transition beats the standing state) plus the
        standing bubble flags ②④⑤⑥ on the newest point."""
        with self.lock:
            hist = list(self.history)
            info = self.server_info
        if len(hist) < 2:
            return None
        p0, p1 = hist[-2], hist[-1]
        run0, run1 = p0.get('running') or 0, p1.get('running') or 0
        que0, que1 = p0.get('queue') or 0, p1.get('queue') or 0
        dt = p1.get('dt') or 0
        total = info.get('kv_total') or (p1.get('kvTotal') or 0)
        st = {
            'ts': p1['ts'],
            'dur': dt,
            'run': run1,
            'qmax': que1,
            'kvAvail': p1.get('kvAvail'),
            'occ': min(total or 1, (p1.get('kvUsed') or 0) + (p1.get('kvEvict') or 0)),
            'total': total,
            'hit': p1.get('hitRate'),
            'tok': round((p1.get('promptTokRate') or 0) * dt),
            'gen': round((p1.get('genTokRate') or 0) * dt),
            'rate': p1.get('decodeRate'),
            'itl': round(1000 * p1['avgITL'], 1) if p1.get('avgITL') else None,
        }
        if run0 == 0 and run1 > 0:
            kind, n = 'arrival', run1
        elif run1 > run0:
            kind, n = 'admission', run1 - run0
        elif run1 < run0:
            kind = 'retraction' if (p1.get('retractedDelta') or 0) > 0 else 'completion'
            n = run0 - run1
        elif que0 == 0 and que1 > 0:
            kind, n = 'queued', que1
        elif run1 == 0 and que1 == 0:
            kind, n = 'idle', 0
        elif p1.get('b2'):
            kind, n = 'kvgate', 0
        elif p1.get('b4'):
            kind, n = 'prefill', 0
        elif run1 > 0:
            kind, n = 'decode', run1
        else:
            kind, n = 'idle', 0
        if kind in ('completion', 'retraction'):
            st['retr'] = int(p1.get('retractedDelta') or 0)
        if kind == 'queued':
            st['qstart'] = que1
        st['n'] = n
        return {'kind': kind, 'stats': st}

    def replay_control(self, action, speed=None, frac=None, ts=None):
        if not self.replay:
            return {'error': 'not in replay mode'}
        with self.lock:
            total = self._rp_total
            ts_list = self._rp_ts
            if action in ('play', 'pause', 'toggle'):
                if action == 'toggle':
                    action = 'pause' if self._rp_playing else 'play'
                if action == 'play':
                    if self._rp_cursor >= total:
                        self._rp_cursor = 0          # restart from the top
                    self._rp_anchor_wall = time.time()
                    self._rp_anchor_ts = ts_list[min(self._rp_cursor, total - 1)]
                    self._rp_playing = True
                else:
                    self._rp_playing = False
            if speed is not None:
                new = max(0.25, min(64.0, float(speed)))
                if new != self._rp_speed:
                    cur = ts_list[self._rp_cursor - 1] if self._rp_cursor > 0 else ts_list[0]
                    self._rp_speed = new
                    self._rp_anchor_wall = time.time()
                    self._rp_anchor_ts = cur          # keep current replay time fixed
            if frac is not None or ts is not None:
                if ts is not None:
                    idx = min(bisect.bisect_left(ts_list, float(ts)), total - 1)
                else:
                    f = max(0.0, min(1.0, float(frac)))
                    idx = int(round(f * (total - 1))) if total > 1 else 0
                self._rp_cursor = idx + 1
                self._rp_anchor_wall = time.time()
                self._rp_anchor_ts = ts_list[idx]
                if self._rp_cursor >= total:
                    self._rp_playing = False
            return self._replay_state_locked()

    # ---------------- probes (synthetic requests) ----------------

    _SENTENCE = 'The quick brown fox jumps over the lazy dog. '

    def _probe_prompt(self, kind):
        if kind == 'fast':
            return {'prompt': 'Reply with the single word: pong', 'max_tokens': 32}
        if kind == 'long':
            return {'prompt': ('In one sentence, state the weather today. ' +
                               self._SENTENCE * 170), 'max_tokens': 256}
        return {'prompt': ('In one sentence, state the weather today. ' +
                           self._SENTENCE * 65), 'max_tokens': 192}   # ~710 tokens

    def start_probe(self, kind='med', burst=1):
        if not self.live_enabled:
            return None, 'live mode disabled (--no-engine): no engine to send probes to'
        kind = kind if kind in ('fast', 'med', 'long') else 'med'
        burst = max(1, min(int(burst), 8))
        active = sum(1 for p in self.probes.values() if p['status'] in ('waiting', 'streaming'))
        if active + burst > 8:
            return None, f'probe cap: {active} active, max 8'
        made = []
        for i in range(burst):
            with self.lock:
                self.probe_seq += 1
                pid = f'P{self.probe_seq}'
            spec = self._probe_prompt(kind)
            p = {
                'id': pid, 'kind': kind, 'status': 'waiting',
                'prompt_tokens': None, 'completion_tokens': None,
                'ttft': None, 'itl': None, 'e2e': None,
                'submitted': time.time(), 'started': None, 'done': None,
                'error': None, 'chunks': 0,
                'text': deque(maxlen=4000),
            }
            self.probes[pid] = p
            self.probe_order.append(pid)
            while len(self.probe_order) > 30:
                self.probes.pop(self.probe_order.popleft(), None)
            threading.Thread(target=self._run_probe, args=(pid, spec['prompt'], spec['max_tokens']), daemon=True).start()
            made.append(pid)
        return made, None

    def _run_probe(self, pid, prompt, max_tokens):
        p = self.probes[pid]
        model = self.model_id or 'default'
        body = json.dumps({
            'model': model,
            'messages': [{'role': 'user', 'content': prompt}],
            'temperature': 0.2,
            'max_tokens': max_tokens,
            'stream': True,
            'stream_options': {'include_usage': True},
        }).encode()
        req = urllib.request.Request(
            self.engine_base + '/v1/chat/completions',
            data=body, headers={'Content-Type': 'application/json'})
        t0 = time.monotonic()
        token_times = []
        try:
            p['started'] = time.time()
            with urllib.request.urlopen(req, timeout=120) as resp:
                for raw in resp:
                    line = raw.decode('utf-8', 'replace').strip()
                    if not line.startswith('data:'):
                        continue
                    payload = line[len('data:'):].strip()
                    if payload == '[DONE]':
                        break
                    try:
                        obj = json.loads(payload)
                    except ValueError:
                        continue
                    usage = obj.get('usage')
                    if usage:
                        p['prompt_tokens'] = usage.get('prompt_tokens')
                        p['completion_tokens'] = usage.get('completion_tokens')
                    choices = obj.get('choices') or []
                    if choices:
                        delta = choices[0].get('delta') or {}
                        # reasoning models (e.g. Qwen3) stream their thinking in
                        # `reasoning_content` and the final answer in `content` —
                        # both are generated tokens
                        content = delta.get('content') or delta.get('reasoning_content') or ''
                        if content:
                            now_mono = time.monotonic()
                            token_times.append(now_mono)
                            p['chunks'] += 1
                            p['text'].append(content)
                            if p['status'] == 'waiting':
                                p['status'] = 'streaming'
                                p['ttft'] = now_mono - t0
            p['status'] = 'done'
        except Exception as e:
            p['status'] = 'error'
            p['error'] = repr(e)[:200]
        if p['status'] == 'done':
            p['e2e'] = time.monotonic() - t0
            if p['ttft'] is None and token_times:
                p['ttft'] = token_times[0] - t0
            if len(token_times) >= 2 and p['e2e']:
                p['itl'] = (token_times[-1] - token_times[0]) / (len(token_times) - 1)
        p['done'] = time.time()

    def probe_summaries(self):
        out = []
        for pid in reversed(list(self.probe_order)):
            p = self.probes.get(pid)
            if not p:
                continue
            out.append({
                'id': p['id'], 'kind': p['kind'], 'status': p['status'],
                'prompt_tokens': p['prompt_tokens'], 'completion_tokens': p['completion_tokens'],
                'ttft': p['ttft'], 'itl': p['itl'], 'e2e': p['e2e'],
                'submitted': p['submitted'], 'done': p['done'], 'error': p['error'],
                'live': p['status'] in ('waiting', 'streaming'),
                'text_len': len(''.join(p['text'])),
            })
        return out[:20]

    def probe_tail(self, pid, chars=1500):
        p = self.probes.get(pid)
        if not p:
            return None
        return {
            'id': pid, 'status': p['status'],
            'text': ''.join(p['text'])[-chars:],
            'ttft': p['ttft'], 'chunks': p['chunks'],
        }

    # ---------------- snapshot for the UI ----------------

    def snapshot(self, mode='live'):
        if mode == 'replay':
            if not self.replay:
                return None
            with self.lock:
                st = self._replay_state_locked()
                ready = self.replay_ready
                cursor = st['cursor']
                pts = self.replay_points
            if ready and cursor > 0:
                point = pts[cursor - 1]
                hist = pts[max(0, cursor - 240):cursor]
                bubbles, notes = self.bubbles(point, info=self.replay.server_info)
            else:
                point, hist, bubbles, notes = {}, [], None, None
            return {
                'mode': 'replay',
                'engine': self.replay.engine,
                'server_info': self.replay.server_info,
                'model_id': self.replay.model_id,
                'poll': {'interval': self.poll, 'ok': True, 'stale_ms': 0},
                'now': dict(point) if point else {},
                'bubbles': bubbles,
                'bubble_notes': notes,
                'history': [dict(h) for h in hist],
                'probes': [],
                'replay': st,
                'record': None,
            }
        live = self.live_step()   # takes the lock itself; computed pre-lock so
        with self.lock:           # it can be included without re-entrancy
            point = self.history[-1] if self.history else None
            point = dict(point) if point else {}
            hist = [dict(h) for h in list(self.history)[-240:]]
            probes = self.probe_summaries()
            bubbles = None
            notes = None
            if point:
                bubbles, notes = self.bubbles(point)
            return {
                'mode': 'live',
                'engine': self.engine_base,
                'server_info': self.server_info,
                'model_id': self.model_id,
                'poll': {
                    'interval': self.poll,
                    'ok': self.last_poll_ok,
                    'stale_ms': int((time.time() - self.last_poll_at) * 1000) if self.last_poll_at else None,
                },
                'now': point,
                'bubbles': bubbles,
                'bubble_notes': notes,
                'history': hist,
                'probes': probes,
                'live_step': live,
                'replay': None,
                'record': ({'active': self._rec_fh is not None, 'path': self.record_path}
                           if self.record_path else None),
            }

    # ---------------- HTTP ----------------

    def _pick_page(self):
        """The '/' chooser shown when both modes are running."""
        rep = self.replay
        dur = rep.end_ts - rep.start_ts
        trace_name = os.path.basename(rep.path)
        when = time.strftime('%Y-%m-%d %H:%M', time.localtime(rep.start_ts))
        return f"""<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Pipeline Bubbles</title>
<style>
  body {{ background:#0b0f1a; color:#cbd5e1; font:15px/1.5 system-ui,sans-serif;
         display:flex; min-height:100vh; margin:0; align-items:center; justify-content:center; }}
  .box {{ max-width:640px; padding:24px; }}
  h1 {{ font-size:22px; color:#e2e8f0; margin:0 0 4px; }}
  .sub {{ color:#5b6778; font-size:13px; margin:0 0 22px; }}
  a.mode {{ display:block; text-decoration:none; background:#111624; border:1px solid #222c44;
            border-radius:12px; padding:16px 18px; margin-bottom:12px; }}
  a.mode:hover {{ border-color:#7c3aed; background:#161b2e; }}
  a.mode h2 {{ margin:0; font-size:16px; color:#e2e8f0; }}
  a.mode p {{ margin:6px 0 0; font-size:13px; color:#9aa5ba; }}
  .dot {{ display:inline-block; width:8px; height:8px; border-radius:50%; margin-right:8px; }}
  .live .dot {{ background:#10b981; }} .replay .dot {{ background:#7c3aed; }}
</style></head><body>
<div class="box">
  <h1>Pipeline Bubbles</h1>
  <p class="sub">this server runs both modes &mdash; pick one</p>
  <a class="mode live" href="/live"><h2><span class="dot"></span>Live engine</h2>
     <p>{self.engine_base} &middot; /metrics @ {self.poll:g} Hz &middot; probes enabled</p></a>
  <a class="mode replay" href="/replay"><h2><span class="dot"></span>Replay trace</h2>
     <p>{trace_name} &middot; {when} &middot; {dur:.0f} s &middot; {rep.total} records &middot;
     recorded engine {rep.engine}</p></a>
</div></body></html>"""

    def make_handler(self, root_dir):
        mon = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def _json(self, obj, code=200):
                body = json.dumps(obj).encode()
                self.send_response(code)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Access-Control-Allow-Origin', '*')
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def _html(self, html):
                body = html.encode('utf-8')
                self.send_response(200)
                self.send_header('Content-Type', 'text/html; charset=utf-8')
                self.send_header('Cache-Control', 'no-store')
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def _redirect(self, location):
                self.send_response(302)
                self.send_header('Location', location)
                self.send_header('Content-Length', '0')
                self.end_headers()

            def _file(self, path):
                try:
                    with open(path, 'rb') as f:
                        data = f.read()
                except OSError:
                    self.send_response(404)
                    self.end_headers()
                    return
                ctype = 'text/html' if path.endswith('.html') else (
                    'application/javascript' if path.endswith('.js') else 'text/css')
                self.send_response(200)
                self.send_header('Content-Type', ctype)
                self.send_header('Cache-Control', 'no-store')
                self.send_header('Content-Length', str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def _query(self):
                from urllib.parse import parse_qs
                query = self.path.split('?', 1)[1] if '?' in self.path else ''
                return parse_qs(query)

            def do_GET(self):
                p = self.path.split('?', 1)[0]
                if p in ('/', '/index.html'):
                    if mon.live_enabled and mon.replay:
                        self._html(mon._pick_page())
                    elif mon.live_enabled:
                        self._redirect('/live')
                    elif mon.replay:
                        self._redirect('/replay')
                    else:
                        self._json({'error': 'no mode enabled'}, 404)
                elif p in ('/live', '/live.html'):
                    if mon.live_enabled:
                        self._file(os.path.join(root_dir, 'live.html'))
                    elif mon.replay:
                        self._redirect('/replay')
                    else:
                        self._json({'error': 'live mode disabled (--no-engine)'}, 404)
                elif p == '/replay':
                    if mon.replay:
                        self._file(os.path.join(root_dir, 'live.html'))
                    elif mon.live_enabled:
                        self._redirect('/live')
                    else:
                        self._json({'error': 'no trace loaded (--replay TRACE)'}, 404)
                elif p == '/live.js':
                    self._file(os.path.join(root_dir, 'live.js'))
                elif p == '/style.css':
                    self._file(os.path.join(root_dir, 'style.css'))
                elif p.startswith('/assets/'):
                    self._file(os.path.join(root_dir, p[1:]))
                elif p == '/api/snapshot':
                    mode = self._query().get('mode', [''])[0]
                    if mode not in ('live', 'replay'):
                        mode = 'live' if mon.live_enabled else 'replay'
                    if (mode == 'live' and not mon.live_enabled) or \
                       (mode == 'replay' and not mon.replay):
                        self._json({'error': ('live mode disabled (--no-engine)'
                                              if mode == 'live' else 'no trace loaded')}, 404)
                        return
                    self._json(mon.snapshot(mode))
                elif p in ('/api/probes', '/api/probe/tail'):
                    if not mon.live_enabled:
                        self._json({'error': 'live mode disabled (--no-engine)'}, 404)
                        return
                    if p == '/api/probes':
                        self._json({'probes': mon.probe_summaries()})
                    else:
                        qid = self._query().get('id', [''])[0]
                        t = mon.probe_tail(qid)
                        if t is None:
                            self.send_response(404)
                            self.end_headers()
                            return
                        self._json(t)
                elif p == '/api/replay':
                    if not mon.replay:
                        self._json({'error': 'no trace loaded (--replay TRACE)'}, 404)
                        return
                    self._json({'replay': mon.replay_state()})
                else:
                    self.send_response(404)
                    self.end_headers()

            def do_POST(self):
                p = self.path.split('?', 1)[0]
                if p == '/api/probe':
                    if not mon.live_enabled:
                        self._json({'ids': None,
                                    'error': 'live mode disabled (--no-engine)'}, 404)
                        return
                    n = int(self.headers.get('Content-Length') or 0)
                    try:
                        req = json.loads(self.rfile.read(n) or b'{}')
                    except ValueError:
                        req = {}
                    kind = req.get('kind', 'med')
                    burst = int(req.get('burst', 1))
                    made, err = mon.start_probe(kind=kind, burst=burst)
                    self._json({'ids': made, 'error': err}, code=200 if made else 409)
                elif p == '/api/replay':
                    if not mon.replay:
                        self._json({'replay': None, 'error': 'no trace loaded'}, 404)
                        return
                    n = int(self.headers.get('Content-Length') or 0)
                    try:
                        req = json.loads(self.rfile.read(n) or b'{}')
                    except ValueError:
                        req = {}
                    st = mon.replay_control(
                        req.get('action') or 'toggle',
                        speed=req.get('speed'), frac=req.get('frac'), ts=req.get('ts'))
                    if st.get('error'):
                        self._json({'replay': None, 'error': st['error']}, code=409)
                    else:
                        self._json({'replay': st})
                else:
                    self.send_response(404)
                    self.end_headers()

        return Handler

    # ---------------- startup ----------------

    def start(self):
        # live half (engine polling + probes + recording)
        if self.live_enabled:
            self.refresh_server_info()
            if self.record_path:
                try:
                    self._rec_fh = open(self.record_path, 'a', encoding='utf-8')
                    self._rec_fh.write(json.dumps({
                        'ts': time.time(), 'type': 'session',
                        'engine': self.engine_base,
                        'model_id': self.model_id,
                        'server_info': self.server_info,
                    }) + '\n')
                    self._rec_fh.flush()
                    print('[record] trace -> ' + self.record_path)
                except OSError as e:
                    print(f'[record] cannot open {self.record_path}: {e!r}', file=sys.stderr)
                    self._rec_fh = None
            t = threading.Thread(target=self._poll_loop, daemon=True)
            t.start()
            self._poll_thread = t
        # replay half (pre-ingest + playback pump)
        if self.replay:
            threading.Thread(target=self._replay_load, daemon=True).start()
            threading.Thread(target=self._replay_pump, daemon=True).start()

    def _poll_loop(self):
        while True:
            self._poll()
            time.sleep(self.poll)


def main():
    default_engine = (os.environ.get('SGLANG_BASE_URL')
                      or os.environ.get('ENGINE_BASE_URL')
                      or 'http://127.0.0.1:30000')
    ap = argparse.ArgumentParser(
        description='Pipeline Bubbles: live monitor for a running LLM inference engine.')
    ap.add_argument('--engine', default=default_engine,
                    help='engine base URL, no trailing path (default: $SGLANG_BASE_URL or ' + default_engine + ')')
    ap.add_argument('--model', default=None,
                    help='model id used for probes (default: auto from /v1/models)')
    ap.add_argument('--port', type=int, default=8787, help='local dashboard port (default 8787)')
    ap.add_argument('--host', default='127.0.0.1', help='bind address (default 127.0.0.1)')
    ap.add_argument('--poll', type=float, default=POLL, help='seconds between /metrics polls (default 0.5)')
    ap.add_argument('--metrics', default=None,
                    help='JSON file mapping logical metric names -> engine metric names (for non-SGLang engines)')
    ap.add_argument('--record', default=None, metavar='PATH',
                    help='live mode: append every raw /metrics dump to a JSONL trace file')
    ap.add_argument('--replay', dest='replay', default=None, metavar='TRACE',
                    help='serve a recorded trace at /replay (live mode still runs at /live '
                         'unless --no-engine)')
    ap.add_argument('--no-engine', action='store_true',
                    help='disable the live half (replay only, no engine polling)')
    ap.add_argument('--speed', type=float, default=1.0,
                    help='replay speed multiplier: 1 = real time (default); 2, 4, 16, ...')
    args = ap.parse_args()

    if args.record and args.replay and os.path.abspath(args.record) == os.path.abspath(args.replay):
        print('--record and --replay point at the same file', file=sys.stderr)
        sys.exit(2)
    if args.no_engine and not args.replay:
        print('--no-engine only makes sense with --replay', file=sys.stderr)
        sys.exit(2)
    if args.metrics:
        load_metrics_override(args.metrics)

    replay_src = None
    if args.replay:
        try:
            replay_src = ReplaySource(args.replay)
        except (OSError, ValueError) as e:
            print(f'[replay] cannot open trace: {e!r}', file=sys.stderr)
            sys.exit(2)

    if not args.no_engine:
        mon = LiveMonitor(args.engine, args.port, model_id=args.model, poll=args.poll,
                          replay=replay_src, speed=args.speed, record_path=args.record)
    else:
        mon = LiveMonitor(args.engine, args.port, model_id=None, poll=args.poll,
                          replay=replay_src, speed=args.speed, live_enabled=False)

    if replay_src:
        src = replay_src
        dur = src.end_ts - src.start_ts
        when = time.strftime('%Y-%m-%d %H:%M:%S', time.localtime(src.start_ts))
        print(f'[replay] trace {args.replay}: {src.total} records, {dur:.0f} s '
              f'({when} -> +{dur:.0f} s), speed {mon._rp_speed}x')
        print(f'[replay] recorded engine: {src.engine} · model: {src.model_id}  ->  /replay')
    root = os.path.dirname(os.path.abspath(__file__))
    httpd = ThreadingHTTPServer((args.host, args.port), mon.make_handler(root))
    if mon.live_enabled and mon.replay:
        print(f'[server] dual mode at http://{args.host}:{args.port}: '
              f'/live (engine {mon.engine_base}) + /replay ({os.path.basename(mon.replay.path)}); / picks')
    elif mon.live_enabled:
        print(f'[live] serving http://{args.host}:{args.port}/live  (engine {mon.engine_base})')
    else:
        print(f'[replay] serving http://{args.host}:{args.port}/replay  (no engine)')
    if mon.live_enabled:
        print(f'[live] model: {args.model or "(auto)"}   poll every {args.poll}s')
    mon.start()
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == '__main__':
    main()
