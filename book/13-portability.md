# 13 · Portability

The monitor was built on a specific engine (SGLang, one model, one host), but
the *contract* it depends on is engine-agnostic. This chapter is the porting
guide: what changes, what stays, and what to do at each level.

## Three levels of "different engine"

**Level 1 — different host or model, same SGLang.**
Nothing to edit. The engine URL is a flag/env, and the dashboard reads its own
labels (model name, TP, slot cap, KV budget, chunk size, schedule policy) from
the engine's `/get_server_info` at startup:

```bash
python server.py --engine http://YOUR-HOST:PORT
python server.py --engine http://YOUR-HOST:PORT --model other-org/other-model
# or
export SGLANG_BASE_URL=http://YOUR-HOST:PORT && python server.py
```

The probe model defaults to **auto-discovery** via the OpenAI-compatible
`/v1/models` (first entry), so a renamed or swapped model works with zero
flags. There is no engine IP or model name anywhere in the code: the default
engine is `http://127.0.0.1:30000` (a placeholder), and the default model is
"whatever the engine says it is."

**Level 2 — different engine software with Prometheus metrics.**
The dashboard consumes **logical signals**, not SGLang metric names. The
mapping table (`LOGICAL` in `server.py`, shipped as `metrics.example.json`)
has 23 entries; override any of them:

```bash
cp metrics.example.json metrics.myengine.json
# edit the values to your engine's names
python server.py --engine http://… --metrics metrics.myengine.json
```

Unknown logical names in the file are warned and ignored; names you don't
list keep their SGLang default; signals your engine doesn't have simply come
back `null` and render as `—` (see the degradation matrix below).

**Level 3 — an engine with no `/metrics` at all.**
Out of scope by design. The minimum viable contract is:

1. a Prometheus-style `/metrics` (the monitor's only read path), and
2. an OpenAI-compatible `/v1/chat/completions` (for probes — optional, but
   without it the per-request layer disappears).

If your engine has neither, this monitor is the wrong tool; you'd be writing a
new monitor, not a mapping.

## The logical-signal contract

Every signal the monitor uses, what it drives, and its SGLang default:

| logical | kind | drives | SGLang default |
|---------|------|--------|----------------|
| `running` | gauge | requests panel, ①⑤⑥, chips | `sglang:num_running_reqs` |
| `queue` | gauge | requests panel, ①, chips | `sglang:num_queue_reqs` |
| `retracted` | gauge | retraction ticks | `sglang:num_retracted_reqs` |
| `kvUsed` | gauge | KV panel (active), occupancy chip | `sglang:kv_used_tokens` |
| `kvAvail` | gauge | KV gate ②, free-token display | `sglang:kv_available_tokens` |
| `kvEvict` | gauge | KV panel (cached) | `sglang:kv_evictable_tokens` |
| `kvTotal` | gauge | KV panel budget line | `sglang:max_total_num_tokens` |
| `usage` | gauge | (informational only) | `sglang:token_usage` |
| `hitRate` | gauge | cache-hit chip | `sglang:cache_hit_rate` |
| `genThroughput` | gauge | throughput cross-check (dashed) | `sglang:gen_throughput` |
| `decodeSeqLens` | gauge | (reserved for batch-shape views) | `sglang:decode_sum_seq_lens` |
| `promptTok` | counter | ④ spikes, prompt Δ chip | `sglang:prompt_tokens_total` |
| `genTok` | counter | (completions bookkeeping) | `sglang:generation_tokens_total` |
| `cachedTok` | counter | (cache counters) | `sglang:cached_tokens_total` |
| `evictTok` | counter | (cache counters) | `sglang:evicted_tokens_total` |
| `idleSec` | counter | idle fraction | `sglang:scheduler_idle_seconds_total` |
| `e2eC` / `e2eS` | hist | E2E window average | `sglang:e2e_request_latency_seconds_{count,sum}` |
| `ttftC` / `ttftS` | hist | TTFT window average | `sglang:time_to_first_token_seconds_{count,sum}` |
| `itlC` / `itlS` | hist | **decode tok/s** (the heartbeat), ITL average | `sglang:inter_token_latency_seconds_{count,sum}` |
| `queueC` / `queueS` | hist | queue-time average | `sglang:queue_time_seconds_{count,sum}` |

Two semantic requirements matter more than the names:

- **`itlC` must tick per generated token** (across all requests). That's what
  makes `rate(itlC)` a decode rate. If your engine only samples ITL on some
  requests, decode tok/s will undercount — and you'll *see* it (the dashed
  `genThroughput` cross-check diverges).
