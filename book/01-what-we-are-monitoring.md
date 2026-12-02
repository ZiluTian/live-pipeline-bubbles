# 01 · What we're monitoring

Before touching any code, you have to be precise about *what* you're looking at.
A "live LLM monitor" is a phrase that can mean a lot of things. This chapter fixes
the vocabulary, because every design decision later is a consequence of it.

## Prefill and decode are different animals

A transformer serves a request in two very different phases:

- **Prefill** — run the whole prompt through the model at once, in parallel. It's
  compute-bound: one big matrix multiply over `prompt_tokens`. Fast per-token,
  but it does *all* the prompt's work up front, and it's what produces the first
  output token.
- **Decode** — generate the reply one token at a time. Each step re-reads the
  *entire* conversation (prompt + everything generated so far) from the **KV
  cache**, computes one new token, and appends its KV to the cache. It's
  memory-bandwidth-bound and latency-bound: one token per forward pass.

The two phases have almost no overlap in a single request, but a good serving
engine runs *many* requests at once, interleaving them. That's the core idea of
the next section.

## Continuous batching

Naive batching would wait for a whole group of requests to finish before starting
the next group. **Continuous batching** (a.k.a. in-flight batching) instead works
at the *iteration* (forward-pass) level: every pass, the scheduler assembles a
batch out of whichever requests need work — some are mid-prefill, some are
mid-decode — and the GPU runs that mixed batch. A request that finishes frees a
slot mid-stream; a new request can join mid-stream. No pass is reserved for one
request.

Two engine knobs shape this (both visible on our dashboard):

