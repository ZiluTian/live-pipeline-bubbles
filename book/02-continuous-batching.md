# 02 · Continuous batching & the pass

Chapter 1 established the tension: bursts of compute-bound prefill, a drip of
bandwidth-bound decode, one GPU. This chapter is how the engine resolves it —
and it resolves it at a granularity that surprises first-time readers: the
**forward pass** (one iteration of the model), not the request.

## Static batching, and why it died

The naive design: collect a group of requests, run them all the way to
completion, then start the next group. Two problems:

- **Straggler waste.** A group's runtime is set by its longest request; the
  others finished long ago, but their slots sat empty until the group ended.
- **Latecomer wait.** A request arriving mid-group waits for the *entire*
  group to finish, even when slots look free.

**Continuous batching** (a.k.a. in-flight batching) fixes both by scheduling
at the iteration level: every pass, the scheduler assembles a fresh batch out
of whichever requests need work. A request that finishes frees its slot in
that pass; a new request can join in the *next* pass. No pass is reserved for
one request, and no request waits for a group. Every modern engine — SGLang,
vLLM and the rest — works this way.

## The scheduler's loop

The entire policy lives in one loop, `Scheduler.event_loop_normal`
(`scheduler.py` in SGLang v0.5.21):

```python
while True:
    self.ingest_requests()              # 1. new work arrives (tokenized)
    plan = self.get_next_batch_to_run(  # 2. decide what THIS pass runs
        running_batch=self.running_batch,
        last_batch=self.last_batch)
    batch = plan.batch_to_run
    if batch:
        result = self.run_batch(batch)  # 3. one forward pass on the GPU
        self.process_batch_result(batch, result)
    else:
        self.on_idle()                  # 4. nothing to run: bubble ⑤
    self.last_batch = batch
```

Two things to notice. First, the loop never stops — idle means *the loop ran
and found nothing*, which is why ⑤ is a state the dashboard can read rather
than a process that has died. Second, step 2 is the entire scheduler:
*which requests, in what composition, run this pass?*

## The one rule to memorize: prefill first

`get_next_batch_to_run()` is long, but its decision reduces to one rule —
and it answers the question Chapter 1 left open, because a pass carries
*one kind of work, not both*:

> **If there is prefill work, the prefill runs. Otherwise the decode batch
> runs.**

Concretely (v0.5.21, reference engine):

- a prefill batch exists when a **chunked request** is in flight (its next
  chunk must proceed regardless of anything else) or when the scheduler can
  admit new requests from the waiting queue (Chapter 4 walks the admission);
- if so, the prefill batch is the pass — the comment in the source is the
  whole policy: `# Run prefill first if possible`;
- only when there is *no* prefill does the loop run the decode batch —
  `update_running_batch()`, which also performs the KV safety check that can
  trigger retraction (Chapter 4).