- **the KV gauges must partition the pool** (`used + evict + avail == total`).
  If your engine reports occupancy as a single fraction, you can map
  `kvTotal` to 1.0 and `kvUsed` to the fraction, but then ②'s `free < chunk`
  test loses its token semantics — the gate becomes `1 − used < chunk/total`
  at best. Map tokens if your engine has them; that's why the contract prefers
  token counts.

## The porting workflow (vLLM-style, as an example)

1. **Open the target's `/metrics` once.** Grep for: running/waiting request
   gauges, KV or block-usage gauges, token counters, latency histograms.
2. **Write the mapping** into a copy of `metrics.example.json` — only the keys
   your engine actually has. For a vLLM-ish engine that might look like:

   ```json
   {
     "running": "vllm:num_requests_running",
     "queue":   "vllm:num_requests_waiting",
     "itlC":    "vllm:inter_token_latency_seconds_count",
     "itlS":    "vllm:inter_token_latency_seconds_sum",
     "ttftC":   "vllm:time_to_first_token_seconds_count",
     "ttftS":   "vllm:time_to_first_token_seconds_sum",
     "e2eC":    "vllm:e2e_request_latency_seconds_count",
     "e2eS":    "vllm:e2e_request_latency_seconds_sum"
   }
   ```

   *(Verify each name against your build's actual dump — metric names have
   moved between releases; the file is a shape example, not a guarantee.)*

3. **Run it** and check the four invariants from Chapter 9 by eye: nothing
   negative, the KV partition adds up (where applicable), `running ≤ slots`,
   idle ⇒ zero rates.
4. **Retune the bubble thresholds** (③'s 250 tok/s, ⑥'s 150 tok/s, ④'s 2000
   tok/window) against *this* engine's observed rates: fire `burst ×4`, read
   `decodeRate` with the batch full, set the thresholds between "full batch"
   and "single stream" (Chapter 10, thresholds table).

## Graceful degradation

What happens when something is missing — and why none of it crashes:

| missing | consequence |
|---------|------------|
| `/get_server_info` | startup prints a note; `server_info = {}`; slot cap and chunk fall back to defaults (4 slots, 4096 chunk); the config line shows `—` |
| `/v1/models` | note; probes use model id `"default"` — works if the engine serves a single model, fails visibly in the probe table otherwise |
| one logical signal | `null` → `—` in the chip/panel; no crash, no fake number |
| a histogram pair with no events in a window | window average `null` → `—` |
| counter reset (engine restart) | that window's rates `null` → `—`; next window is normal |
| all of `/metrics` | poll loop logs, `poll.ok = false`, live dot goes red, history freezes — the page tells you the feed died |

The design rule: **missing data renders as `—`, never as 0 and never as a
crash.** A zero in a panel means "measured zero"; a dash means "unknown."
Those are different facts, and a dashboard that conflates them is quietly
wrong.

## Operational notes

- **Bind address defaults to `127.0.0.1`** — the dashboard is for you, on the
  machine next to the engine. `--host 0.0.0.0` exposes it on a LAN; the probe
  API is the only state-changing endpoint, and it's capped (Chapter 11), but
  treat a LAN-exposed monitor as reachable, not private.
- **Poll interval** (`--poll`) trades latency against engine load. 0.5 s is
  the default because one small GET every 0.5 s is negligible and 2 Hz is
  faster than the eye can follow; 1 s is fine for a quiet engine.
- **State is in memory only** — history (~20 min) and probes vanish on
  restart. That's a feature: the monitor has nothing to persist, and nothing
  to lose.
- **Read-only, except probes.** The monitor never calls engine admin
  endpoints. The only traffic it adds is the bounded probe traffic you fire
  yourself, and the `/metrics` GETs.

## What "portable" deliberately does not mean

It does not mean *any* engine with *any* telemetry. The contract is:
Prometheus-style text metrics with the semantic shapes above, plus (optionally)
an OpenAI-compatible chat endpoint. An engine that only exposes GPU utilization
and nothing request-shaped cannot support the request-level story — no mapping
file fixes that, because the data isn't there. The monitor is portable across
engines *within* that contract, and it will tell you, per signal, when it's
running outside it.
