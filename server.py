#!/usr/bin/env python3
"""
server.py — live pipeline-bubble monitor for a running LLM inference engine.

What it does
  * polls the engine's /metrics every N seconds (read-only, no impact on serving)
  * aggregates TP-rank duplicate series (take max) and sums label-split series
    (e.g. is_streaming) so every value is engine-level
  * derives per-window rates/averages from counter & histogram deltas
  * serves a live dashboard (live.html) on http://<host>:<port>
  * can inject small synthetic "probe" requests (POST /api/probe) so you can
    watch a *named* request move through queue -> prefill -> decode in real time

No third-party dependencies (Python 3 stdlib only).

Point it at any engine:
    py server.py --engine http://YOUR-HOST:PORT            # SGLang / any /metrics engine
    py server.py --engine http://h:30000 --model my-model  # pin the probe model
    py server.py --metrics metrics.vllm.json --port 9000   # remap metric names for other engines

Environment:
    SGLANG_BASE_URL  (or ENGINE_BASE_URL)  default engine base URL if --engine is not given

Defaults assume a SGLang engine on http://127.0.0.1:30000. To monitor a different
engine (vLLM, TGI, ...), pass --metrics with a JSON file that maps each *logical*
signal to that engine's Prometheus metric name — see metrics.example.json.
"""

import argparse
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
LINE_RE = re.compile(r'^([a-zA-Z_:][\w:]*)(?:\{(.*)\})? (-?[\d.eE+]+|nan)$')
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


class LiveMonitor:
    def __init__(self, engine_base, http_port, model_id=None, poll=POLL):
        self.engine_base = engine_base.rstrip('/')
        self.http_port = http_port
        self.poll = poll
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

    # ---------------- metrics poll ----------------

    def _poll(self):
        try:
            text = fetch(self.engine_base + '/metrics', timeout=6)
            series = _parse_collapsed(text)
            gauges, buckets = aggregate(series)
            now = time.time()
            with self.lock:
                prev_c = self.last_counters
                prev_h = self.last_hist
                self.last_counters = gauges
                self.last_hist = {
                    name: (buckets.get(name, [])) for name in HIST_NAMES
                }
                self.gauges = gauges
                self.buckets = buckets
                point = self._make_point(now, prev_c, prev_h)
                self._flag_point(point)
                self.history.append(point)
                self.last_poll_ok = True
                self.last_poll_at = now
        except Exception as e:
            with self.lock:
                self.last_poll_ok = False
            print(f'[server] metrics poll failed: {e!r}', file=sys.stderr)

    def _make_point(self, now, prev_c, prev_h):
        g = self.gauges

        def G(logical):
            return g.get(LOGICAL[logical][0])

        dt = None
        prev_ts = self.history[-1]['ts'] if self.history else None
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

    def _flag_point(self, point):
        """Bubble flags for a history point (b3 needs a lookback over history)."""
        info = self.server_info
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
            recent = list(self.history)[-21:-1]  # ~10 s before `point`
            dr = [p.get('decodeRate') for p in recent if p.get('decodeRate') is not None]
            pr = [p.get('promptTokRate') for p in recent if p.get('promptTokRate')]
            if len(dr) >= 10 and sum(dr) / len(dr) > 250 and not pr:
                point['b3'] = True

    def bubbles(self, point):
        """Live bubble status for the latest point + human notes."""
        info = self.server_info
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

    def snapshot(self):
        with self.lock:
            point = self.history[-1] if self.history else None
            point = dict(point) if point else {}
            hist = [dict(h) for h in list(self.history)[-240:]]
            probes = self.probe_summaries()
            bubbles = None
            notes = None
            if point:
                bubbles, notes = self.bubbles(point)
            return {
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
            }

    # ---------------- HTTP ----------------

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

            def do_GET(self):
                p = self.path.split('?', 1)[0]
                if p in ('/', '/index.html', '/live.html'):
                    self._file(os.path.join(root_dir, 'live.html'))
                elif p == '/live.js':
                    self._file(os.path.join(root_dir, 'live.js'))
                elif p == '/style.css':
                    self._file(os.path.join(root_dir, 'style.css'))
                elif p == '/api/snapshot':
                    self._json(mon.snapshot())
                elif p == '/api/probes':
                    self._json({'probes': mon.probe_summaries()})
                elif p == '/api/probe/tail':
                    from urllib.parse import parse_qs
                    query = self.path.split('?', 1)[1] if '?' in self.path else ''
                    qid = parse_qs(query).get('id', [''])[0]
                    t = mon.probe_tail(qid)
                    if t is None:
                        self.send_response(404)
                        self.end_headers()
                        return
                    self._json(t)
                else:
                    self.send_response(404)
                    self.end_headers()

            def do_POST(self):
                if self.path.split('?', 1)[0] != '/api/probe':
                    self.send_response(404)
                    self.end_headers()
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

        return Handler

    def start(self):
        self.refresh_server_info()
        t = threading.Thread(target=self._poll_loop, daemon=True)
        t.start()
        self._poll_thread = t

    def _poll_loop(self):
        while True:
            self._poll()
            time.sleep(self.poll)


def main():
    default_engine = (os.environ.get('SGLANG_BASE_URL')
                      or os.environ.get('ENGINE_BASE_URL')
                      or 'http://127.0.0.1:30000')
    ap = argparse.ArgumentParser(
        description='Live pipeline-bubble monitor for a running LLM inference engine.')
    ap.add_argument('--engine', default=default_engine,
                    help='engine base URL, no trailing path (default: $SGLANG_BASE_URL or ' + default_engine + ')')
    ap.add_argument('--model', default=None,
                    help='model id used for probes (default: auto from /v1/models)')
    ap.add_argument('--port', type=int, default=8787, help='local dashboard port (default 8787)')
    ap.add_argument('--host', default='127.0.0.1', help='bind address (default 127.0.0.1)')
    ap.add_argument('--poll', type=float, default=POLL, help='seconds between /metrics polls (default 0.5)')
    ap.add_argument('--metrics', default=None,
                    help='JSON file mapping logical metric names -> engine metric names (for non-SGLang engines)')
    args = ap.parse_args()

    if args.metrics:
        load_metrics_override(args.metrics)

    root = os.path.dirname(os.path.abspath(__file__))
    mon = LiveMonitor(args.engine, args.port, model_id=args.model, poll=args.poll)
    httpd = ThreadingHTTPServer((args.host, args.port), mon.make_handler(root))
    print(f'[live] serving http://{args.host}:{args.port}  (engine {args.engine})')
    print(f'[live] model: {args.model or "(auto)"}   poll every {args.poll}s')
    mon.start()
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == '__main__':
    main()
