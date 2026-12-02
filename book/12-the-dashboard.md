# 12 · The dashboard

The front end is one static page (`live.html`), one stylesheet, and one
~900-line script (`live.js`) with **no dependencies** — no chart library, no
CDN, no build step. The server ships all three on one port, which is what made
"a local server" the right call (Chapter 7, decision 6).

## The poll loop

The page fetches `/api/snapshot` every 500 ms — the same cadence as the
engine poll, so the UI is at most one cycle behind the truth. The snapshot is
the whole world the page needs:

```jsonc
{
  "engine": "http://…",
  "server_info": { "model": "…", "tp": 2, "kv_total": 400491, "chunk_prefill": 4096, … },
  "model_id": "…",
  "poll": { "interval": 0.5, "ok": true, "stale_ms": 120 },
  "now": { "running": 3, "queue": 0, "kvAvail": 850, "decodeRate": 412, "b1": false, … },
  "bubbles": { "b1": false, … },
  "bubble_notes": { "b1": "queue clear", … },
  "history": [ …~240 points… ],
  "probes": [ …last 20… ],
  "live_step": { "kind": "decode", "stats": { … } }
}
```

The header's live dot is driven by `poll.ok` and `poll.stale_ms`: green when a
snapshot arrived recently, red when polling has stopped — a dead engine is
visible in the UI within about 1 s, not discovered later.

## The chips

The chip row is the "numbers you check first" strip: running/slots, queued,
KV pool occupancy, decode tok/s, prompt Δ/window, cache-hit, completions/s,
windowed TTFT/ITL/E2E, retractions.

Two chips encode decisions from earlier chapters:

- **KV occupancy** shows *true* pool occupancy, `kvUsed + kvEvict` over
  `kvTotal`, with the free-token count next to it — **not** the engine's
  `token_usage` gauge, which excludes the radix cache (Chapter 6, Trap 6).
  The number on the chip and the number on the KV gate (②) are the same number,
  deliberately: one definition, two places.
- **decode tok/s** comes from the per-token ITL `_count` delta, not from the
  engine's own `gen_throughput` gauge — the panel below cross-checks the two.

## The four panels

All four are `<canvas>` elements redrawn every snapshot, over a fixed window of
the last ~240 points (≈ 2 min at 2 Hz). Common machinery: `drawGrid` (axes +
"nice" integer or 1-2-5 ticks), `seriesLine` (stroked series), `seriesArea`
(filled series), and a shared y-mapper that is either linear or log — so the
axis logic is written once and reused.

### ① Requests in flight

Running requests as a filled bar against the **running-slot cap** (from
`server_info.max_running`, 4 on the reference engine), with the **queue
depth stacked on top** in a hatched gray — the visual definition of bubble ①:
anything above the cap line is waiting. Retractions (KV pressure pushing
requests out) tick as a small counter. When ① is active, the panel highlights.

### ② KV cache

A stacked area: **active** (blue) + **evictable / radix-cache** (amber) against
the total budget, so the *shape* of the pool is visible — and the gate line:
`total − chunk`. When the free region (everything above the stack) drops below
one chunk, the gate closes and ② fires. The hint text under the panel spells
out the active/cache distinction, because the first time you see a pool that's
"97% full" while decode chugs along, the radix cache is the thing to explain.

### ③④⑥ Token throughput

This panel is where the counter semantics of Chapter 6 become layout:

- **decode tok/s** (`decodeRate`) is a line — the engine's heartbeat, smooth
  and continuous because ITL samples tick per token.
- **prompt tokens** are **not a line**. The prompt counter is batched at
  request completion, so plotting it as a rate gives spikes with flat
  between. The panel instead draws each spike as a labeled vertical band with
  its token count — big prefills (④) read as events, which is what they are.
- the engine's own `gen_throughput` gauge rides along as a dashed
  cross-check of the measured decode rate.

A design rule fell out of building this panel: **plot a signal the way its
source ticks.** Per-token counters → lines; completion-batched counters →
events. Forcing a batched counter into a line is the single most common way
to make a real dashboard look broken.

### Latency (windowed averages)

TTFT, ITL, and E2E window averages from the histogram deltas
(Δsum/Δcount, Chapter 9), on a **log scale**. What they measure is the
*inside* of a request only — each metric closes when the stream ends — so the
gaps *between* requests (client-side work, e.g. tool execution in an agent
loop) are not in these numbers; on a single-client engine those gaps show up
as ⑤ instead (Chapter 5 covers that boundary at length). The reason for the
log axis is a scale problem:
TTFT on the reference engine sits around 50–200 ms while E2E runs into
seconds — two orders of magnitude. A linear axis would flatten TTFT to the
floor and make it unreadable, which defeats the point of having it. The
log axis uses 1-2-5 ticks per decade so the grid stays honest.

