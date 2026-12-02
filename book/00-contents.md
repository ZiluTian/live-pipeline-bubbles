# Pipeline Bubbles — Design & Implementation

*A book about building a live monitor for a running LLM inference engine: what
the engine actually tells us, how we turn that into a picture, and every design
decision (and mistake) along the way.*

---

## Who this is for

You've built or run an LLM serving stack (SGLang, vLLM, or similar) and you want
to **watch it live** — see the requests actually in flight, where they're
waiting, how full the KV cache is, what prefill/decode throughput looks like —
without adding instrumentation to the engine or standing up a full Prometheus/Grafana
stack. This is the story of a ~1,100-line, zero-dependency Python server that does
exactly that — live, and in offline replay of recorded sessions — and the
reasoning behind it.

If you only skim one thing, read **Chapter 2** (what the engine really exposes)
and **Chapter 10** (the mistakes that shaped the design).

## How to read it

The book is linear but each chapter stands alone. Code snippets are real excerpts
from [`server.py`](../server.py) — line numbers may drift as the code evolves,
but the logic is stable. Where the engine is *SGLang*, the book says so and shows
how to adapt for other engines (Chapter 9).

## Contents

| ch | title | the short version |
|----|-------|-------------------|
| [01](01-what-we-are-monitoring.md) | What we're monitoring | Prefill vs decode, continuous batching, the mixed pass, why 2 GPUs serve 4 requests, KV cache, the six "bubbles", and the blind spot: gaps between requests (tool-call waits the engine can't see). |
| [02](02-what-the-engine-tells-us.md) | What the engine actually tells us | Gauges vs counters vs histograms, TP-rank duplication, label-split series, counter tick semantics, and the per-request gap. |
| [03](03-design-decisions.md) | Design decisions | Why a local poller + `ThreadingHTTPServer`, why stdlib-only, measured-vs-inferred, and the probe strategy. |
| [04](04-architecture.md) | Architecture | The `LiveMonitor` class, the thread model, the lock, data flow, the snapshot, the HTTP handler, and record & replay (offline mode). |
| [05](05-metric-aggregation.md) | Metric aggregation | Parsing Prometheus text, collapsing rank-duplicates, summing label splits, histogram buckets, counter deltas with reset detection, and the logical-name abstraction. |
| [06](06-bubble-detection.md) | Bubble detection | The ①–⑥ rules, thresholds, and why ③ is inferred. |
| [07](07-probe-layer.md) | The probe layer | Why probes exist, SSE streaming, reasoning models, TTFT/ITL/E2E math, caps, and the live tail. |
| [08](08-the-dashboard.md) | The dashboard | The four canvas panels, chips, bubble strip, probe table + tail, the replay transport (play/pause, ±60 s, 1×–64×, scrub), the "how it works" card — step-by-step source-level narration in replay, high-level current-situation narration on live — and the drawing choices (log scale, stacked KV, prompt-as-spike). |
| [09](09-portability.md) | Portability | Pointing it at another model/host, the logical-signal contract, the `--metrics` mapping, and graceful degradation. |
| [10](10-pitfalls-and-lessons.md) | Pitfalls & lessons | Every bug that mattered — including a `deque` that doesn't slice — and the design choices each one forced. |

## A note on honesty

This monitor deliberately keeps a line between **measured** (read straight from
engine metrics) and **inferred** (derived or synthesized). Bubble ③ and the probe
requests are the two things that are not direct engine telemetry, and the UI
labels both. Chapter 3 makes the case for that boundary; Chapter 10 shows where
blurring it would have produced quietly wrong numbers.
