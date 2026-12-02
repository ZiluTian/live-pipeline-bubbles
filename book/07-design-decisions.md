# 07 · Design decisions

Chapter 6 told us *what* the engine says. This chapter is *why* the monitor is
shaped the way it is. Each decision has a cost; the point is that the costs were
chosen deliberately.

## Decision 1: a local poller, not a push feed

The engine already serves `/metrics` in a standard format. Rather than add
instrumentation, a sidecar, or a message queue, we **pull**: a tiny loop fetches
`/metrics` every 0.5 s.

- **Pros:** read-only (zero impact on serving), no changes to the engine, trivially
  portable, works with any Prometheus endpoint.
- **Cons:** you can't see sub-0.5 s events, and a slow engine can make a poll
  overlap the next. We accept both: 2 Hz is far faster than a human can read, and
  we serialize poll state under a lock so overlap is safe.

A 0.5 s window is a deliberate trade: fast enough to catch a burst, slow enough
that the network cost of one small HTTP GET is negligible.

## Decision 2: stdlib only, one file

No `requests`, no `prometheus_client`, no framework. Just `urllib`, `http.server`,
`threading`, `json`, `re`, `collections.deque`.

Why?
- **Zero install friction.** `python server.py` is the whole setup. You can run it
  on a jump host, a laptop, a container, without `pip`.
- **Trust.** The entire data path is ~600 lines you can read in one sitting. When a
  number looks wrong, you can trace it to the line that computed it. A dependency
  tree makes that harder.
- **Portability.** No Python-version pinning beyond "3.x", no native builds.

The cost is that we hand-roll Prometheus parsing (Chapter 9) and HTTP serving
(Chapter 8). That's fine at this scale — the `/metrics` format is simple and stable.

## Decision 3: `ThreadingHTTPServer`, not asyncio

The server does three things concurrently: (a) poll the engine on a timer, (b)
serve the dashboard + JSON API to browsers, (c) run probe requests to completion.
`ThreadingHTTPServer` gives us a thread per HTTP connection with almost no code.
Probes run in their own daemon threads. The poller runs in its own daemon thread.
One `threading.Lock` guards the shared history/bucket state.

We considered asyncio (probes are I/O-bound) but rejected it: the workload is so
small that threads are simpler to reason about, and the lock discipline is obvious.
Asyncio would buy us nothing here and would obscure the code.

## Decision 4: measured vs inferred — a hard line

This monitor refuses to blur two kinds of data:

- **Measured** — read straight from engine metrics (running, queue, KV, decode
  rate, TTFT/ITL/E2E averages, bubbles ①②④⑤⑥).
- **Inferred / synthesized** —
  - **Bubble ③** (prefill-starved): the engine has no per-pass token budget, so we
    *infer* it from "decode dominant ~10 s with zero prompt tokens."
  - **Probe requests**: synthetic traffic *we* inject, because the engine exposes
    no per-request state (Chapter 6, Trap: the per-request gap).

The UI labels both. ③'s chip literally says "(inferred)"; the probe table says
"synthetic requests sent by this server." We think this honesty matters more than
a prettier number: a dashboard that quietly mixes real and synthetic data trains
you to distrust it the moment you catch one lie.

## Decision 5: probes are the per-request layer, and they're small

Since there's no per-request telemetry, the probe layer *is* the per-request
view. We deliberately make probes **small and capped** so they never distort the
very thing they're measuring:

- ≤ **8** concurrent probes (and `burst` is capped at 8),
- ≤ **256** output tokens each,
- a few hundred prompt tokens (the "med" probe is ~700 tokens — representative of a
  short agent turn, not a stress test).

The goal is a *representative* request you can follow, not a load test. Firing
`burst ×4` (four at once) is the exception, and it's intentional: it fills the
engine's 4 running slots so you can *watch* bubble ① form for real.

## Decision 6: the dashboard is the server's client

The server serves *and* is consumed by a static dashboard (`live.html` + `live.js`)
on the same port. The browser polls `/api/snapshot` every 0.5 s and redraws.
There's no build step, no separate frontend deployment — the monitor is one
process, one URL. (The "static file:// isn't enough" constraint from the original
requirement is exactly why a local server exists: the page needs a live JSON feed
and a probe API, which `file://` can't give it.)

## Decision 7: portability is a first-class contract

We did not want a SGLang-only toy. So the monitor depends on a **logical-signal
contract** (Chapter 13), not on SGLang's metric names:

- The dashboard reads *logical* names (`running`, `kvAvail`, `decodeRate`, …).
- A config table maps logical → actual metric name, defaulting to SGLang.
- `--metrics FILE.json` remaps any of them, so a different engine works by editing
  a table, not by forking the code.
- Missing signals degrade gracefully to `—`, never a crash.

That decision is what lets the same 600-line server run against "your" engine,
whatever it is.

## What we *didn't* do (and why)

- **No Prometheus/Grafana.** You could scrape the engine into Prometheus and build
  this in Grafana. We chose self-contained because it has zero external moving
  parts and runs anywhere Python does. (The monitor's aggregation logic is, in
  effect, the query logic you'd otherwise write as PromQL.)
- **No per-request tracing inside the engine.** We can't see into the scheduler, so
  we don't pretend to. We measure the outside and inject the inside (probes).
- **No write path.** The monitor never mutates engine state. The only "writes" are
  the probe requests, which are normal, bounded traffic.