## The bubble strip

Six cells, one per bubble: on-state color, the bubble's name, and the
**evidence note** from `bubbles()` (Chapter 10). Cell ③ carries a permanent
"(inferred)" tag. The strip sits directly above the panels because it's the
answer to "what's happening?" and the panels are the answer to "show me."

## The probe table and live tail

The bottom panel is the per-request layer (Chapter 11): the last 20 probes,
newest first, with status, prompt/completion tokens, TTFT/ITL/E2E, and
elapsed time. Live probes (`waiting` or `streaming`) get a highlight row and a
pulsing status — and while any probe is live, the page polls
`/api/probe/tail?id=P<n>` and renders the probe's text tail, so you watch the
named request's output **arrive**, thinking blocks and all.

The table is where the probe story lands: fire `burst ×4`, four rows appear as
`waiting`, flip to `streaming` as slots free, and the chips above them (queue,
decode rate, KV free) move in sync — the engine-level and request-level views
telling the same story at different zooms.

## The replay transport

When the snapshot's `mode` is `replay`, the header changes owners: the probe
buttons disappear and a **transport bar** appears in their place (Chapter 8
explains the server side; here is the UI). It renders the `replay` object the
snapshot carries — `playing`, `speed`, `pos_frac`, `ts` — and every control is
a `POST /api/replay`; the 500 ms poll only *paints* state, so the page holds no
clock of its own and two tabs can't disagree about where playback is.

- **Play/pause** (`⏸` / `▶`, `↻` at the end — one click restarts).
- **±60 s** — `{"ts": <current> ∓ 60}`; the server clamps to the trace.
- **Speed** — `1× 2× 4× 16× 64×` buttons (`{"speed": n}`); the active one is
  painted from the server's state, and the server re-anchors playback so the
  picture never jumps when speed changes.
- **Scrubber** — a pointer-driven bar: `pointerdown/move` send `{"frac": 0..1}`
  and paint the fill locally (the `scrubbing` flag stops the poll from
  fighting the drag); `pointerup` hands control back to the pump.
- **Time readout** — `3:12 / 8:34 · 14:22:31`: position over the trace
  duration, then the *recorded* wall-clock time of the frame (the engine's
  clock, not yours).

