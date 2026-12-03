# Pipeline Bubbles

A **live monitor** for a running LLM inference engine. It watches the real,
in-flight requests of the scheduler — not a simulation — and shows where work
**waits**: for a free slot, for the pass token budget, or for KV-cache room.
Six "bubble" conditions (①–⑥) are detected live from engine metrics, and small
synthetic **probe** requests let you follow a *named* request through
`queue → prefill → decode` with real TTFT / ITL / end-to-end timing.

- **One file, no dependencies** — Python 3 stdlib only. `server.py` polls the
  engine's `/metrics` every 0.5 s (read-only, zero impact on serving) and serves
  the dashboard on `http://127.0.0.1:8787/live`.
- **Portable** — point it at any host, any model, and (with a metric-name
  mapping) any engine that exposes Prometheus-style metrics.
- **Record & replay** — record any session (`--record trace.jsonl`) and replay
  it later with no engine at all: one process can run **both modes at once**
  (`--replay trace.jsonl` adds `/replay` next to `/live`; `/` picks between
  them). The trace is fed through the *same* pipeline at its recorded
  timestamps, with a transport (play/pause, ±60 s, 1×–64×, scrub). Both pages
  open with a "how it works" card: replay narrates the scheduler's story step
  by step at source-code depth; live narrates the current situation as it
  happens.
- **Honest** — everything is measured from the engine except bubble ③, which is
  inferred and labeled as such on the page.

