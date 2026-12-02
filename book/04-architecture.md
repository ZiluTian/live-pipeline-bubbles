# 04 · Architecture

The whole server is one class, `LiveMonitor`, plus an HTTP handler it builds and
three threads. This chapter walks the structure top to bottom.

## The pieces

```
LiveMonitor
 ├── state
 │    ├── history:  deque[point]   (maxlen ~2400, ~20 min @ 2 Hz)
 │    ├── gauges, buckets          (latest aggregated series)
 │    ├── last_counters, last_hist (previous sample, for deltas)
 │    ├── server_info, model_id
 │    ├── probes, probe_order, probe_seq
 │    └── lock: threading.Lock
 ├── engine side
 │    ├── refresh_server_info()    GET /get_server_info + /v1/models
 │    └── _poll()                  GET /metrics -> aggregate -> _make_point
 ├── analysis
 │    ├── _make_point()            counters/histograms -> window rates/averages
 │    ├── _flag_point()            b1..b6 flags per point
 │    └── bubbles()                latest flags + human-readable notes
 ├── probes
 │    ├── start_probe() / _run_probe() / probe_summaries() / probe_tail()
 └── serving
      ├── snapshot()               the JSON the browser consumes
      └── make_handler()           ThreadingHTTPServer handler (routes + _json/_file)
```

## The thread model

```
                ┌──────────────────────────────────────────────┐
  main thread   │  start()  ->  refresh_server_info()          │
                │  then serve_forever() on ThreadingHTTPServer │
                └───────────────────┬──────────────────────────┘
                                    │ spawns per request
        ┌───────────────────────────┼───────────────────────────┐
        │                           │                           │
  poll thread (daemon)        HTTP thread (one per     probe thread (daemon,
  _poll_loop()                browser/API connection)  one per probe)
   every poll s:              do_GET / do_POST         _run_probe()
   _poll()  ──────────────►   snapshot()               reads the SSE stream
                          (all under self.lock)         until [DONE]
```

Three independent worlds, one shared object:

1. **Poll thread** — the only thing that *produces* points. It fetches `/metrics`,
   aggregates, builds a point, flags it, and appends to `history`.
2. **HTTP threads** — the only thing that *consumes* state. `snapshot()` reads a
   consistent copy under the lock and ships JSON. The static-file routes and the
   probe API are here too.
3. **Probe threads** — each owns one synthetic request, streaming it to
   completion and recording its own `ttft/itl/e2e/text`. They write only to
   `self.probes[pid]`, which other threads read (also under the lock for the
   counter fields, but a probe's own fields are effectively owned by its thread).

## The one lock

`self.lock` guards the shared mutable state the poll thread writes and the HTTP
threads read: `history`, `gauges`, `buckets`, `last_counters`, `last_hist`,
`last_poll_ok/at`, and the probe bookkeeping (`probes`, `probe_order`,
`probe_seq`).

The discipline is simple:

- **Producer (poll):** acquire, swap in the new aggregates, build the point, append,
  release. The point is built *inside* the critical section so a reader never sees
  a half-updated state.
- **Consumer (snapshot):** acquire, deep-copy the latest point and the tail of
  history (`dict(h)` per point), build the probe summaries, release. The copies are
  what get serialized, so the browser sees a stable snapshot even while the poll
  thread advances.

Because every critical section is short (a few `dict` copies), the lock never
meaningfully blocks a browser. The probe threads touch `self.probes` but each probe
dict is mostly private to its own thread; the lock is taken only to bump the
sequence number and append to the order.

> We deliberately keep the lock coarse and the sections small rather than using
> fine-grained locks or lock-free structures. At 2 Hz with a handful of readers,
> correctness and clarity beat micro-optimization.

## Data flow, one cycle

```
/metrics (Prometheus text)
   │  fetch()
   ▼
_parse_collapsed(text)      -> {(name, canonical_labels): value}, TP-ranks collapsed (max)
   │
   ▼
aggregate(series)           -> (gauges {name: value}, buckets {hist: [(le,count)]})
   │                            (label-split summed; rank-dup maxed)
   ▼
_make_point(now, prev)      -> point {running, queue, kvUsed, kvAvail, ..., decodeRate,
   │                             avgTTFT, avgITL, avgE2E, promptTokRate, ...}
   │                            (window rates/averages from counter & histogram deltas)
   ▼
_flag_point(point)          -> point + {b1..b6}
   ▼
history.append(point)       (under lock)
```

`snapshot()` then packages `now` (the latest point), `history` (last ~240 points ≈
2 min), `bubbles` + `bubble_notes` (from `bubbles(now)`), `probes`, and the engine
metadata. That single JSON is everything the browser needs.

## The HTTP handler

`make_handler()` returns a `BaseHTTPRequestHandler` subclass that routes:

```
GET /            -> live.html
GET /live.js     -> live.js
GET /style.css   -> style.css
GET /api/snapshot        -> snapshot()
GET /api/probes          -> {probes: probe_summaries()}
GET /api/probe/tail?id=P<n> -> probe_tail(P<n>)   (404 if unknown)
POST /api/probe          -> start_probe(kind, burst)
*                        -> 404
```

Two helpers keep it terse:

- `_json(obj)` — serialize, set `Content-Type`, `Content-Length`, and
  `Access-Control-Allow-Origin: *` (so the page could be opened from a different
  origin if you ever split it out).
- `_file(path)` — read a file, pick a content type by extension, send with
  `Cache-Control: no-store` (we want the dashboard to always reflect the current
  server).

The probe `POST` body is `{"kind": "fast|med|long", "burst": n}`; it returns
`{"ids": [...], "error": ...}` and a `409` if the cap is hit.

## Why one class and not a framework

There's no routing framework, no ORM, no DI container — on purpose. The "API" is
four GET routes and one POST. A framework would add indirection for no benefit and
would hide the data path we want to stay readable. The handler is ~70 lines and the
class is ~450; the entire monitor fits in your head, which is a feature, not a
limitation.
