# 05 · What the scheduler can't see

Everything so far has been *inside* the engine: passes, pools, queues,
gates. This chapter is the boundary of that view — the class of waiting that
the scheduler cannot observe at all, and what that boundary means for every
number a monitor (this one included) can honestly report.

## The per-request gap

The first thing to establish, because it defines a whole feature of Part II:
**the engine exposes no per-request state over HTTP.** We checked —
`/get_load`, `/v1/get_load`, `/load`: all 404. The metrics endpoint serves
engine-level aggregates; there is no endpoint answering "what is request
number 42 doing right now, and when did it start?" You cannot *read* the
per-request layer of this scheduler from outside. You can only read
aggregates (`num_running_reqs`, `kv_available_tokens`, …), and you can
*inject* known requests and time them yourself — which is exactly the probe
layer (Chapter 11), and it is labeled synthetic for that reason.

That is a design choice in the engine, not an oversight to grumble about:
per-request state is precisely the thing that changes at token frequency, and
serving it over HTTP for hundreds of in-flight requests would be a tax on
the scheduler. The engine chose aggregates.

## The agent loop's blind spot

There is a second, subtler blind spot, and it matters because this engine
serves an agent: **the gap between a client's requests is invisible to it.**

Each model turn is its own request:

```
turn k:    [request k]   prefill + decode → response ends with a tool call
           ─────────────── the engine is DONE with request k; its metrics are closed
           (the harness runs the tool: 0.2 s … 60 s)     ← the engine sees: nothing
turn k+1:  [request k+1] prefill (conversation + tool result) + decode
```

While the tool runs, **no request is in flight for this conversation**: the
running slot was released at stream end, and the scheduler has no object to
label "waiting for a tool call." It cannot queue what it cannot see. Two
regimes follow, and the dashboard tells you which one you're in:

**Single-client engine (this engine, during an agent session).** If nothing
else is running, the engine is simply idle: `running = 0`, `queue = 0`,
bubble ⑤, and `scheduler_idle_seconds_total` ticks. On a single-client
agentic workload, essentially *all* inter-request time — tool execution, user
thinking, anything client-side — lands in ⑤, unattributed. That is not a
defect of the monitor; it is structural: a server cannot observe what the
client does between requests. The ⑤ dips during an agent session are, second
for second, the tool calls between turns.

**Shared engine.** Other traffic keeps `running > 0` through your gaps, the
idle counter does not advance, and ⑤ stays off — your tool waits are then
*invisible*, and the only trace is the idle counter's **silence** during a
known client gap: a 7-second tool call with Δ idle-seconds ≈ 0 is proof the
engine was busy with someone else's requests. A monitor can show both regimes;
it cannot label the gap itself.

## The latency boundary: what TTFT / ITL / E2E do and don't cover

The engine's latency histograms close when the request's stream ends:

- **TTFT** — request lands → first output token;
- **ITL** — between output tokens, *within* the request;
- **E2E** — request lands → stream ends.

"Model finished, waiting for the tool result" is in **none** of them.
Agentic round-trip time is a client-side quantity; a dashboard that showed
it would be measuring the *harness*, not the engine. So the monitor draws its
boundary exactly at the request: latency panels cover request-internal time
only, and inter-request time shows up as ⑤ (single-client) or not at all
(shared). The Latency panel's hint says so in plain words, and the
walkthrough's idle narration repeats it, because it is the boundary people
cross most often.

**If you want the gap measured**, measure it where it happens: a client-side
wrapper that stamps *stream ended* and *next request submitted* yields an
inter-request-gap series — the only honest source of "time waiting on tool
k." An engine-side monitor could *display* such gaps if the client sent them
(an annotation endpoint), but it cannot produce them.

## What the radix cache does (and doesn't) cover here

It is worth stating the cache's role in the blind spot precisely, because it
is easy to over- or under-claim:

- **It makes the loop affordable, not visible.** Turn k+1's prefill is
  cheap because the conversation prefix is still in the tree (Chapter 3) —
  `cached_tokens_total` and `cache_hit_rate` show the reuse. But the cache
  tells you nothing about *why* the next request took 40 seconds to arrive.
- **It has a horizon.** If the gap outruns the LRU horizon, the prefix is
  evicted and turn k+1 re-prefills from scratch — visible as a hit-rate drop
  and a ④ spike. The cache's erosion rate is a function of how much other
  traffic walks through the tree, which the monitor shows but does not
  explain.

## The epistemology, stated once

Part I has used two kinds of claims, and the distinction will matter
throughout Parts II and III:

- **Measured** — read straight from the engine's gauges/counters (the pool
  partition, the queue depth, the retraction tick).
- **Inferred or synthetic** — derived (bubble ③, "no prefill for ~10 s") or
  injected (the probe requests, Chapter 11).

The monitor's UI labels both — ③'s chip says "(inferred)", the probe table
says "synthetic requests sent by this server" — and the case for keeping the
line hard is Chapter 7. The same discipline applies to this book: where a
chapter says "the source does X," it is a citation; where it says "we
measured Y," it is a number from `/metrics`; where it says "we infer Z," the
rule that produces it is on the page.

Next chapter is the window through which all of this is observed: the
engine's own telemetry, and what each metric — and each of its traps —
actually tells you about the machinery above.
