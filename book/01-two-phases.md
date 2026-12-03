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

The price of a pass, in FLOPs:

> A prompt of length `P` on a model with `N` parameters costs the prefill
> pass about **`2·N·P`** floating-point operations: every one of the `P`
> positions is pushed through every weight matrix, and each
> multiply-accumulate is 2 FLOPs. Attention adds the quadratic term,
> **`≈ 4·L·h·P²`** (causal self-attention, `L` layers, hidden size `h`).
> So the pass takes roughly
>
> `t_prefill ≈ (2·N·P) / F_peak`
>
> where `F_peak` is the GPU's peak FLOPs. Two facts fall out of that
> equation and both keep coming back. First, the *GEMM* cost **per
> token** is `2·N` — independent of `P`: a 40,000-token prompt and a
> 40-token prompt pay the same per-token price; the long one costs more
> only because it has 1,000× the tokens. (Attention is the exception: it
> adds `O(P)` per token, so very long prompts get slower per token even
> before any KV has been written.) Second, the pass is *one* event — all
> `P` positions are in flight at once, which is what "parallel across
> tokens" means, and what the chunk budget in Chapter 4 exists to cap.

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
pass. The price of a pass, in bytes:

> A decode pass carrying `B` streams moves **`W + K(1) + … + K(B)`** bytes —
> the weights `W` (streamed from HBM for the pass, *once*) plus each
> stream's own cached KV `K(i)` (its whole context, read for attention).
> The same pass does `2·N·B` FLOPs, but the bytes win:
>
> `t_pass ≈ (W + K(1) + … + K(B)) / BW`
>
> where `BW` is the HBM bandwidth in bytes/second. The arithmetic units
> finish their `2·N·B` FLOPs *while the bytes are still moving* — that is
> exactly what "memory-bandwidth-bound" means. And the equation does the
> whole economics of batching in one line: as `B` grows, the `K(i)` terms
> grow with it, but **`W` stays the same size** — the weights are paid for
> once and shared by every stream in the pass. Total rate is `B / t_pass`;
> per-stream speed is `1 / t_pass`. Both are driven by the same `W`, split
> over more streams — which is why the dashboard's "streams × per-stream
> speed" product (below) is the number to read, and why ⑥ fires when the
> batch gets thin.

Plugged into the reference engine (27B weights at ~4 bits, a little over
15 GB in total → ≈ 8 GB per GPU under TP=2; the KV is FP8, so each
`K(i)` is a few hundred KB per token of context — K and V, one byte per
element, for every layer), a four-stream decode pass is a few
milliseconds of HBM traffic, which is what the dashboard's measured
≈ 160 tok/s *per stream* at a full batch says. A lone stream pays the
same `W` to get one token out of the pass instead of four: same pass
time, quarter the rate. (Order-of-magnitude estimate from the config —
the dashboard's numbers are the ground truth.)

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
| arithmetic intensity (FLOPs per byte moved) | `2·N·P / W` — grows with `P`, far above the roofline | `2·N·B / (W + ΣK)` — small even at `B = 4`, far below it |
| cost growth | fast with prompt length (attention ~quadratic) | linear in context length, per pass |
| arrives as | bursts (a new prompt lands) | a steady drip (one token per stream, per pass) |
| produces | the first output token | every subsequent token |

The *arithmetic intensity* row is the whole argument in one line. Every
GPU has a crossover point — the FLOPs-per-byte at which its arithmetic
units exactly keep up with its HBM (hundreds, on modern hardware). Prefill
sits *far above* it: each byte of weight moves a whole chunk's worth of
tokens, so the bytes finish before the FLOPs do, and the pass is
compute-bound. Decode sits *far below* it: each byte of weight moves at
most a few tokens, so the FLOPs finish while the bytes are still moving,
and the pass is bandwidth-bound. Same weights, same pass hardware —
different bottleneck because the shapes are different (next section).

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
  total) does four times the work of a lone stream — at about the same
  *per-stream* speed, because the shared `W` is what sets that speed. Total
  decode rate is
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

## The pass, as shapes

At the tensor level, "prefill" and "decode" are just two shapes of the
same forward pass. Let `h` be the model's hidden size (the length of every
token's vector) and `ctx` a stream's context length so far:

| pass | what it carries | input shape | what comes out |
|------|-----------------|-------------|----------------|
| decode, `B` streams | one new token per stream | `[B, 1, h]` | `B` hidden vectors — one output token per stream |
| prefill, one request | the whole prompt | `[1, P, h]` | the prompt's KV, written into the pool |
| prefill, one chunk | the next ≤ 4,096 tokens of a prompt | `[1, C, h]` | the chunk's KV |
| prefill, packed | several requests' chunks in one pass | `[1, T, h]`, `T` = total tokens in the pass | the union; per-request boundaries kept in a side length list |

Three things about that table:

- **The batch dimension is the *token* count, not the request count.** In a
  prefill pass the model sees a flat list of tokens — SGLang's
  `ScheduleBatch` literally stores the prefill `input_ids` flattened, with
  one `seq_lens` entry per request — and the attention kernel uses those
  lengths to keep request A's tokens from attending to request B's. One
  request's prefill and four requests' prefill are the same code path;
  only the lengths differ.
- **A decode pass is the prefill shape with the sequence dimension
  collapsed to 1.** `[B, 1, h]` is "B sequences of length 1" — and that
  is why a decode step's long context lives in the KV pool rather than in
  the pass: each position attends into its stream's cached `[ctx, h]` KV
  (`K(i)` from the equation above), which is also why `decode_sum_seq_lens`
  — the sum of `ctx` over the running batch — is the number the dashboard
  watches for the decode half.
- **The weights are the same in every row of the table.** `W` bytes per
  pass, whichever shape it is — which is what the equations above price,
  and what continuous batching (Chapter 2) exists to amortize.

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