The other chrome follows the mode: the header tag reads "replay · recorded
trace", the live dot goes purple (`replay` / `replay · paused` / `replay ·
end`), and the blurb + footer swap to say the data is a recorded trace going
through the live pipeline. Symmetrically, live mode with `--record` shows a
`● REC <path>` badge so nobody has to wonder why the trace file is growing.

## The walkthrough (how the scheduler works)

Replay doubles as a teaching tool, and the walkthrough is where that lands. A
four-minute trace, played back, shows you *that* the scheduler did things;
it does not tell you *what* each visible event means, or *why*. The
walkthrough turns the recorded points into a step-by-step narration of the
scheduling decisions — and it stays honest the same way everything else does:
it only narrates what the gauges actually show. The card is a **default
feature of both pages**: in replay it walks the recorded timeline with a
source-level narration, and on `/live` it narrates the *current* situation
(from the last two polls, high-level) — same card, same highlights, two
registers, because live updates twice a second while replay has all day.

### Step detection (server side)

`_detect_steps()` runs once, when the trace is ingested, over the same points
array the replay pump plays — no second data path, no second parser. It walks
the timeline in two passes:

1. **Runs** — maximal ranges where `running > 0`. Each run opens with a beat:
   an *arrival* if it started from idle, an *admission* if requests were
   already queued. Inside a run, the running/queue transitions become beats:
   running up → *admission*, running down → *completion* (or *retraction*,
   when the `num_retracted_reqs` counter ticks up in the same window — that
   one gauge is what tells "a request left because it finished" from "a
   request was pushed out"), queue 0→n → *queued*, n→0 → *drain*.
2. **Fillers** — quiet stretches between beats long enough to matter become
   *decode* steps (average running count and decode rate over the window),
   and stretches where running *and* queue are both zero for ≥ 3 s become
   *idle* steps — with the radix-cache occupancy at the end of the stretch,
   because "idle" is exactly where "the pool is 96% full but nobody is using
   it" becomes visible.

Each step carries `{kind, start, end, stats}`. `start`/`end` are recorded-clock
timestamps, and `stats` are just aggregates over that window: how many
arrived, the queue's peak depth, the average decode rate, the prompt-token
jump — plus the evidence the deep narration cites: KV occupancy at the step's
end (active + cache, over the budget), free tokens against the chunk gate,
the cache-hit rate, the windowed ITL, and the retraction delta when it
matters. Blips are dropped (except the story beats themselves — a 0.5 s arrival
is still an arrival), and a very busy trace caps at 60 steps, prioritizing
beats over filler. The list ships in the snapshot as `replay.steps`.

Note what the detector does *not* do: it never reads the trace's text. It is
a state machine over the same gauges the live dashboard uses, so a step is
only ever a restatement of numbers you can see in the panels — which is the
whole point of a teaching tool that must not lie.

### The card, the dots, the highlights (client side)

The card is a **default feature of both pages, not an add-on**: `stepOpen`
starts out `true`, so as soon as there is something to say — the trace
ingested in replay, two ingested polls on `/live` — the card is on and
narrating. Close it with the card's ✕ when you just want to watch the
panels; while the card is closed, a "how it works" button appears next to the
transport (where the transport would be, on `/live`) as the way back — it is
hidden entirely while the card is on, so the default view carries no toggle
for a default feature.

In replay the card walks the detected step list:

- **The card** sits below the transport: `step N / M` with the recorded time
  span, a kind chip, a one-line title ("Concurrent arrival — 2 requests",
  "Steady-state decode · 265 tok/s"), and a 2–3 sentence narration with the
  step's stats interpolated in. The card *follows the cursor*: the current
  step is the last one whose `start` is at or before the playback time, so
  scrubbing, seeking, and auto-play all just work — no separate playback
  state to keep in sync.
- **Navigation** — `«` / `»` seek to a step's start (`{"ts": start}`, the same
  control as any other seek), each step is a **dot on the scrubber** (click =
  seek to it), and an *auto-play* checkbox sets 1× and lets the card advance
  on its own.
- **Highlights** — each kind highlights the bubbles and panel the narration
  is talking about (arrival → ①②, completion → ④②, decode → ⑥, idle → ⑤②),
  so while the story is told, the eye is pointed at the evidence.

On `/live` the same card has one situation instead of a list: it narrates
`s.live_step` (Chapter 8) with the high-level register — a couple of
sentences, the current numbers, the same highlights — and re-renders on every
poll, so the narration tracks the engine rather than a cursor. What it drops
in that mode is the step machinery: no `«` / `»`, no auto-play, no scrubber
dots (there is no recorded timeline), and the `step N / M` counter becomes a
live clock.

The narrations also carry the honest-facts list from Chapter 6, because a
walkthrough is exactly where those facts get taught: prompt tokens batch at
*completion*, so ④ lights at the *end* of a request's life, not the start of
its prefill; a finished request's KV does not free up, it becomes evictable
radix-cache; the slot count is continuous-batching economics, not a
tensor-parallelism knob; and — with `enable_mixed_chunk` off on this engine —
a pass is either prefill or decode, and prefill wins when it's due: the
running decoders wait one pass, and that wait is the ITL blip (Chapter 2).
The
idle narration adds the last boundary: TTFT/ITL/E2E cover request-internal
time only, so the time a client spends between turns (running a tool,
composing the next prompt) is in none of the latency numbers — it shows up
as ⑤.

In replay the narration goes one level deeper still: it names the machinery.
Each beat is grounded in the SGLang source (verified against v0.5.x) —
`event_loop_normal()` in `scheduler.py` spinning the loop even when idle,
`get_next_batch_to_run()` pulling the next request off the `waiting_queue`
under the slot cap and the KV gate, `running_batch.merge_batch()`
(`schedule_batch.py`) joining finished prefills into the decode batch,
`check_decode_mem()` /
`retract_decode()` when the pool can't cover the next decode step,
`release_kv_cache()` handing a finished request's KV to the radix tree, and
`match_prefix()` / `evict()` deciding what the next prefill gets to skip. A
teaching tool that cites its sources: every number in the narration comes
from the trace's own gauges, and every function name can be opened and
followed.

## Why canvas, not DOM/SVG, and no chart library

At 2 Hz × 240 points × 4 panels, a DOM/SVG chart means mutating hundreds of
elements per snapshot; canvas means one `clearRect` and a few `stroke()`
calls. Full-redraw canvas is trivially fast at this size and keeps the whole
front end to vanilla JS.

No chart library is a portability decision, not an aesthetic one: the monitor
has to run on a LAN where there may be no CDN, and "one file, stdlib only"
should hold end to end — server *and* client. The cost (hand-rolled axes,
ticks, legends) is the same cost as the hand-rolled Prometheus parser: small,
and fully readable.

## Honesty in the chrome

The footer states the method in plain words: which gauges, which aggregation
(rank-dup collapsed, label-split summed), and the per-request gap — "the
engine exposes no per-request state over HTTP; probes are the per-request
layer." A dashboard that explains its own epistemology in the footer is one
you can trust when the numbers disagree with your expectation: you know
*which side* of measured/inferred the surprise came from.
