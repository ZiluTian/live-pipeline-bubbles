# 04 · Chunked prefill & retraction

Chapters 2 and 3 gave us the pass and the pool. This chapter is where they
collide: the two failure modes of a busy scheduler — **new prefill that
can't be admitted**, and **running decode that can't fit its next step**. The
monitor's bubbles ② and ④ and the retraction tick are direct observations of
this machinery, so this is the chapter to read if you read only one.

## Why the prefill is chopped

One 50,000-token prompt prefilled whole would be one pass that lasts long
enough to stall every running decoder for the entire prefill. Chunked
prefill caps the prefill half of a pass at `chunked_prefill_size` tokens —
**4,096** on the reference engine — and the chunk *is* the prefill budget of
a pass: a hard token budget, like the slot cap is a request budget.

In the shape language of Chapter 1, a chunk is a `[1, C, h]` pass — the
same forward a decode step uses, with the sequence dimension set to 4,096
instead of 1.

It is a pure ITL/throughput knob. Smaller chunk → smoother decode (shorter
prefill passes) at the cost of more pass overhead per prompt; larger chunk →
less overhead, longer decode stalls. A configuration value, not a constant
of physics — which is why the monitor reads it from
`/get_server_info` (and why ②'s gate, `free < chunk`, uses the *engine's*
number, not a hardcoded one).

Note what chunking does *not* change: the total prefill work. A 9,000-token
prompt is still 9,000 tokens of compute — it just arrives as 4,096 + 4,096
+ 808, three passes instead of one.

## The lifecycle of a chunked request

SGLang keeps at most one in-flight chunked request at a time
(`self.chunked_req` in `scheduler.py`). Its life, pass by pass:

1. **Admission.** `PrefillAdder.add_one_req()` (the next section)
   charges the first chunk against the budgets; the request is pulled out of
   `waiting_queue` and parked as `chunked_req`. It is *not* in
   `running_batch` yet — remember, "running" means "decoding right now."
2. **Each pass, the chunk re-enters first.** In
   `_get_new_batch_prefill_raw()`, an in-flight chunk is added
   (`adder.add_chunked_req()`) *before* the waiting queue is even
   considered — the comment in the source: an in-flight prefill "must
   proceed regardless." The previous chunk's KV is stashed into the radix
   tree (`stash_chunked_request` → `cache_unfinished_req`) so that, if this
   request is ever retracted, the already-computed prefix is still
   re-matchable.
3. **Completion.** When the last chunk lands, the request's prompt is fully
   cached. On the next iteration, `get_next_batch_to_run()` filters the
   prefill batch and merges the survivor into `running_batch`
   (`merge_batch()`) — from that pass on it is a decoder (Chapter 2).

The "proceed regardless" rule is the one that separates the two KV
failure modes: **an in-flight prefill is never blocked by the ② gate.** ②
blocks *new* admissions — "can the next chunk fit?" — while an admitted
chunk's continuation keeps running even if the free band drops below a chunk
behind it.

## The three admission gates

When there is no in-flight chunk, `_get_new_batch_prefill_raw()` builds a
`PrefillAdder` (`schedule_policy.py`) and walks the `waiting_queue` in policy
order (fcfs on the reference engine), calling `add_one_req()` on each. Three
gates decide for each candidate:

1. **The slot cap.** `get_num_allocatable_reqs()` — the running batch can
   grow only while the request pool (and `max_running_requests`) allows. At
   the cap, `batch_is_full` is set and the walk stops; the rest of the queue
   waits. (This is ①, on the machinery side.)
2. **The memory budget.** The pool must hold the candidate's *new* tokens —
   the uncached suffix of its prompt, page-aligned — **plus a reservation
   for its future decode**: `min(remaining max_new_tokens, clip) ×
   new_token_ratio` per request, and the same reservation for every request
   already running (`_get_running_request_total_token_offset`).
   `new_token_ratio` is the scheduler's estimate of how much growth to
   expect; it starts at a configured default, is pushed up after a
   retraction (pessimism: the pool just proved it was oversold), and decays
   back on every step (`NewTokenRatioTracker`). The budget also allows the
   allocator to evict cached tokens to make room — the soft band of
   Chapter 3 is part of the budget, not a separate savings account.
3. **The chunk budget.** `rem_chunk_tokens` — the prefill half of this pass
   is capped at one chunk (4,096 tokens); several short prompts can be packed
   up to the budget, but a long prompt takes only what fits and becomes the
   next pass's `chunked_req`.

