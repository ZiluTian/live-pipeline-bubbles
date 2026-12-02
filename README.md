# Live Pipeline Bubbles

A **live monitor** for a running LLM inference engine. It watches the real,
in-flight requests of the scheduler — not a simulation — and shows where work
**waits**: for a free slot, for the pass token budget, or for KV-cache room.
Six "bubble" conditions (①–⑥) are detected live from engine metrics, and small
synthetic **probe** requests let you follow a *named* request through
`queue → prefill → decode` with real TTFT / ITL / end-to-end timing.

- **One file, no dependencies** — Python 3 stdlib only. `server.py` polls the
  engine's `/metrics` every 0.5 s (read-only, zero impact on serving) and serves
  the dashboard on `http://127.0.0.1:8787`.
- **Portable** — point it at any host, any model, and (with a metric-name
  mapping) any engine that exposes Prometheus-style metrics.
- **Honest** — everything is measured from the engine except bubble ③, which is
  inferred and labeled as such on the page.

> A companion **book** explains the design and implementation in depth:
> [`book/00-contents.md`](book/00-contents.md).

## Demo

![Live dashboard in action](assets/demo.gif)

A live capture against a real SGLang engine (engine label masked). The frames
start in an idle settle, then a **burst ×4** fills the running slots and a
queue forms (①); midway, a second burst plus a **long probe** show a big-prefill
spike (④) while the probe table follows the named requests streaming in real
time. Probes are synthetic requests sent by the monitor itself.

---

## Quickstart (SGLang)

```bash
# default engine is http://127.0.0.1:30000 (override below)
python server.py
# -> serving http://127.0.0.1:8787
```

Open **http://127.0.0.1:8787**. The engine config line (TP, KV budget, running
slots, chunk size, schedule policy, speculative decoding) is read live from the
engine's `/get_server_info`.

Point it at a different engine / model:

```bash
python server.py --engine http://10.1.2.3:30000
python server.py --engine http://10.1.2.3:30000 --model my-org/my-model --port 9000
```

Or set the engine once via environment:

```bash
export SGLANG_BASE_URL=http://10.1.2.3:30000   # or ENGINE_BASE_URL
python server.py
```

## Options

| flag | default | meaning |
|------|---------|---------|
| `--engine` | `$SGLANG_BASE_URL` or `http://127.0.0.1:30000` | engine base URL, no trailing path |
| `--model` | auto from `/v1/models` | model id used for probes |
| `--port` | `8787` | local dashboard port |
| `--host` | `127.0.0.1` | bind address (use `0.0.0.0` to expose on a LAN) |
| `--poll` | `0.5` | seconds between `/metrics` polls |
| `--metrics FILE` | — | JSON mapping logical metric names → this engine's metric names (see [Portability](#portability)) |

## What you see

- **chips** — running/slots, queued, KV pool occupancy (active + cache) / free,
  per-token decode tok/s, prompt Δ/window, cache hit rate, completions/s,
  windowed TTFT/ITL/E2E, retractions
- **Requests in flight** — `running` against the slot limit, queue depth stacked
  on top (①), retraction ticks
- **KV cache** — pool occupancy (active + radix-cache, stacked) vs the budget,
  and the gate line: ② lights up when free tokens < one chunk
- **Token throughput** — decode tok/s from per-token ITL samples; prompt tokens
  are batched at completion, so big prefills (④) appear as labeled spikes
- **Latency** — windowed averages of TTFT / ITL / E2E from histogram deltas
- **Bubble strip ①–⑥** — live status with the measured reason
- **Probe requests** — the per-request layer (see below)

### The six bubbles

| # | name | signal |
|---|------|--------|
| ① | queue / slots | `num_queue_reqs > 0` — requests waiting for a running slot |
| ② | KV gate | free KV tokens < one chunked-prefill chunk — prefill can't admit a chunk |
| ③ | prefill starved | *inferred*: decode dominant ~10 s with zero prompt tokens |
| ④ | big prefill | a window with a large prompt-token delta |
| ⑤ | idle | no running and no queued requests |
| ⑥ | light decode | running > 0 but per-token decode rate is low |

### Probes (the per-request layer)

Most engines expose **no per-request state** over HTTP, so the dashboard injects
small synthetic requests and follows each one in real time. Probes are capped
(≤ 8 concurrent, ≤ 256 output tokens) so they never meaningfully load the
engine. `+ probe` / `burst ×4` / `long probe` buttons fire them; `burst ×4`
fills all running slots so you can watch ① form.

## Portability

**Different model, same engine** — just change `--engine` / `--model`. The
dashboard reads its labels from the engine, so it adapts automatically.

**Different engine software** (vLLM, TGI, a custom server, …) — the dashboard
needs a small set of *logical* signals (running, queue, KV used/free/total,
per-token decode rate, TTFT/ITL/E2E, …). By default those are mapped to SGLang's
Prometheus metric names. To remap them for another engine:

1. `cp metrics.example.json metrics.myengine.json`
2. Edit the values to your engine's metric names (any key you don't have can be
   omitted — the dashboard shows `—` for missing signals).
3. `python server.py --engine http://… --metrics metrics.myengine.json`

The full list of logical signals and what each drives is in
[`book/09-portability.md`](book/09-portability.md).

## HTTP API (if you'd rather build your own UI)

| endpoint | description |
|----------|-------------|
| `GET /` | the dashboard |
| `GET /api/snapshot` | current point + history (~2 min) + bubbles + probes |
| `GET /api/probes` | recent probe summaries |
| `GET /api/probe/tail?id=P<n>` | the live text tail of one probe |
| `POST /api/probe` `{"kind":"fast|med|long","burst":n}` | inject probe(s) |

## Files

```
server.py            the monitor: /metrics poller + aggregate + probe injector (stdlib only)
live.html            the dashboard
live.js              the four live canvas panels + chips + bubble strip + probe table
style.css            dark theme
assets/demo.gif      the demo capture embedded above (engine label masked)
metrics.example.json template metric-name mapping (SGLang defaults)
book/                the design & implementation book
```
