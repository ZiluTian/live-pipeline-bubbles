# 03 · The KV cache

Chapter 2 gave us the pass — the unit of time. This chapter is the unit of
space: the **KV cache**, the engine's fixed, finite working set. Every pass
draws on it, both phases consume it, and every admission decision in
Chapter 4 is ultimately a question about how much of it is free.

## What a KV entry is

Attention needs, for every token, the keys and values of every *prior* token
— per layer. A running request's entire conversation therefore lives in the
pool: the prompt's KV (written by prefill) plus one new KV per generated
token, appended by every decode step.

The pool is sized at startup and never grows: `max_total_num_tokens` =
**400,491 tokens** on the reference engine, carved out of HBM after the model
weights (`mem_fraction_static = 0.82`). The reference engine stores KV in
**FP8** (`kv_cache_dtype = fp8_e4m3`) — half the bytes of BF16 KV, which is
why the pool holds that many tokens. It is a configuration detail worth
knowing: the *token* count is what the scheduler counts; the bytes are the
price.

A request's share of the pool is born with it and grows with it: prefill
reserves the prompt's KV (chunk by chunk, Chapter 4), and decode appends one
token per pass. There is no "release it temporarily" — the KV is the
request's memory, until the request ends.

## The three-way partition

At any instant the pool is partitioned exactly three ways:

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
- **evictable / cached** (`kv_evictable_tokens`) — the **radix cache**:
  recently used prefixes (a shared system prompt, a finished conversation)
  kept around so the next request that shares the prefix doesn't re-prefill
  it. It can be thrown away if needed.
- **free** (`kv_available_tokens`) — tokens with nothing in them.

`active + evictable + free == total`, at every instant. The monitor checks
this identity on every poll (Chapter 9, invariant 1) — it has caught every
aggregation bug this project has had.

> **A subtlety that shaped the UI.** The engine's `token_usage` gauge is
> `active / total` — it *excludes* the radix cache. So a system can read
> "40% used" while the pool is actually 97% occupied, because 57% is cached.
> The dashboard therefore shows true *pool occupancy* (active + evictable),
> not the raw `token_usage` — and the ② gate keys on *free* tokens, which is
> the only term the scheduler's admission actually tests.

## Where the pressure comes from

Two consumers, in two different shapes:

- **Prefill reserves up front.** A 4,096-token chunk must have its KV
  allocated *before* the pass runs — the pass can't compute attention into
  unallocated rows. So a big prefill eats free tokens in one jump (the
  ~4,096 dip you see in the KV panel as a chunk lands).
- **Decode grows forever.** Every running request appends one KV token per
  decode pass. Four long conversations is a slow drip, but at a 10,000-token
  context each, the four of them hold ~40,000 *active* tokens — and the drip
  never stops while they run.

Two ways to run out, both in Chapter 4: **admission** (there isn't room for
the next prefill chunk — the ② gate) and **mid-decode** (the next decode
step itself doesn't fit — retraction).

## Prefix sharing: why the cache exists

Two requests with the same prompt prefix have the *same* KV rows for that
prefix — the math doesn't care whose request it is. The engine keeps
recently used prefixes in a **radix tree** (`tree_cache`; `radix_cache.py` in
SGLang), keyed by token sequence: a path from the root is a prefix, and a
shared system prompt is a shared trunk that every request over it walks
through.

The tree does two jobs, at two moments:

- **At admission — `match_prefix()`.** A new request's prompt is matched
  against the tree; the longest cached prefix is *reused*, not recomputed.
  Only the uncached suffix is prefilled. (`RadixCache.match_prefix` walks
  from the root; if a match ends inside a stored segment the node is split,
  so the boundary is exact and the tree stays dense.) This is "prefix
  caching," and `cached_tokens_total` / `cache_hit_rate` measure how much
  prefill work it saves.
- **At release — `insert` / `evict`.** When a request finishes,
  `release_kv_cache()` hands its KV to the tree (`insert_req` — with the
  prompt split off as its own node so the *prompt* trunk survives even if
  the output tail is evicted first). When free space runs short, `evict()`
  removes leaves by priority — LRU on this engine
  (`radix_eviction_policy = "lru"`) — freeing their rows back to *free*.
  Evicted KV is simply gone: it can be recomputed later, which is the price
  the cache pays for being soft.

One mechanism keeps in-flight requests safe: **lock references**. When a
request matches a prefix, the nodes along its path are locked
(`inc_lock_ref`), moving their tokens from *evictable* to *protected* — the
tree can evict around them but never through them. Locked rows are what makes
the partition honest: the "evictable" band is, by definition, reclaimable.

## The cached region is soft memory

The consequences of "soft":

- **A 97%-occupied pool can still admit new work** — the allocator can
  reclaim the evictable band. That is why ② tests *free* tokens, and why
  `token_usage` (active only) is the wrong number to watch (above).
- **The cache outlives requests.** When the last request ends, the pool
  doesn't empty — it flips from *active* to *cached*, and sits there, fully
  occupied, doing nothing, until either a new request re-matches it or the
  LRU order erodes it under pressure. Idle with a full pool is a normal,
  *desirable* state: the next request's prefill will be mostly a hit.

## The agent loop, made affordable

The engine in this book serves an agent (among other things: this very
conversation). An agent loop against an engine looks like:

```
turn k:    [request k]   prefill + decode → response ends with a tool call
           (harness runs the tool: 0.2 s … 60 s)
turn k+1:  [request k+1] prompt = conversation so far + tool result
```

Request k+1's prompt is request k's conversation plus the tool output — a
long **shared prefix**. If the tree still holds it (it usually does: the gap
is short and the prefix is hot), turn k+1's prefill is mostly a cache hit and
only the tool output is computed fresh. `cache_hit_rate` on an agentic
workload is the number that tells you the loop is cheap.

If the gap is long enough that LRU erosion ate the conversation, the next
turn re-prefills from scratch — and you can *see* it on the dashboard: the
hit-rate chip drops, and the next turn arrives as a ④ spike (Chapter 10's
thresholds) for a prompt that was "mostly old."

And while the tool runs, the engine's own state is unmistakable: `running =
0`, `queue = 0` — bubble ⑤ — while the pool sits 96% full of evictable
prefixes nobody is using. "Idle" on a single-client agentic engine is
exactly that picture: an empty scheduler over a full cache. What that idle
*means* (whose time is it?) is the next chapter.

## Where this leaves us

The pool is fixed, the partition is exact, and the cache is soft. The
remaining question is the practical one: how does the scheduler decide what
fits — and what happens, in each of the two ways, when it doesn't?