The memory gate is the ② gate: when `add_one_req` comes back `NO_TOKEN` —
free (plus evictable) tokens can't cover even the head candidate's chunk —
the walk stops, nothing is admitted, and the queue waits. The monitor's ②
rule, `kvAvail < chunk`, is the observable shadow of this test.

```
admit(request) =
    running_batch has a free slot          (gate 1)
  AND free KV + evictable KV covers
        chunk(prompt) + new_token_ratio × future decode
      (for it, and for every running request)  (gate 2)
  AND the pass's prefill budget still fits it  (gate 3)
```

## What happens when decode runs out of KV

Admission failures are gentle (the queue waits). The other failure mode is not
gentle: a running decode batch that **cannot afford its own next tokens**.
Every iteration, before the decode pass runs, `update_running_batch()` asks
`check_decode_mem()` (`schedule_batch.py`): can the allocator cover
`new_tokens_required_next_decode()` — one token per running request,
page-aligned? If not, `retract_decode()` runs:

1. **Order the victims.** `retraction_policy = "length"` on the reference
   engine: requests are sorted by `(len(output_ids), -len(origin_input_ids))`
   — **longest output first** — because retracted requests must re-prefill,
   and the one with the most *generated* KV loses the most by re-entering
   the queue. (A priority policy exists; length is the default.)
2. **Release without caching.** Each victim's KV is freed
   (`release_req(..., is_insert=False)`) — deliberately *not* inserted into
   the radix tree. The comment in the source says why: *"we need the space
   instantly."* Stashing it would keep it locked (or evictable-but-present)
   while the pool needs exactly those rows now; `evict_from_tree_cache()`
   pre-evicts LRU cached entries to guarantee the space.
3. **Re-queue.** The victims go back to `waiting_queue`
   (`_add_request_to_queue(req, is_retracted=True)`) — they will re-prefill
   their uncached prefix on a later pass, now competing in the queue like
   anyone else. `retracted_stain` marks them: their `cached_tokens`
   accounting stops, so cache-hit statistics stay honest about what was
   actually reused.
4. **Pay the price in pessimism.** `new_token_ratio` jumps up
   (`estimate_new_token_ratio_after_retract`), which makes *every* future
   admission more conservative until the tracker decays it back. The pool
   just proved it was oversold; the scheduler raises the reserve.

The loop re-checks `check_decode_mem()` after each victim, and keeps at least
one request alive no matter what. If even the last remaining request can't
fit, it is *aborted* with a 500 ("Out of memory even after retracting all
other requests") rather than crashing the scheduler.

The dashboard sees retraction as: `num_running_reqs` drops while
`num_retracted_reqs` ticks up (the walk-through's detector uses exactly that
gauge to tell "a request left because it finished" from "a request was
pushed out"), then ① ticks as the victim re-queues, and a moment later a ④
prompt-token jump as it re-prefills. One retraction, three bubbles, in
sequence.

## Why retracted KV isn't stashed in the tree

It is the most counterintuitive line in the mechanism, so it gets its own
paragraph. The radix tree exists to make *recomputed* work cheap — its whole
value is that entries can be evicted and re-prefilled later. But a retracted
request's KV is not "old prefix worth keeping": it is *the pool's free space
right now*. Keeping it (even as evictable) would hold the very rows the
allocator is failing to find. So it is discarded, and the request re-prefills
on re-admission — hitting only what *other* requests happen to have cached.
The trade is deliberate: correctness of the pool beats the retracted
request's re-entry cost. (In decode-disaggregated deployments the retracted
KV is instead offloaded to host memory so the request can resume without
recompute — a different mode, not the one this book's engine runs.)

## What each of the two failure modes costs, observed

| | admission blocked (②) | decode OOM (retraction) |
|---|---|---|
| trigger | `free < chunk` for the head candidate | next decode step doesn't fit |
| who pays | the *waiting* queue (① grows) | *running* requests (pushed back) |
| data lost | nothing (they haven't started) | the victim's generated KV (re-prefill) |
| visible as | ② + ①, queue time climbs | retraction tick → ① → ④ re-prefill spike |
| scheduler's posture | wait (the budget may free up) | act now (free space, raise the reserve) |

Both are admissions control at different altitudes: ② asks "should a new
request start?" and retraction asks "should a running request stop,
temporarily?" The monitor labels the second one visibly, because a request
that *disappears from the running batch without finishing* is otherwise
indistinguishable from a completion — and it isn't one.
