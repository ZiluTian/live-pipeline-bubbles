# 06 · Reading the scheduler

Part I told you what the scheduler does: passes, pools, queues, gates,
retractions. This chapter is the window: the engine's own telemetry, and what
each signal actually says. Almost every bug in this project traced back to a
wrong assumption about what a metric *means* — so before any monitor is
designed, the engine gets interrogated.

Our reference engine is **SGLang** (the model being served was
`RadixArk/Qwen3.8-27B`, `TP=2`). The ideas transfer; the exact metric names are
SGLang's (Chapter 13 shows how to remap them).

## Prometheus text, three kinds of series

The engine serves a Prometheus `/metrics` endpoint. Prometheus has three series
kinds, and they behave completely differently:

| kind | behavior | how you read it |
|------|----------|-----------------|
| **gauge** | can go up *or* down; the value *is* the current state | read the latest value |
| **counter** | only ever increases (until a reset) | read the **delta** between samples |
| **histogram** | a `_count` (samples) + `_sum` (total) + `_bucket` (le edges) | `_count` delta = events; `_sum/_count` delta = average |

Getting this wrong is the #1 way to build a "live" dashboard that shows garbage:
plotting a counter as if it were a gauge gives you a ramp to infinity; reading a
gauge's delta gives you noise.

## SGLang's signals, grouped

**Gauges** (current state, read directly):

```
num_running_reqs        # requests in a pass            ->  "running"
num_queue_reqs          # requests waiting for a slot   ->  "queue"  (①)
num_retracted_reqs      # requests retracted (KV pressure)
kv_used_tokens          # ACTIVE kv tokens             ->  "kvUsed"
kv_available_tokens     # FREE kv tokens               ->  "kvAvail" (②)
kv_evictable_tokens     # radix-cache (evictable)      ->  "kvEvict"
max_total_num_tokens    # the pool size                ->  "kvTotal"
token_usage             # active/total  (NOT occupancy!)
cache_hit_rate          # radix-cache hit rate
gen_throughput          # engine's own decode tok/s estimate
decode_sum_seq_lens     # sum of context lengths in the decode batch
```

**Counters** (monotonic; we use deltas):

```
prompt_tokens_total      # prompt tokens processed   (batched at completion!)
generation_tokens_total  # output tokens generated   (batched at completion!)
cached_tokens_total      # tokens served from radix cache
evicted_tokens_total     # radix-cache tokens evicted
scheduler_idle_seconds_total  # seconds the scheduler sat idle (a counter of time)
```

**Histograms** (we use `_count` and `_sum`; `_bucket` for distributions):

```
e2e_request_latency_seconds   # full request latency
time_to_first_token_seconds   # TTFT
inter_token_latency_seconds   # ITL — one sample PER GENERATED TOKEN  (key!)
queue_time_seconds            # time spent queued
```

## From decision to gauge

The machinery of Chapters 2–5 leaves a precise map: every scheduling decision
has an observable, and each one is a different *kind* of series. This is the
contract the rest of the book implements:

| scheduling event (Part I) | what moves | how to read it |
|---|---|---|
| admission (a request joins the running batch) | `num_running_reqs` up, `num_queue_reqs` down | gauges, latest value |
| waiting (①) | `num_queue_reqs > 0` | gauge |
| KV gate (②) | `kv_available_tokens` vs the engine's chunk size | gauge vs config |
| retraction | `num_retracted_reqs` ticks | gauge tick (delta) |
| decode work in a pass | `inter_token_latency_seconds_count` | counter delta = decode tok/s |
| prefill work | `prompt_tokens_total` | counter, **batched at completion** (④) |
| cache reuse | `cached_tokens_total`, `cache_hit_rate` | counter delta / gauge |
| cache eviction | `evicted_tokens_total` | counter delta |
| idle (⑤) | `scheduler_idle_seconds_total` | counter of time |
| per-request latency | `time_to_first_token` / `inter_token_latency` / `e2e_request_latency` | histograms, Δsum/Δcount |

Notice the shape of the rows: the *states* of the scheduler (running, queued,
free, cached) are gauges you can read directly; the *events* (a prefill, a
completion, a retraction) only show up as **deltas of counters**, and some of
those counters tick on the engine's own accounting schedule — the
completion-batched prompt counter being the famous one (Trap 1 below). A
monitor that ignores that distinction is a dashboard that shows garbage.

