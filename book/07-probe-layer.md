# 07 · The probe layer

The engine exposes **no per-request state over HTTP** (Chapter 2). So the
per-request layer of the dashboard — the table that follows a *named* request
through queue → prefill → decode — cannot be read; it must be **sent**. Probes
are small synthetic requests that this monitor injects into the engine and
times itself.

## What a probe is

Three kinds, chosen to span the interesting part of the request-size spectrum
without loading the engine:

| kind | prompt | max_tokens | purpose |
|------|--------|-----------|---------|
| `fast` | `Reply with the single word: pong` | 32 | minimal round-trip: clean TTFT/ITL at near-zero queue |
| `med` | one short question + repeated filler sentence × 65 (~700 prompt tokens) | 192 | a representative short agent turn |
| `long` | the same shape × 170 (~1.6k prompt tokens) | 256 | a chunked-prefill-sized prompt — watch ④ fire |

The filler is deliberate: a deterministic prompt length means the prefill size
is *known* before the request lands, so you can predict where it will show up
in the KV gate and the prompt-token spikes.

Each probe is a standard OpenAI-compatible chat completion, streamed:

```python
body = json.dumps({
    'model': model,
    'messages': [{'role': 'user', 'content': prompt}],
    'temperature': 0.2,
    'max_tokens': max_tokens,
    'stream': True,
    'stream_options': {'include_usage': True},
}).encode()
```

Two details matter:

- **`stream: true`** — the whole point is per-token timing; a non-streamed
  completion gives you one latency number, not a stream of token arrivals.
- **`stream_options.include_usage`** — the engine puts `prompt_tokens` /
  `completion_tokens` in the *final* SSE chunk, so the table shows the token
  counts the engine itself counted, not a client-side guess.

## Why probes are capped

A monitor that distorts what it monitors is a lie with extra steps. The caps:

- **≤ 8 concurrent** probes in flight (and `burst` is clamped to 8),
- **≤ 256 output tokens** each (largest kind is 256),
- prompt sizes bounded at ~1.6k tokens.

At these sizes, four concurrent probes against a 4-slot engine are a *probe*
of the scheduler, not a load test — and that's exactly the exception we keep:
`burst ×4` fills all running slots on the reference engine, so you can watch
bubble ① **form in real time** (new requests queueing up as the four probes
hold the batch). The UI labels the table "synthetic requests sent by this
server" — the honesty contract again.

## The SSE read loop

One daemon thread per probe reads the stream to completion:

```python
t0 = time.monotonic()
token_times = []
try:
    p['started'] = time.time()
    with urllib.request.urlopen(req, timeout=120) as resp:
        for raw in resp:
            line = raw.decode('utf-8', 'replace').strip()
            if not line.startswith('data:'):
                continue
            payload = line[len('data:'):].strip()
            if payload == '[DONE]':
                break
            obj = json.loads(payload)
            usage = obj.get('usage')
            if usage:
                p['prompt_tokens'] = usage.get('prompt_tokens')
                p['completion_tokens'] = usage.get('completion_tokens')
            choices = obj.get('choices') or []
            if choices:
                delta = choices[0].get('delta') or {}
                content = delta.get('content') or delta.get('reasoning_content') or ''
                if content:
                    now_mono = time.monotonic()
                    token_times.append(now_mono)
                    ...
                    if p['status'] == 'waiting':
                        p['status'] = 'streaming'
                        p['ttft'] = now_mono - t0
```

Reading `for raw in resp` iterates the response body **as the engine pushes**
— no polling, no buffering layer. Each `data:` line is one SSE event;
`[DONE]` ends the stream.

### The `reasoning_content` trap

The `delta.content`-only version of this loop returned **zero** tokens on
reasoning models like Qwen3: their chain-of-thought streams in
`delta.reasoning_content`, and only the short final answer in
`delta.content`. The result: `ttft` measured fine (the first thinking chunk
arrives early), but `ITL` was null and the live tail was empty — the probe
*looked* broken while the engine was happily generating.

The fix is the `or` chain above: **either field carries generated tokens**.
Thinking and answer are both decode work, so both count toward ITL, and both
show in the live tail (the tail makes the split visible: a long thinking block,
then the answer). Lesson in Chapter 10.

## The timing model

Everything is on the **monotonic clock** — immune to wall-clock adjustments,
and the right clock for measuring intervals:

| metric | definition | what it includes |
|--------|------------|------------------|
| `ttft` | first content chunk − `t0` | network + queue wait + prefill + first-token decode. Honest *client-observed* TTFT — if the probe sat in queue ①, that wait is *in* the number, which is what you want to see. |
| `itl` | `(last − first) / (n − 1)` | mean inter-token arrival across the probe's own stream |
| `e2e` | stream end − `t0` | the whole request, client-observed |

`ttft` has a fallback (first token time from `token_times`) in case usage
arrives before any content; `itl` needs ≥ 2 tokens and is null otherwise
(a 1-token completion has no inter-token interval — reporting 0 would be a
lie in the other direction).

## Bookkeeping

The probes live in `self.probes` (a dict by id) plus a `deque(maxlen=30)`
`probe_order` for recency, and an integer sequence:

```python
with self.lock:
    self.probe_seq += 1
    pid = f'P{self.probe_seq}'
```

Each probe carries:

- status machine: `waiting → streaming → done | error` (`waiting` until the
  first content chunk — the queue time is real and visible),
- `prompt_tokens` / `completion_tokens` from the final usage chunk,
- `ttft` / `itl` / `e2e` from the loop above,
- `text`: a `deque(maxlen=4000)` of content deltas — the ring buffer behind
  the live tail, bounded so a long probe can't grow memory,
- `error`: `repr(e)[:200]` on failure (a wrong model id, a 503, a timeout —
  all readable in the table instead of silent).

`probe_summaries()` returns the last 20 probes (newest first) as flat dicts
for `/api/probes` and the snapshot; `probe_tail(pid, chars=1500)` returns the
last 1500 characters of one probe's text for `/api/probe/tail?id=P<n>` — the
endpoint the dashboard polls while a probe is live, which is what makes the
tail *stream* on the page.

## Why not use the engine's own request ids?

You can't — that's the whole premise. Even where an engine leaks request ids
in logs, nothing over HTTP answers "how long has request 42 been in queue?"
The probe layer sidesteps the gap by *being* the request: we know its prompt
length, we time its arrivals, and we know its fate from the stream itself. It
is the only per-request layer this engine allows, and it's labeled as
synthetic so nobody mistakes it for organic traffic.
