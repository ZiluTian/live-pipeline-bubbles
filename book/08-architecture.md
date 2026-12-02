# 08 · Architecture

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
  ├─ record / replay
  │    ├─ _rec_fh                (open JSONL; one raw line per successful poll)
  │    ├─ ReplaySource           (trace index: (ts, byte_offset) per record)
  │    ├─ _replay_load()         (pre-ingests the whole trace -> points array)
  │    ├─ _detect_steps()        (recorded points -> walkthrough steps: arrival/queue/decode/...)
  │    ├─ _replay_pump()         (advances the playback cursor on the recorded clock)
  │    └─ replay_control()       (play/pause/speed/seek, all under the lock)
 └── serving
      ├── snapshot(mode)           the JSON the browser consumes (live or replay half;
                                   replay adds replay state & steps)
      ├── live_step()              the current scheduling situation for the live narration
                                   card: last two points judged by the replay detector’s event rules
      └── make_handler()           ThreadingHTTPServer handler: /live + /replay (+ / picker),
                                   /api/snapshot?mode=..., probes (live half), /api/replay (replay half)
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

In **replay mode** the poll thread is replaced by a fourth world: a **replay
pump** thread that advances the playback cursor on the recorded clock (a
`bisect` over the trace's timestamps every 100 ms), while a one-shot
**replay loader** thread pre-ingests the whole trace into a points array before
serving starts. The HTTP threads and the lock are unchanged — `snapshot()`
just reads "up to the cursor" instead of "up to now".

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
GET /api/replay         -> replay state (replay mode only)
POST /api/replay         -> {"action": "toggle|play|pause"} / {"speed": n} /
                            {"frac": 0..1} / {"ts": epoch}  (replay mode only)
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

## Recording and replay

The monitor's data path is `raw /metrics text -> parse -> aggregate -> point ->
flags`. That ordering is what makes recording *cheap and future-proof*: the
thing worth keeping is the **raw text**, not our parse of it.

**The trace format** is JSONL with two kinds of lines:

```jsonc
// line 1 — session header: when, where, what config
{ "ts": 1780000000.123, "type": "session", "engine": "http://…",
  "model_id": "…", "server_info": { "tp": 2, "kv_total": 400491, … } }
// then one per successful poll — raw dump, timestamps from time.time()
{ "ts": 1780000000.623, "type": "metrics", "text": "# HELP sglang:…" }
```

Raw text, not parsed values, for two reasons: it is **engine-agnostic** (the
same file re-parses cleanly through the `--metrics` mapping of Chapter 13), and
it survives parser fixes (a trace recorded today replays correctly through
tomorrow's `server.py`). The cost is size: SGLang's dump is verbose (~150 KB
per poll), so a clean 2 Hz session is ~1 GB/hour — record sessions, not days.

**The recording side** is deliberately boring: `start()` opens the file in
append mode, writes the header, and `_poll()` writes one line *after* a
successful ingest. A failed poll writes nothing — a gap in the trace is an
honest gap (the poll really didn't happen), and the replay clock simply skips
it. Nothing else in the live path knows recording is on; the only visible side
effect is the `record` field in the snapshot, which the UI turns into a
`● REC` badge.

**The replay side** has three moving parts:

1. **`ReplaySource`** indexes the file without loading it: one
   `(ts, byte_offset)` pair per record (streamed in a first pass), so seeking
   is a `seek()` + one `json.loads`.
2. **`_replay_load()`** pre-ingests the *entire* trace into a points array
   before serving starts — same `_parse_collapsed -> aggregate -> _make_point
   -> _flag_point` chain, with the previous counters/histograms threaded
   through sequentially. This is the key guarantee: **replay numbers are
   computed by the same code over the same bytes**, so a panel you can't
   explain live, you can replay and scrub until you can. Pre-loading also makes
   seeking O(1) — every frame already exists. Note the chain is passed the
   *trace's* `server_info` (from the session header), so bubble thresholds like
   the ② chunk gate come from the recorded engine's config, not the live
   engine's — matters when both halves run at once.
3. **`_replay_pump()`** advances a cursor on the *recorded* clock. Playback is
   anchored: `replay_time = (wall_now - wall_anchor) * speed + ts_anchor`,
   re-anchored on every play/speed/seek so a speed change never jumps the
   picture; the pump does a `bisect` over the timestamp index every 100 ms.
4. **`_detect_steps()`** (replay only) turns the finished points array into a
   step-by-step account of the scheduling story — the *walkthrough* (Chapter
   8). A two-pass state machine over the same gauges the live dashboard uses:
   a *run* (maximal range with `running > 0`) opens with an *arrival* or
   *admission* beat, running/queue transitions inside it become
   *admission/completion/retraction/queued* beats (the
   `num_retracted_reqs` counter is what separates a completion from a
   retraction), and the quiet stretches between beats become *decode*
   fillers; stretches with running and queue both zero for ≥ 3 s become
   *idle* steps. Each step is `{kind, start, end, stats}` — timestamps plus
   plain aggregates over its window (n arrived, peak queue, average rate,
   prompt-token jump, and the KV/cache evidence the narration cites:
   occupancy at the step's end, free tokens, cache-hit rate, windowed ITL).
   It never reads the trace's text, so a step is always a
   restatement of numbers the panels already show; blips are dropped and a
   busy trace caps at 60 steps, beats first. The same event rules — in a
   single-step form over the last two ingested points — drive `live_step()`,
   which reports what the live scheduler is doing *right now* for the live
   half's narration card.

The snapshot in replay mode is the same shape as live: `now` is the point at
the cursor, `history` is the 2 min *before* the cursor, `bubbles` are recomputed
from that point, and a `replay` object carries `playing / speed / pos_frac /
ts` for the transport plus the `steps` list for the walkthrough. Symmetrically,
the live snapshot carries `live_step` — the current situation from
`live_step()` above. What changes
in the UI (Chapter 12): the wall clock becomes the recorded clock, the probe
layer is disabled, the probe buttons are replaced by the transport bar, and the
walkthrough card gets the step-by-step, source-level narration — while on
`/live` the same card narrates `live_step` at a high level, refreshed every
poll.

**One process, both modes.** The two halves are independent state machines that
can coexist: `--replay TRACE` no longer replaces the live half, it *adds* one
(`--no-engine` is what disables the live half for a replay-only server). The
routing that makes this visible:

- `GET /live` — the live dashboard (probes, no transport, high-level card);
- `GET /replay` — the same page, transport + deep walkthrough, no probes;
- `GET /` — a tiny picker when both halves run; a 302 to the only half
  otherwise (so a replay-only laptop server just works);
- `GET /api/snapshot?mode=live|replay` — the `?mode` parameter selects the
  half; omitted defaults to the only enabled one. The page learns its mode
  from its own URL path (`/live` vs `/replay`) and polls accordingly;
- the probe endpoints (`/api/probe*`, `/api/probes`) serve the live half only,
  `/api/replay` the replay half only; a disabled half answers with a JSON 404
  and its page URL 302s to the enabled half.

Each snapshot is stamped with the half's own identity: the live one carries the
live engine URL and `server_info` (from `/get_server_info`), the replay one
carries the *recorded* engine URL and config from the trace's session header —
so a scrubbed sample trace shows `http://127.0.0.1:30000` on the `/replay`
page even while the live half talks to a real engine on a private IP.

## Why one class and not a framework

There's no routing framework, no ORM, no DI container — on purpose. The "API" is
four GET routes and one POST. A framework would add indirection for no benefit and
would hide the data path we want to stay readable. The handler is ~90 lines and the
class is ~600 (a little over 1000 with the record/replay machinery); the entire
monitor still fits in your head, which is a feature, not a limitation.
