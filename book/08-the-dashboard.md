# 08 · The dashboard

The front end is one static page (`live.html`), one stylesheet, and one
~600-line script (`live.js`) with **no dependencies** — no chart library, no
CDN, no build step. The server ships all three on one port, which is what made
"a local server" the right call (Chapter 3, decision 6).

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
  "probes": [ …last 20… ]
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
  `token_usage` gauge, which excludes the radix cache (Chapter 2, Trap 6).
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

This panel is where the counter semantics of Chapter 2 become layout:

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
(Δsum/Δcount, Chapter 5), on a **log scale**. The reason is a scale problem:
TTFT on the reference engine sits around 50–200 ms while E2E runs into
seconds — two orders of magnitude. A linear axis would flatten TTFT to the
floor and make it unreadable, which defeats the point of having it. The
log axis uses 1-2-5 ticks per decade so the grid stays honest.

## The bubble strip

Six cells, one per bubble: on-state color, the bubble's name, and the
**evidence note** from `bubbles()` (Chapter 6). Cell ③ carries a permanent
"(inferred)" tag. The strip sits directly above the panels because it's the
answer to "what's happening?" and the panels are the answer to "show me."

## The probe table and live tail

The bottom panel is the per-request layer (Chapter 7): the last 20 probes,
newest first, with status, prompt/completion tokens, TTFT/ITL/E2E, and
elapsed time. Live probes (`waiting` or `streaming`) get a highlight row and a
pulsing status — and while any probe is live, the page polls
`/api/probe/tail?id=P<n>` and renders the probe's text tail, so you watch the
named request's output **arrive**, thinking blocks and all.

The table is where the probe story lands: fire `burst ×4`, four rows appear as
`waiting`, flip to `streaming` as slots free, and the chips above them (queue,
decode rate, KV free) move in sync — the engine-level and request-level views
telling the same story at different zooms.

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
