# 01 · Prefill and decode

Before we can watch a scheduler, we have to know what it is scheduling. Every
request on a running LLM engine passes through two phases that are different
animals in every way that matters — what work they do, which resource limits
them, and how their cost grows. Everything else in this book (every pass,
queue, gate, and bubble in the later chapters) is a response to the tension
between these two phases.

## Anatomy of a request

A request is a prompt — the conversation so far, tokenized — plus sampling
parameters. The model is a deterministic state machine over it: same prompt,
same cache, same output tokens. The engine's job is to run that state machine
for *many* prompts at once, sharing one GPU.

Each request's life has two phases, in order:

- **Prefill** — run the *entire* prompt through the model in one go. It
  produces the first output token, and it computes the key/value (KV)
  entries for every prompt token.
- **Decode** — generate the reply one token at a time. Each step re-reads
  the *entire* conversation (prompt + everything generated so far) from the
  **KV cache**, computes one new token, and appends its KV.

The two phases never overlap inside a single request: the first decode
token is the *output* of prefill, so no decode step can exist before
prefill has finished. But a serving engine runs *many* requests at once,
and that is where the scheduler lives.

## Prefill: the big parallel pass

In prefill, all of the prompt's tokens are available at once, so the compute
is *parallel across tokens*: one large batched forward over `prompt_tokens`.
The dominant cost is the matrix multiplications (the "big GEMM"), with
attention scaling roughly quadratically in prompt length. Prefill is
therefore **compute-bound** — the GPU's arithmetic units are the bottleneck
— and it is fast per token, but it does *all* of the prompt's work up front.

Two properties follow, and both shape the scheduler:

1. **Prefill is bursty work.** Its size is set by the prompt, which varies
   from a handful of tokens to hundreds of thousands. A single request can
   ask for more compute than the whole engine can deliver in a short time —
   which is why a long prompt is chopped into *chunks* (Chapter 4) instead
   of being prefilled whole.
2. **Prefill writes the KV.** When it is done, the request's prompt lives in
   the KV pool (Chapter 3); decode never re-computes it. Every token a
   request has ever seen is a KV row somebody had to pay for.

## Decode: the one-token-at-a-time grind

Decode is the opposite animal. Each step:

1. reads the request's **entire** cached context (prompt + all generated
   tokens) from the KV cache,
2. computes **one** new token,
3. appends that token's KV to the cache.

The compute per token is tiny — one token of attention plus a few
matrix-vector multiplies. The dominant cost is *reading*: the model weights
(multi-GB, in HBM) and the request's KV, on every single step. Decode is
**memory-bandwidth-bound**, and its latency per token is the wall time of the
pass.

One gauge on this engine measures the decode half's problem directly:
`decode_sum_seq_lens` — the sum of context lengths in the running decode
batch, i.e. how much KV the decode pass must stream. Long conversations make
this number climb while the compute stays "one token per stream." That is
why decode gets slower per token the longer the conversation gets, even
though each step does less new work.

## The asymmetry, tabulated

| | prefill | decode |
|---|---|---|
| work per pass | the new prompt (or one chunk of it) | one token per request |
| parallelism | across the prompt's tokens | across requests (the batch) |
| bound by | compute (FLOPs) | memory bandwidth (HBM traffic) |
| cost growth | fast with prompt length (attention ~quadratic) | linear in context length, per pass |
| arrives as | bursts (a new prompt lands) | a steady drip (one token per stream, per pass) |
| produces | the first output token | every subsequent token |

Two workload shapes, one GPU. That is the whole problem the scheduler exists
to solve: a steady drip of tiny, bandwidth-bound steps interleaved with
bursts of big, compute-bound work, competing for a finite pool of KV that
both consume.

## What sharing buys in each phase

The phases also differ in *how* batching helps, and it is worth being precise:

- **Decode batching amortizes the weights.** The model weights must be
  streamed from HBM for the pass either way; four streams sharing one pass
  read the weights once and produce four tokens. That is why a full decode
  batch (4 streams on the reference engine, ≈ 160 tok/s each ≈ 640 tok/s
  total) beats a lone stream by an order of magnitude. Total decode rate is
  *streams × per-stream speed* — the product, which is why a panel that
  shows only one of the two lies.
- **Prefill sharing is limited by a pass budget.** Several prompts can share
  a prefill pass, but only up to a token budget — the *chunk* (Chapter 4).
  The budget exists because one giant prefill would stall every decoder for
  its whole duration.

A single request can't overlap its own phases — but the engine overlaps
*requests*, and that is where the subtlety is: the phases are interleaved
*across passes*, not inside one. While a new request is being prefilled,
the running decoders do not get a token — they wait, and their
inter-token latency stretches over those prefill passes (the ITL blip you
will see in the dashboard later). Pass by pass, the scheduler decides
which kind of work runs next — prefill if there is prefill work, otherwise
decode; who gets admitted, and on what budgets, is the next chapter.

## A number sense for the reference engine

The engine this book watches (SGLang v0.5.21 serving
`RadixArk/Qwen3.8-27B-NVFP4-BF16-LMHead`):

- **TP=2** — the model's weights are split across two GPUs, and both GPUs
  run every pass together (Chapter 2 explains why this does *not* mean "two
  requests").
- **4 running slots** — at most 4 requests in flight at once.
- **4,096-token prefill chunk** — the prefill budget per pass.
- **400,491-token KV pool** — the total KV budget (FP8 KV entries), of which
  a large share sits in the evictable radix cache even when the engine is
  idle (Chapter 3).
- **speculative decoding** — 4 draft tokens per decode pass, verified by the
  target model. Decode can then emit several accepted tokens per pass per
  request; the ITL counter still ticks once per *accepted* output token, so
  every rate in this book is unchanged by the optimization.

Every number above is a configuration value, not physics — which is why the
monitor (Part II) reads them from the engine at startup instead of assuming
them.