- **max running requests** — a hard cap on how many requests can be in flight in
  a pass. On the engine we monitor it's `4`. When more than 4 requests want to
  run, the extras wait in a queue. (That's bubble ①.)
- **chunked prefill** — a long prompt isn't prefilled all at once. It's chopped
  into chunks (here, `4,096` tokens) so a giant prompt doesn't monopolize a pass
  and starve everyone's decode. Each chunk is one unit of prefill work.

## The mixed pass: how prefill and decode share a forward pass

"Continuous batching" is still too vague until you ask: *what is in one
forward pass?* Because the pass is the engine's unit of time, everything the
dashboard shows reduces to pass composition. On a busy engine a pass normally
contains **both** kinds of work:

```
pass N  =   [ prefill work:  up to 4,096 new prompt tokens ]
          + [ decode work:   one token for each running decode request ]
```

Both halves run in the *same* batch through the *same* forward pass: the
prefill tokens are computed all at once (the big GEMM over their own prefix),
and each decode token re-reads its full cached context and emits one token.
They share one pass, one GPU, one wall-clock interval — which is exactly why
they interact.

### Why the scheduler deliberately mixes them

A pure-decode pass is the worst case for the hardware. At most 4 decode
requests, one token each — that's at most 4 tokens of *new* compute in the
pass, yet the pass must stream the **entire KV of every decode context** to
do it. The gauge `decode_sum_seq_lens` measures precisely this: the sum of the
context lengths in the running decode batch, i.e. how much KV the decode half
of the pass has to read. Small compute, large memory traffic, GPU mostly idle.

A prefill chunk changes the shape of the pass: up to 4,096 tokens of dense,
compute-bound work in the same interval, keeping the SMs busy and amortizing
the pass's fixed cost. The price is paid by the decode tokens *in that pass*:
they sit in the batch for the whole pass, so their inter-token latency for
that step equals the full (longer) pass time. That's the fundamental trade of
mixed scheduling:

| more prefill per pass | less prefill per pass |
|-----------------------|-----------------------|
| GPU compute utilization ↑ | decode ITL ↓ (short passes) |
| decode ITL ↑ (long passes) | GPU utilization ↓ (decode-only passes under-fill the SMs) |

The chunk size (4,096 here) is the tuning knob for exactly this trade:
enough prefill work per pass to keep the machine busy, small enough that a
single pass doesn't stall the decode side for too long. It's a config value,
not a constant of physics — which is why the monitor reads it from the engine
rather than assuming it.

*(The reference engine also runs speculative decoding — 4 draft tokens per
pass, verified by the target model. Decode can then emit several accepted
tokens per pass per request; the ITL counter still ticks once per accepted
output token, so every rate in this book is unchanged by that optimization.)*

### The four constraints that shape a pass

The scheduler assembles each pass subject to all four of these, all visible on
the dashboard:

1. **Slot cap** — at most `max_running_requests` (4) requests in the running
   batch; a fifth waits in the queue (①).
2. **KV admission** — a *new* prefill chunk is admitted only if there is free
   KV for it (②). In-flight prefill of an already-admitted request continues.
   If pressure gets severe, the engine can **retract** running decode requests
   (roll them back to free KV) — `num_retracted_reqs` counts that, and the
   dashboard shows it as a tick.
3. **Chunk budget** — the prefill half of a pass is capped at one chunk
   (≤ 4,096 new prompt tokens; several short prompts can be packed up to the
   budget).
4. **Order** — the reference engine schedules `fcfs`: queued requests are
   admitted in arrival order. (Other policies exist; the config line shows
   which one you're watching.)

### A pass-by-pass trace on the reference engine

Setup: 4 slots, 4,096 chunk, 400,491-token KV pool, fcfs. Steady state: four
decode requests running — including, if you're reading this on the machine next
to it, *this conversation*.

| step | pass contents | what the dashboard shows |
|------|---------------|--------------------------|
| P0 | 4 decode tokens | steady decode rate (~300–600 tok/s); flat ITL |
| a 9,000-token request arrives | — | queue = 1 → **① lights** (waiting for a slot, not for the GPU) |
| P1 | slot frees → prefill chunk 1 (4,096) + 3 decode tokens | pass stretches; the 3 decodes in it wait a full pass → **ITL blip** in the latency panel; free KV drops ~4,096 |
| P2 | prefill chunk 2 (4,096) + 3 decode tokens | same shape; KV pressure grows |
| P3 | prefill chunk 3 (808) + 3 decode tokens | prefill done; request joins the decode batch |
| P4… | 4 decode tokens | full batch again; ITL recovers |
| the 9k request finishes | — | the prompt counter jumps ~9,000 in one window → **④ spike** in the throughput panel |

Three things in that trace are worth staring at:

- **④ fires at completion, not during prefill.** `prompt_tokens_total` is
  batched at request completion (Chapter 2), so the big-prefill spike appears
  when the request *finishes*. The prefill passes themselves leave a
  different trace: an ITL blip and a brief dip in decode rate (longer passes
  ⇒ fewer passes per second ⇒ fewer decode tokens per second).
- **② can close mid-trace.** If free tokens drop below 4,096 between P1 and
  P2, chunk 2 waits — in-flight prefill continues, *new* prefill is blocked.
  The KV panel shows this as the free region getting squeezed against the gate
  line; the chip and the gate read the same number on purpose.
- **① is a slot story, not a GPU story.** During P1–P3 the GPU is busy with
  prefill, yet `queue = 1` keeps ① lit. A request waiting for a slot is
  waiting even while the machine is fully committed.

### The six bubbles as statements about pass composition

With the pass as the unit, each bubble is a clean claim about what passes
contain:

- **①** — passes are running and the queue is non-empty: work exists that has
  no slot.
- **②** — the next pass cannot take *new* prefill: the KV admission gate is
  closed.
- **③** — for ~10 s, passes contained *only* decode: the prefill half of the
  mixed pass is empty. This is an inference, and it has a deliberate
  ambiguity: "no prompt tokens" is true both when prefill is *starved*
  (blocked by ②, or out-scheduled) and when there is simply *nothing to
  prefill* (queue empty). ① and ② are what disambiguate — which is why ③ is
  labeled "(inferred)" and never presented alone (Chapter 6).
- **④** — a big prefill just *completed*: the batched-counter spike is the
  afterimage of the heavy prefill passes a few seconds earlier.
- **⑤** — no passes at all: the scheduler's idle counter is running.
- **⑥** — passes are running but the decode half is thin (1–2 requests):
  short passes, under-filled GPU, low total decode rate.

### How each panel sees the mixed pass

| dashboard signal | what it is, in pass terms |
|------------------|---------------------------|
| running/slots + queue (①) | pass admission: who's in the running batch, who's waiting outside it |
| free KV vs one chunk (②) | whether the next pass is allowed to carry new prefill |
| decode tok/s (ITL `_count` delta) | decode tokens/sec = passes/sec × decode tokens/pass — the heartbeat of the decode half |
| `decode_sum_seq_lens` | how much KV the decode half must read each pass — the reason decode is bandwidth-bound |
| windowed ITL average | pass length from the decode side's viewpoint: it *spikes while prefill shares the pass* |
| prompt Δ/window (④) | batched at completion — a big prompt that *finished*, not one starting |
| retraction ticks | KV pressure forcing decode requests out of the running batch |

This table is the map for the rest of the book: Chapter 5 turns the engine's
raw series into these signals, Chapters 6 and 8 turn them into flags and
pictures, and every time a panel looks strange, the question to ask is
*which half of which pass does this number count?*

## Why 2 GPUs can serve 4 concurrent requests

The config line reads `TP=2 · 4 running slots`, and the first question is:
two GPUs, so two requests?

**No. Tensor parallelism splits the *model* across GPUs; it does not split
the *requests*.** The "2" and the "4" answer different questions.

**What TP=2 actually does.** Each GPU holds half of every layer's weight
matrices, and every forward pass requires *both* GPUs, exchanging activations
at each layer. From the model's point of view, the 2-GPU box is one machine
with more HBM capacity and bandwidth — that is all TP buys: it lets a model
that would not fit on one GPU (here, 27B at NVFP4, plus a large KV pool) run
as a *single instance*. Double the TP and you get a bigger model or a bigger
KV pool, not more concurrent requests.

**Then where does the "4" come from?** From the economics of continuous
batching (the section above):

- **The weights are paid for once and shared by every in-flight request.**
  The ~27B model at 4-bit (order-of-magnitude: a little over 15 GB in total,
  split across the two GPUs) sits in HBM whether 1 or 4 requests are running.
  Adding a request adds *no* weights.
- **Each request adds only its KV cache** — one entry per token of its
  conversation (hundreds of KB per token, order of magnitude), growing by one
  entry per generated token. So concurrency is bought with KV-pool space, not
  GPU count: with a 400,491-token pool, four long-context agent conversations
  use a fraction of it, and the rest is left for the radix cache.
- **Pass latency also caps it.** Every forward pass carries up to 4 decode
  tokens (one per running request) plus the prefill chunk (≤ 4,096 tokens);
  the pass's duration is the decode ITL for *every* request in that pass.
  Bigger running batch → more total tokens/second, but longer passes and
  higher per-stream latency. `max_running_requests = 4` is the balance the
  operator chose between those two; it is a configuration value, not physics
  — push it up and the KV budget (②) or the ITL budget complains first.

So the full chain is: 2 GPUs → one model instance (TP=2) → one shared weight
set + one 400,491-token KV pool → room and acceptable pass latency for ~4
long-context conversations → the slot cap set to 4.

The dashboard can check this arithmetic live: with 3 requests running, the
decode rate reads ~480 tok/s — ≈ 160 tok/s *per stream* — which is exactly
why ⑥ (light decode) fires as the running count shrinks: total decode rate is
streams × per-stream speed, and the panel shows the product.

**If you want more concurrency, add replicas, not tensor.** The scaling knob
for request *count* is **data parallelism**: N model replicas, each with its
own GPU group and its own KV pool, fronted by a router. TP scales "how big a
model / how much KV per request"; DP scales "how many requests at once". On
this stack, DP looks like a second SGLang instance (possibly on another
node) — and each replica would appear as its own engine with its own metrics,
and therefore its own instance of this dashboard.

## The KV cache is the scarce resource

Every token in every in-flight request holds a **key/value entry** in a fixed
pool — the **KV cache**. Its size in tokens is the budget (`max_total_num_tokens`,
here `400,491`). The pool is always partitioned three ways:

```
   ┌──────────────────────────────────────────────┐
   │                 KV pool (total)              │
   │  ┌───────────────┐  ┌─────────────────────┐  │
   │  │   active      │  │  radix-cache        │  │
   │  │ (in a pass)   │  │  (evictable / cached)│  │
   │  └───────────────┘  └─────────────────────┘  │
   │                  free                          │
   └──────────────────────────────────────────────┘
```

- **active** (`kv_used_tokens`) — tokens of requests currently in a pass.
- **evictable / cached** (`kv_evictable_tokens`) — the **radix cache**: recently
  used prefixes (e.g. a shared system prompt) kept around so the next request
  that shares the prefix doesn't re-prefill it. It can be thrown away if needed.
- **free** (`kv_available_tokens`) — tokens with nothing in them.

`active + evictable + free == total`, always. The scheduler admits *new* prefill
chunks only when there's room — roughly, when `free ≥ one chunk`. When free
tokens drop below a chunk, prefill is blocked even though requests are still
running. (That's bubble ②.)

> **A subtlety that bit us** (and shaped the UI): the engine's `token_usage`
> gauge is `active / total` — it *excludes* the radix cache. So a system can
> read "40% used" while the pool is actually 97% occupied, because 57% is cached.
> The dashboard therefore shows true *pool occupancy* (active + evictable), not
> the raw `token_usage`. See Chapters 8 and 10.

## Bubbles: where work waits

A "bubble" is a moment the GPU (or a request) is **not doing useful work** — it's
waiting on something. We track six, numbered ①–⑥:

| # | name | what's waiting | engine signal |
|---|------|----------------|---------------|
| ① | queue / slots | a request waits for a free running slot | `num_queue_reqs > 0` |
| ② | KV gate | a prefill chunk waits for free KV tokens | `kv_available_tokens < chunk` |
| ③ | prefill starved | prefill gets no pass time; decode dominates | *(inferred)* |
| ④ | big prefill | one long prompt hogs a pass (by design) | large prompt-token delta |
| ⑤ | idle | nothing running, nothing queued | `running == 0 and queue == 0` |
| ⑥ | light decode | a small decode batch under-fills the GPU | low per-token decode rate |

Two of these are *harmful* bubbles (①, ②, ③, ⑥ — wasted capacity or latency),
one is *harmless but visible* (④ — a big prefill is doing real work), and one is
*neutral* (⑤ — the engine is simply idle). The monitor's job is to surface all
six, label which are real, and show *why* each is on.

> **③ is special.** The engine does not expose a per-pass token budget, so we
> can't directly observe "this pass had no prefill." We *infer* ③: if decode has
> been dominant for ~10 s with zero prompt tokens, prefill is being starved.
> Chapter 6 shows the rule; Chapter 3 explains why we keep it labeled "inferred"
> rather than passing it off as measured.

## What the engine can't see: gaps between requests

The six bubbles all concern time *inside* a pass, or the admission of the next
one. There is a whole class of waiting the engine cannot see at all, and it
matters if you serve an **agent** (as this engine serves the agent writing this
book): the gap *between* requests.

**How an agent loop works against an engine.** Each model turn is its own
request:

```
turn k:    [request k]   prefill + decode → response ends with a tool call
           ─────────────── engine is DONE with request k; its metrics are closed
           (the harness runs the tool: 0.2 s … 60 s)     ← the engine sees: nothing
turn k+1:  [request k+1] prefill (conversation + tool result) + decode
```

While the tool runs, **no request is in flight for this conversation**: the
running slot is released at stream end, and the scheduler has no object to
label "waiting for a tool call". If nothing else is running, the engine is
simply idle — `running = 0`, `queue = 0`, bubble ⑤, and
`scheduler_idle_seconds_total` ticks. On a single-client agentic workload,
essentially *all* inter-request time — tool execution, user thinking, anything
client-side — lands in ⑤, unattributed. That is not a defect of the monitor;
it is structural. A server cannot observe what the client does between
requests.

**What that means for the numbers you're reading:**

- **E2E / TTFT / ITL cover request-internal time only** — prefill + decode of
  one turn. They deliberately exclude "model finished, waiting for the tool
  result". Agentic round-trip time is a client-side quantity; a dashboard that
  shows it is measuring the *harness*, not the engine.
- **⑤ on a single-client agent engine is mostly tool wait.** When this
  conversation is the engine's *only* load, the ⑤ dips during an agent session
  are, second for second, the tool calls between turns: stream ends,
  `running` drops to 0, ⑤ lights while the tool runs, stream restarts. On a
  *shared* engine the picture is different: other traffic keeps
  `running > 0` through your gaps, the idle counter does not advance, and ⑤
  stays off — your tool waits are then invisible, and the only trace is the
  idle counter's *silence* during a known client gap (a 7-second tool call
  with Δ idle-seconds ≈ 0 is proof the engine was busy with someone else's
  requests). Both regimes are worth knowing; the monitor tells you which one
  you're in, it cannot label the gap itself.
- **The radix cache is what makes the loop affordable.** Request k+1's prompt
  is request k's conversation plus the tool output — a long shared prefix. The
  cache (the "evictable" region of the KV panel) keeps it warm, so turn k+1's
  prefill is mostly a hit (`cached_tokens_total`, `cache_hit_rate`) and only
  the new tool output is computed fresh. In an agent loop, the cached region is
  not an afterthought; it is the whole reason consecutive turns stay cheap —
  which is also why the monitor tracks it as first-class data rather than
  folding it into "usage".

**If you want the gap measured**, measure it where it happens: a client-side
wrapper that stamps *stream ended* and *next request submitted* yields an
inter-request-gap series — the only honest source of "time waiting on tool k".
An engine-side monitor could *display* such gaps if the client sent them (an
annotation endpoint), but it cannot produce them. This is why the monitor draws
its boundary exactly at the request, and why the probe layer (Chapter 7) is the
per-request view it *can* defend.

## Why "pipeline" bubbles, not just "utilization"

You could report one number — GPU utilization — and stop. But utilization hides
the *shape* of the problem. A 90% utilization can be "great throughput" or
"everything is stuck behind a KV gate." The whole point of this monitor is to
show the **structure**: how many requests, how they chunk, how prefill and decode
interleave, and exactly where (①–⑥) the waits are. That's the difference between
"the GPU is busy" and "here is *why* it's busy, and here is what's waiting."

That structure is what the rest of the book builds, metric by metric.