> A companion **book** — [Pipeline Bubbles](https://zilutian.github.io/live-pipeline-bubbles/) —
> is a course in LLM inference scheduling (prefill & decode, continuous
> batching, the KV cache and radix tree, chunked prefill, retraction, the
> blind spots) told with this monitor as the instrument: every scheduling
> decision gets a chapter, and every bubble in the dashboard gets a source.
> [Table of contents](book/00-contents.md). Chapter 2 ships with an
> [interactive simulator](https://zilutian.github.io/live-pipeline-bubbles/sim.html)
> of the scheduler's event loop — chunking, the queue, admission, and
> separate vs mixed passes. The site also carries a
> [device-pool simulator](https://zilutian.github.io/live-pipeline-bubbles/pool.html)
> modeled after LLMServingSim 2.0 (ISPASS 2026): heterogeneous accelerators,
> phase mapping, KV handoff, a host-DRAM tier and three-state power, in one
> runtime loop.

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
# -> live dashboard on http://127.0.0.1:8787/live
```

Open **http://127.0.0.1:8787/live** (or just `:8787` — it redirects). The
engine config line (TP, KV budget, running slots, chunk size, schedule policy,
speculative decoding) is read live from the engine's `/get_server_info`.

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
| `--record PATH` | — | live mode: append every raw `/metrics` dump to a JSONL trace (see [Record & replay](#record--replay-offline-mode)) |
| `--replay TRACE` | — | serve a recorded trace at `/replay`; `/live` keeps running unless `--no-engine` (one process, both modes) |
| `--no-engine` | off | disable the live half entirely (replay-only server, no engine polling) |
| `--speed N` | `1` | replay speed multiplier (0.25–64); changeable live from the transport |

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
  (per request only — the gaps *between* requests, e.g. client-side tool
  execution, show up as ⑤ idle, not in these numbers)
- **Bubble strip ①–⑥** — live status with the measured reason
- **How it works card** — what the scheduler is doing right now: high-level in
  live mode (refreshed every poll), the deep step-by-step walkthrough in
  replay (see [Walkthrough](#walkthrough-how-the-scheduler-works))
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

## Record & replay (offline mode)

The monitor's data path is `raw /metrics text → parse → aggregate → points →
bubble flags`, so a trace is just **raw dumps with timestamps** — engine-
agnostic, and re-parseable later if the parser is ever fixed.

```bash
# record (live mode)
python server.py --engine http://YOUR-HOST:30000 --record traces/session.jsonl
#   → a "● REC traces/session.jsonl" badge appears in the dashboard header

# replay + live at once (one process, both modes)
python server.py --engine http://YOUR-HOST:30000 --replay traces/session.jsonl
#   → /live is the engine, /replay is the trace; / picks between them

# replay only (no engine needed, e.g. on a laptop)
python server.py --replay traces/session.jsonl --no-engine --speed 4
#   → the probe buttons become a transport: play/pause, ±60 s, 1×–64×, scrubber
```

A trace contains:

- a **session header** (line 1): when it was recorded, the engine URL, the
  model id, and the engine config captured at the time (`/get_server_info`) —
  replay re-shows all of it;
- **one line per poll**: `{"ts": <epoch>, "type": "metrics", "text": <raw /metrics>}`
  — raw text, not parsed values. SGLang's dump is verbose (~150 KB/poll → ~1 GB/h
  at a clean 2 Hz), so record in sessions, not all day.

In replay, every panel, chip and bubble flag ①–⑥ is computed by the *same code*
over the *same recorded data* — the only difference is that the clock is the
recorded one and the header shows the *recorded* engine/model from the trace's
session header. In the dual-mode server the two halves are fully independent:
`/live` keeps polling the real engine and firing probes, while `/replay` plays
the trace; a probe fired on `/live` is invisible to `/replay` (and vice versa),
except that probes fired *during* a recording show up in a later replay only as
their effect on the gauges (running spiking, prompt/decode rate), not as named
rows.

`traces/sample.jsonl` is a ~4-minute capture of a busy real engine (the full
recorded session, decimated to ~0.8 Hz; engine address scrubbed) so you can try
replay immediately:

```bash
python server.py --replay traces/sample.jsonl --no-engine
# -> http://127.0.0.1:8787/replay  (transport + "how it works" walkthrough)
```

> Traces may contain your engine address and model name. `traces/*` is
> git-ignored by default, except the scrubbed sample.

### Walkthrough: how the scheduler works

The **"how it works" card is a default feature of both pages** — open on load,
narrating what the scheduler is doing with numbers from the gauges, not from
the prose. Replay walks the recorded timeline; live narrates the *current*
situation, refreshed on every 0.5 s poll.

**Replay — the deep telling.** The server detects the scheduling story
(arrivals, queueing, admissions, completions, retractions, steady decode,
idle stretches — each with its measured stats) and the card narrates each beat
step by step as the transport plays. The narration is deliberately
**source-level** (verified against SGLang v0.5.x): what `event_loop_normal()`
does in `scheduler.py` when the engine is idle, how `get_next_batch_to_run()`
admits from the `waiting_queue` under the slot cap and the KV gate, why a
prefill pass preempts the decode batch — a pass is prefill *or* decode
(prefill first, with `enable_mixed_chunk` off on the reference engine —
mixed passes exist in SGLang but this engine doesn't use them), why the
prompt-token
spike lands at completion, where finished KV actually goes
(`release_kv_cache` → radix cache), and what `check_decode_mem()` /
`retract_decode()` do when the pool can't cover the next decode step — each
beat cites the trace's own gauges (KV occupancy vs budget, chunk size,
cache-hit rate, windowed ITL, retraction delta, …).

- a **step card** above the blurb narrates the current step ("Concurrent
  arrival — 2 requests", "Steady-state decode — ~265 tok/s (2 streams)",
  "Completion — 1 request finished", …) with the numbers from the trace;
- the relevant **bubbles and panel highlight** as the story moves (arrival →
  ①②, completion → ④②, decode → ⑥, …);
- the scrubber gets one **dot per step** — click a dot to jump to it; `«` / `»`
  step backward/forward; **auto-play** keeps 1× playing and the card follows
  the cursor on its own.

Close the card with its ✕ when you just want to watch the panels — a
**"how it works"** button next to the transport brings the narration back.

The detector is deliberately conservative — a step is only emitted when the
recorded gauges actually say so (running 0→k, running down with/without
`num_retracted_reqs` up, queue 0→n, …), so it stays honest on both a clean
burst capture and a busy shared engine (the beat list caps at 60 steps,
prioritizing the story beats over filler).

**Live — the high-level telling.** The same card, one situation at a time.
The server judges the last two ingested points with the same event rules the
replay detector uses (running 0→k = arrival, running up = admission, running
down + retraction tick = retraction, running down = completion, queue 0→n =
queued; otherwise the dominant standing bubble: idle, KV gate, big prefill,
steady decode) and the card narrates it in a couple of sentences — high-level
because it updates twice a second, while the deep telling lives in replay.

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
[`book/13-portability.md`](book/13-portability.md).

## HTTP API (if you'd rather build your own UI)

| endpoint | description |
|----------|-------------|
| `GET /` | mode picker (dual mode) or a redirect to the only mode |
| `GET /live` · `GET /replay` | the dashboard (same page; the URL path picks the half) |
| `GET /api/snapshot?mode=live\|replay` | current point + history (~2 min) + bubbles + probes; `?mode` selects the half (defaults to the only enabled one) |
| `GET /api/probes` | recent probe summaries (live half) |
| `GET /api/probe/tail?id=P<n>` | the live text tail of one probe (live half) |
| `POST /api/probe` `{"kind":"fast\|med\|long","burst":n}` | inject probe(s) (live half) |
| `GET /api/replay` | replay state incl. `steps` (replay half) |
| `POST /api/replay` `{"action":"toggle\|play\|pause"}` / `{"speed":n}` / `{"frac":0..1}` / `{"ts":epoch}` | transport controls (replay half) |

A half that isn't enabled answers its endpoints with a 404 and a JSON error;
`/live` and `/replay` redirect to the half that is enabled.

## Files

```
server.py            the monitor: /metrics poller + aggregate + probe injector +
                     trace recorder & replay engine (stdlib only)
live.html            the dashboard (incl. the replay transport + walkthrough card)
live.js              the four live canvas panels + chips + bubble strip + probe table
                     + transport + step-by-step walkthrough
style.css            dark theme
assets/demo.gif      the demo capture embedded above (engine label masked)
metrics.example.json template metric-name mapping (SGLang defaults)
traces/sample.jsonl  ~4 min recorded trace (engine address scrubbed) — try --replay on it
book/                the design & implementation book
```
