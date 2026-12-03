# Pipeline Bubbles — Design & Implementation

*A book about how an LLM inference engine schedules its work — and about the
~1,100-line monitor built to show you, pass by pass, exactly where it waits.*

---

## Who this is for

Two readers, one book.

**You want to understand LLM serving scheduling.** Part I is a course:
prefill vs decode, continuous batching and the forward pass, the KV cache and
the radix tree, chunked prefill and retraction, and the one class of waiting
the engine cannot see at all. It is written against SGLang v0.5.21 — the
function names are real and checkable in the source — but the ideas are the
ideas of any modern serving engine. No monitoring code is required to follow
it, and the monitor is only ever a lens for what the scheduler does.

**You want to build a live monitor for a running engine.** Parts II and III
are the story of a zero-dependency Python server that watches a real engine:
pulls `/metrics` twice a second, names the scheduling bubbles, injects a
capped probe layer for the per-request view, and renders it all on one port —
plus offline replay of recorded sessions.

If you only skim one thing, read **Chapter 4** (chunked prefill and
retraction — where the interesting failures live) and **Chapter 14** (the
mistakes that shaped the design).

## How to read it

The book is linear, but each chapter stands alone. Part I speaks in *passes*
(forward passes) and *pools* (the KV cache); Parts II and III speak in
metrics, threads, and pixels. Part I's snippets are real excerpts from the
SGLang v0.5.21 source; the later parts' snippets are real excerpts from
[`server.py`](../server.py) — line numbers may drift as the code evolves, but
the logic is stable. Where the engine is *SGLang*, the book says so and shows
how to adapt for other engines (Chapter 13).

Chapter 2 ships with an interactive **simulator** ([try it](sim.html)): the
reference engine's event loop, animated — requests arrive, get chunked into
4,096-token passes, queue, prefill, and join the decode batch, in separate or
mixed passes.

The site also carries a second instrument — the **device pool simulator**
([try it](pool.html)): a stripped-down model after LLMServingSim 2.0 (Cho et
al., ISPASS 2026), in which one server hosts two heterogeneous accelerators
and a single runtime loop — routing, batch formation, phase mapping, KV
handoff, a host-DRAM tier and three-state power — all evolve together.

## Contents

**Part I — The scheduler: how an LLM engine orders its work**

| ch | title | the short version |
|----|-------|-------------------|
| [01](01-two-phases.md) | Prefill and decode | The two phases of a request, priced in FLOPs and bytes: the roofline equations behind compute-bound prefill and bandwidth-bound decode, the tensor shapes a batched pass presents to the model, and the asymmetry the whole scheduler exists to manage. |
| [02](02-continuous-batching.md) | Continuous batching & the pass | Iteration-level scheduling, the scheduler's loop, "prefill first", the mixed-pass flag, the slot cap, who waits in ①, a pass-by-pass trace, an interactive simulator, and why 2 GPUs serve 4 requests. |
| [03](03-kv-cache.md) | The KV cache | The fixed pool, its three-way partition, the `token_usage` trap, and the radix tree that turns yesterday's requests into today's free prefill. |
| [04](04-chunked-prefill-retraction.md) | Chunked prefill & retraction | The chunk as a pass budget, the three admission gates, what happens when decode runs out of KV, and why retracted requests never re-enter the cache. |
| [05](05-blind-spots.md) | What the scheduler can't see | The per-request gap, agent-loop tool waits, the boundary of TTFT/ITL/E2E, and why "idle" means two different things on shared engines. |
| [06](06-reading-the-scheduler.md) | Reading the scheduler | Gauges vs counters vs histograms, TP-rank duplication, label splits, tick semantics, and how each scheduling decision shows up in a metric. |

**Part II — The instrument: building the monitor**

| ch | title | the short version |
|----|-------|-------------------|
| [07](07-design-decisions.md) | Design decisions | Why a local poller + `ThreadingHTTPServer`, why stdlib-only, the measured-vs-inferred line, and the probe strategy. |
| [08](08-architecture.md) | Architecture | The `LiveMonitor` class, the thread model, the lock, data flow, the snapshot, the HTTP handler, and record & replay. |
| [09](09-metric-aggregation.md) | Metric aggregation | Parsing Prometheus text, collapsing rank-duplicates, summing label splits, histogram buckets, counter deltas with reset detection. |
| [10](10-bubble-detection.md) | Bubble detection | The ①–⑥ rules, where the thresholds come from, and why ③ is inferred. |
| [11](11-probe-layer.md) | The probe layer | Why probes exist, SSE streaming, reasoning models, the TTFT/ITL/E2E math, caps, and the live tail. |

**Part III — The picture**

| ch | title | the short version |
|----|-------|-------------------|
| [12](12-the-dashboard.md) | The dashboard | The four canvas panels, chips, bubble strip, probe table + tail, the replay transport, the walkthrough card, and the drawing choices. |
| [13](13-portability.md) | Portability | Pointing it at another model/host, the logical-signal contract, the `--metrics` mapping, and graceful degradation. |
| [14](14-pitfalls-and-lessons.md) | Pitfalls & lessons | Every bug that mattered — including a `deque` that doesn't slice — and the design choice each one forced. |

## A note on honesty

This book keeps a hard line between **measured** (read straight from engine
metrics) and **inferred** (derived or synthesized). Bubble ③ and the probe
requests are the two things that are not direct engine telemetry, and the UI
labels both. Chapter 7 makes the case for that boundary; Chapter 14 shows
where blurring it would have produced quietly wrong numbers. The same line
runs through Part I: a claim about the scheduler is either quoted from the
source, measured from the metrics, or labeled as a model — and the book says
which one it is.