So on this engine, **a pass is either a prefill pass or a decode pass — not
both.** The running decoders produce no tokens during a prefill pass; their
inter-token latency for that step is the full prefill pass's wall time plus
whatever follows. (SGLang *can* mix the two in a single pass —
[the "Mixed passes" section](#mixed-passes-one-list-both-jobs) below is what
that buys, and what it doesn't.)

This is why a big prefill "freezes" a stream's ITL without freezing the
engine: during a 9,000-token prefill (three 4,096-chunk passes plus a tail),
the other decoders get *no tokens at all* for those passes, then resume. The
latency panel's ITL spike and the throughput panel's decode-rate dip are the
same event seen from two sides.

When a prefill batch finishes, its surviving requests join the decode world:
on the next iteration `get_next_batch_to_run` filters the last batch and
merges it into the running batch (`last_batch.filter_batch()` +
`running_batch.merge_batch()`). From that pass on, the request is a decoder —
one token per pass, forever until it finishes.

## Mixed passes: one list, both jobs

"Prefill first, one kind of work per pass" is a *configuration*, not
physics. SGLang ships a second way to run the same work — the
`enable_mixed_chunk` flag, which merges the prefill batch with the running
decoders via `mix_with_running()` (`schedule_batch.py`, v0.5.21) — and the
reference engine keeps it **off**. The mechanism is almost mechanical, once
you notice one fact: **a decode step is just a 1-token prefill.**

The model never receives "prefill" and "decode" inputs. It receives one flat
list of tokens, each carrying "how much context may I attend to"
(`seq_lens`, Chapter 1). SGLang's unifying abstraction is the **extend** — a
pass that appends *new* tokens to requests whose prefix is already in the KV
cache. A prefill chunk is an extend of 4,096 tokens; a decode step is an
extend of **one** token. So `mix_with_running()` is nearly a no-op:

- re-express every running stream as a 1-token extend —
  `set_extend_range(seqlen - 1, seqlen)` for each;
- concatenate the chunk's tokens onto the decode tails — `input_ids` becomes
  one flat list, `extend_lens` gains a `[1] * B` tail, and `out_cache_loc`
  gets one KV row per token;
- flip the mode to `ForwardMode.MIXED`. The per-request `seq_lens` already
  keep stream A's tokens from attending stream B's — the same boundary
  bookkeeping a multi-request prefill batch carries.

| | separate passes (reference engine) | mixed pass (`enable_mixed_chunk`) |
|---|---|---|
| while a chunk is in flight | `[1, 4,096, h]`, then `[B, 1, h]` — **two passes** | `[1, 4,096+B, h]` — chunk tokens and B decode tails in **one** flat list |
| decode tokens | land on the *next* pass, after each prefill pass | land *inside* the prefill pass, at its end |
| passes per chunk | two | one |
| KV checkpoints | chunk rows and tail rows allocated separately | one allocation covers both |

What mixing *doesn't* buy is the tempting headline: it does **not** hide the
prefill's compute from the decoders. A decoder's token is produced at the
*end* of whichever pass carries it. Separate mode: a 30 ms chunk pass, then
a 16 ms decode pass — the token lands at 46 ms. Mixed mode: one 46 ms pass —
the token lands at 46 ms. Same wall-clock, same ITL blip; mixing moves the
decode token *into* the prefill pass, it doesn't remove the prefill. What it
*does* buy is pass overhead, not pass physics: one kernel launch, one
TP-sync, one scheduling decision per cycle instead of two, and decode
progress is guaranteed inside the prefill cycle (nothing can be scheduled
between the two halves).

Separate passes buy their own set of things — which is why the reference
engine keeps the flag off:

- **TTFT priority.** A chunk runs alone, so it *finishes* as fast as
  possible. In mixed mode the chunk's completion slips by roughly one decode
  pass (the tails are computed alongside it, in the same pass) — and that
  slip is exactly the new request's first-token delay. For traffic where
  TTFT dominates, separate passes are the better deal;
- **decode-only passes at full speed.** When no prefill is due, the decoders
  run pure `[B, 1, h]` passes with no prefill residue in the batch;
- **one kind of work per pass.** The dashboard, this book, and the
  [simulator](../sim.html) all model "a pass is either a prefill pass or a
  decode pass." With the flag on, that model needs a third category.

Both regimes are the *same event loop* — `get_next_batch_to_run` simply
returns a differently-shaped batch. If you want to see the two on the same
workload, open the [simulator](../sim.html) and toggle **Separate / Mixed**
mid-run: in separate mode the decoder cards go ⏸ through each prefill pass,
in mixed mode every pass is one blue-violet `[1, C+B, h]` list — and the
token cadence barely changes, which is the whole point.

That simulator models one engine on one device. The site's
[device-pool simulator](../pool.html) zooms out one level — a stripped-down
model after LLMServingSim 2.0 (ISPASS 2026) — where two heterogeneous
accelerators share one runtime loop and the questions become *which* device
runs *which* phase, how the KV cache moves between them, and what the whole
server draws in watts.

## The slot cap

`max_running_requests` = 4 on the reference engine: the hard cap on requests
in the running batch. The cap is not a hardware limit — it is a
**latency/throughput trade the operator chose**:

- every decode pass carries one token per running request; more requests →
  more tokens per pass, but each pass gets longer, and *every* stream's ITL
  in that pass stretches with it;
- each request also permanently occupies KV for its whole life (Chapter 3):
  more running requests → more active KV → the admission gate (②) closes
  sooner.

The check is `get_num_allocatable_reqs()`: the running batch may grow only
while the request pool and the other budgets allow it, bounded by
`max_running_requests`. A fifth request doesn't slow the GPU down; it sits in
`waiting_queue`, and `num_queue_reqs > 0` is **bubble ①**. ① is a *slot*
story, not a GPU story: the machine can be fully busy while ① is lit.

One subtlety that pays off when reading the gauges: an in-flight *chunked*
request is not yet in the running batch — it only joins at prefill
completion (the merge above). So `num_running_reqs` counts *decoding*
requests; a long prefill can be in progress while the running count stays at
the old number. "Running" on this dashboard means "decoding right now."

## Order: who gets in first

The `waiting_queue` is re-ordered every pass by the schedule policy
(`SchedulePolicy.calc_priority`, `schedule_policy.py`). The reference engine
runs **`fcfs`** — arrival order, no reordering (an explicit priority can
override it when priority scheduling is enabled). SGLang also ships
cache-aware policies — `lpm` (longest-prefix-match first), `dfs-weight`,
`hrrn`, `shortest-prefill-first` — which reorder the queue so that requests
whose prompts are already in the radix cache get admitted first, skipping
prefill work (Chapter 3). The policy is part of what ① measures: *who waits,
and for how long, is a policy choice.* The dashboard's config line shows
which one you're watching.

## A pass-by-pass trace on the reference engine

Setup: 4 slots, 4,096 chunk, 400,491-token KV pool, fcfs, separate
prefill/decode passes. Steady state: four decode requests running —
including, if you're reading this on the machine next to it, *this
conversation*.

The *shape* column is what the model actually receives each pass (Chapter
1, "The pass, as shapes"): one token per stream for a decode pass, a flat
list of prompt tokens for a prefill pass.

| step | pass contents | shape (what the GPU sees) | what the dashboard shows |
|------|---------------|---------------------------|--------------------------|
| P0 | 4 decode tokens (one per stream) | `[4, 1, h]` | steady decode rate (~300–600 tok/s); flat ITL |
| one request finishes | — | — | running 4→3; the prompt counter jumps by its prompt size → **④ spike** in the throughput panel |
| a 9,000-token request arrives | — | — | the freed slot admits it: `queue` stays 0 while it prefills; free KV drops ~4,096 for chunk 1 |
| P1 | prefill chunk 1 (4,096) — decoders wait | `[1, 4,096, h]` | the pass stretches; the 3 decoders get no token this pass → **ITL blip** in the latency panel |
| P2 | prefill chunk 2 (4,096) | `[1, 4,096, h]` | same shape; KV pressure grows |
| P3 | prefill chunk 3 (808) | `[1, 808, h]` | prefill done; next iteration merges the request into the running batch |
| P4… | 4 decode tokens | `[4, 1, h]` | full batch again; ITL recovers |
| the 9k request finishes | — | — | running 4→3; prompt counter jumps ~9,000 in one window → **④ spike** |

Three things in that trace are worth staring at:

- **④ fires at completion, not during prefill.** `prompt_tokens_total` is
  batched at request completion (Chapter 6), so the big-prefill spike appears
  when the request *finishes*. The prefill passes themselves leave a
  different trace: an ITL blip and a brief dip in decode rate (longer passes
  ⇒ fewer passes per second ⇒ fewer decode tokens per second).
- **② can close mid-trace.** If free tokens drop below 4,096 between P1 and
  P2, *new* prefill is blocked — but the in-flight chunk keeps going
  (Chapter 4). The KV panel shows this as the free region getting squeezed
  against the gate line; the chip and the gate read the same number on
  purpose.
- **① is a slot story, not a GPU story.** If a *fifth* request arrived
  during P1–P3, it would queue the whole time: `queue = 1` keeps ① lit while
  the GPU is fully committed to prefill. A request waiting for a slot is
  waiting even while the machine is busy.

## The six bubbles as statements about pass composition

With the pass as the unit, the monitor's six "bubbles" become clean claims
about what passes contain. (Their exact detection rules are Chapter 10; this
is the vocabulary.)

- **① queue / slots** — passes are running and the queue is non-empty: work
  exists that has no slot.
- **② KV gate** — the next pass cannot take *new* prefill: the KV admission
  gate is closed.
- **③ prefill starved** — for ~10 s, passes contained *only* decode: the
  prefill half of the workload is empty. This is an inference, and it has a
  deliberate ambiguity: "no prompt tokens" is true both when prefill is
  *starved* (blocked by ②, or out-scheduled) and when there is simply
  *nothing to prefill* (queue empty). ① and ② are what disambiguate — which
  is why ③ is labeled "(inferred)" and never presented alone.
- **④ big prefill** — a big prefill just *completed*: the batched-counter
  spike is the afterimage of the heavy prefill passes a few seconds earlier.
- **⑤ idle** — no passes at all: the scheduler's idle counter is running.
- **⑥ light decode** — passes are running but the decode half is thin
  (1–2 requests): short passes, under-filled GPU, low total decode rate.

| # | name | what's waiting | engine signal |
|---|------|----------------|---------------|
| ① | queue / slots | a request waits for a free running slot | `num_queue_reqs > 0` |
| ② | KV gate | a prefill chunk waits for free KV tokens | `kv_available_tokens < chunk` |
| ③ | prefill starved | prefill gets no pass time; decode dominates | *(inferred — Chapter 10)* |
| ④ | big prefill | one long prompt hogs passes (by design) | large prompt-token delta |
| ⑤ | idle | nothing running, nothing queued | `running == 0 and queue == 0` |
| ⑥ | light decode | a small decode batch under-fills the GPU | low per-token decode rate |

Two of these are *harmful* bubbles (①②③⑥ — wasted capacity or latency), one
is *harmless but visible* (④ — a big prefill is doing real work), and one is
*neutral* (⑤ — the engine is simply idle). The monitor's job is to surface
all six, label which are real, and show *why* each is on.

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
batching above:

- **The weights are paid for once and shared by every in-flight request.**
  The ~27B model at 4-bit (order of magnitude: a little over 15 GB in total,
  split across the two GPUs) sits in HBM whether 1 or 4 requests are running.
  Adding a request adds *no* weights.
- **Each request adds only its KV cache** — one entry per token of its
  conversation (hundreds of KB per token, order of magnitude), growing by one
  entry per generated token. So concurrency is bought with KV-pool space, not
  GPU count: with a 400,491-token pool, four long-context agent conversations
  use a fraction of it, and the rest is left for the radix cache.
- **Pass latency also caps it.** Every decode pass carries up to 4 decode
  tokens (one per running request); the pass's duration is the decode ITL for
  *every* request in that pass. Bigger running batch → more total
  tokens/second, but longer passes and higher per-stream latency.
  `max_running_requests = 4` is the balance the operator chose between those
  two; it is a configuration value, not physics — push it up and the KV
  budget (②) or the ITL budget complains first.

So the full chain is: 2 GPUs → one model instance (TP=2) → one shared weight
set + one 400,491-token KV pool → room and acceptable pass latency for ~4
long-context conversations → the slot cap set to 4.

The dashboard can check this arithmetic live: with 3 requests running, the
decode rate reads ~480 tok/s — ≈ 160 tok/s *per stream* — which is exactly
why ⑥ (light decode) fires as the running count shrinks: total decode rate
is streams × per-stream speed, and the panel shows the product.

**If you want more concurrency, add replicas, not tensor.** The scaling knob
for request *count* is **data parallelism**: N model replicas, each with its
own GPU group and its own KV pool, fronted by a router. TP scales "how big a
model / how much KV per request"; DP scales "how many requests at once". On
this stack, DP looks like a second SGLang instance (possibly on another
node) — and each replica would appear as its own engine with its own
metrics, and therefore its own instance of this dashboard.

## Where this leaves us

The pass is the unit of time; the KV pool is the unit of space. Chapter 3 is
the pool — the fixed budget every pass draws on, and the radix tree that
makes it stretch. Chapter 4 is what happens when it runs out.