## The traps we had to learn the hard way

### Trap 1: `inter_token_latency` is the heartbeat

`inter_token_latency_seconds_count` ticks **once per generated token**, across all
requests. So its per-second delta is, almost exactly, **total decode tokens/second**
— the real-time decode rate. That single metric is the backbone of the "Token
throughput" panel and of bubble ⑥.

By contrast, `generation_tokens_total` and `prompt_tokens_total` are **batched at
request completion** — they jump by the whole request's token count when a request
finishes, and are flat (delta 0) between completions. If you plot them as a
continuous rate you get a spiky mess that looks like a bug but isn't. The monitor
therefore shows prompt tokens as **labeled spikes** (big-prefill ④), not a line.

*(We verified all of this empirically with a small counter-timing probe — see
Chapter 14. Don't trust the metric name; time it.)*

### Trap 2: tensor-parallel ranks duplicate every series

With `TP=2`, the engine has two tensor-parallel ranks, and **each rank reports the
same logical value** on its own series, distinguished by labels like
`tp_rank="0"` / `tp_rank="1"`. Naively summing all series would double every
number. The fix: **collapse rank-duplicates by taking the max** per logical series
(the ranks agree, so max == either one). We strip the rank labels
(`tp_rank`, `pp_rank`, `moe_ep_rank`, `dp_rank`, `pid`) before grouping.

### Trap 3: some series are split by *other* labels and must be summed

Not all label-splitting is duplication. `inter_token_latency_seconds` (and the
other histograms) come in variants split by `is_streaming="true|false"` and
`endpoint`. Those are **different populations** and must be **summed**, not
maxed. Same for histogram `_bucket` edges: for a given `le`, sum the bucket
counts across the label split.

So the aggregation rule is label-aware, not one-size-fits-all:

```
strip rank labels  ->  if the series now has a canonical label group, SUM within it
rank-duplicate groups -> MAX (they're the same value)
```

Chapter 9 has the exact code.

### Trap 4: `le=` values are quoted, and `+Inf` is a string

Histogram bucket edges are emitted as `le="0.1"`, `le="1.0"`, `le="+Inf"` —
**quoted**. A naive `float(label_value)` fails on `"+Inf"` (and on the quotes).
We strip quotes and map `+Inf` → `float('inf')`. (This was a real crash; see
Chapter 14.)

### Trap 5: counters reset

When the engine restarts, every counter snaps back to 0. A delta then goes
*negative*. We treat a negative counter delta as "reset — no data this window"
and report `null` (the UI shows `—`) instead of a bogus negative rate.

### Trap 6: `token_usage` is not occupancy

Repeating Chapter 3 because it matters: `token_usage = active / total`, and it
**excludes** the radix cache. Pool *occupancy* is `(active + evictable) / total`.
We compute both, and the UI shows occupancy (the number that matches the ② gate).

## The per-request gap (why probes exist)

Here's the gap that defined a whole feature: **the engine exposes no per-request
state over HTTP.** We checked — `/get_load`, `/v1/get_load`, `/load` are all 404.
The metrics are engine-level aggregates. You cannot ask "what is request #42
doing right now, and when did it start?"

So to get a *named* request to follow (the per-request layer of the dashboard), we
**inject our own** small synthetic requests and time them ourselves (Chapter 11).
It's the only way to get per-request TTFT/ITL/E2E from this engine, and it's why
the probe table is labeled "synthetic requests sent by this server."

## Ground truth, in one table

| signal | kind | read as | pitfall if you get it wrong |
|--------|------|---------|------------------------------|
| running, queue | gauge | latest value | — |
| kv used/free/evict/total | gauge | latest value | `token_usage` ≠ occupancy |
| decode tok/s | counter (`itl _count`) | delta / dt | it's per-token; prompt counters are not |
| prompt/ gen tokens | counter | delta (spiky) | batched at completion, not continuous |
| TTFT / ITL / E2E avg | histogram | Δsum / Δcount | needs the matching `_count` |
| every series | — | collapse TP ranks (max) | else you double-count |
| label-split series | — | sum within group | else you drop populations |

That table is the contract. Everything after this chapter is machinery for
turning it into a picture, done correctly.
