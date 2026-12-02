# 10 · Bubble detection

Bubbles are the point of the monitor (Chapter 2 names them as statements
about pass composition). This chapter pins down the
exact rules, where the thresholds come from, and why one of the six is
deliberately an inference.

## Two layers: per-point flags, then a view

Flags are stamped onto **each history point at insertion time**, inside the
poll thread's critical section:

```python
point = self._make_point(now, prev_c, prev_h)
self._flag_point(point)
self.history.append(point)
```

Why not compute them on demand in `snapshot()`? Because bubble ③ needs a
**lookback over the previous ~10 seconds** of history. Stamping the flag
together with the data that produced it keeps the rule deterministic and
keeps the read path (the browser) to a single-point lookup.

`bubbles(point)` then packages the latest point's flags with human-readable
notes for the UI:

```python
out, notes = {
    'b1': (f'{int(queue)} request(s) queued' + ... ) if out['b1'] else 'queue clear',
    'b2': ('only {:,} free tokens < {:,}-token chunk'.format(...) if ... else 'gate open'),
    ...
}
```

The notes are what the dashboard shows under each ①–⑥ cell — the *measured*
reason, not a static label.

## The six rules

From `_flag_point()`:

```python
chunk   = info.get('chunk_prefill') or 4096
running = point.get('running') or 0
queue   = point.get('queue') or 0
kv_avail = point.get('kvAvail')
prompt_rate = point.get('promptTokRate')
decode_rate = point.get('decodeRate')

point['b1'] = queue > 0
point['b2'] = kv_avail is not None and kv_avail < chunk
point['b4'] = prompt_rate is not None and prompt_rate >= 2000
point['b5'] = running == 0 and queue == 0
point['b6'] = running > 0 and (decode_rate is None or decode_rate < 150)
```

and the inferred one:

```python
point['b3'] = False
if running > 0:
    recent = list(self.history)[-21:-1]   # ~10 s before `point`, excluding it
    dr = [p.get('decodeRate') for p in recent if p.get('decodeRate') is not None]
    pr = [p.get('promptTokRate') for p in recent if p.get('promptTokRate')]
    if len(dr) >= 10 and sum(dr) / len(dr) > 250 and not pr:
        point['b3'] = True
```

| # | rule | reading |
|---|------|---------|
| ① | `queue > 0` | the scheduler's own queue gauge is non-empty — requests are waiting for a running slot. Directly measured. |
| ② | `kvAvail < chunk` | free KV tokens below one chunked-prefill chunk — the admission gate for new prefill is closed. Directly measured. |
| ③ | decode-dominant ~10 s **and** zero prompt tokens | no prefill work observed while decode is moving — prefill is being starved. **Inferred** (see below). |
| ④ | `promptTokRate ≥ 2000` | a window containing a large prompt-token delta — a big prefill is (or just was) in flight. Measured; the spike *is* the event. |
| ⑤ | `running == 0 and queue == 0` | nothing to do. Measured; a neutral state, not a fault. |
| ⑥ | `running > 0` and `decodeRate < 150` | a decode batch exists but is small — under-filled GPU. Measured. |

### Why ② is `kvAvail < chunk` and nothing else

Early versions of the gate had an OR-clause on the `token_usage` gauge
(`usage >= 0.98 or kvAvail < chunk`). It was removed, because `token_usage`
only counts *active* tokens — with a fat radix cache the pool can be 97%
occupied while `token_usage` reads 0.40, and the OR clause made the gate flicker
on the wrong axis (Chapter 14, pitfall 5). The gate has exactly one
definition: *can the next prefill chunk fit?* That's `free ≥ chunk`, measured.

### Why ③ is inferred, and exactly how

The engine does not expose a per-pass token budget, so "this pass contained no
prefill" is not observable. The closest observable statement is:

> for the last ~10 seconds, decode has been moving at full strength while the
> prompt-token counter has not moved at all.

The rule encodes that with three guards:

- **window**: `history[-21:-1]` — the 21 points before the current one,
  excluding it. At the default 2 Hz that's ~10 s; short enough to be
  actionable, long enough to not be a hiccup.
- **`len(dr) >= 10`**: at least 10 valid `decodeRate` samples in the window.
  Early in startup (or after a poll gap) the window is full of nulls; the rule
  refuses to fire on thin data.
- **mean `decodeRate` > 250 tok/s**: decode is *dominant*, not just present.
  On the reference engine a full 4-slot decode batch runs 300–600 tok/s, while
  a single stream manages ~50–60; 250 sits cleanly between "real batch" and
  "light decode" (which is ⑥'s territory).
- **`not pr`**: *zero* prompt-token deltas in the window. Any prefill
  completion in the last 10 s kills the flag — which is the point: a starved
  prefill is one with *no* work getting in, not one with little.

The flag is stamped `b3` on the point and the UI labels it "(inferred)"
permanently. That label is not decoration; it's the honesty contract of
Chapter 7.

**Why ③ and ④ can be lit at the same time.** Because ③'s window *excludes*
the current point, the two flags answer different questions: ③ is a
statement about the *preceding* ~10 s ("no prefill work has been observed up
to now"), ④ about *this* window ("a big prompt delta landed here"). The
completion-batched counter makes the co-lit moment the *expected* one: a big
delta can only land at completion time, and at that moment the preceding ten
seconds were, by construction, quiet on the prompt counter. The typical
pattern is ③ burning for ~10 s, then one window with **both** ③ and ④ lit at
the completion, then ③ off for a while (the spike now sits inside its
lookback) and ④ off (it was a delta, not a level). At most one 0.5 s window
is "both" — consecutive, not simultaneous — and the co-lit frame is exactly
the evidence the inference was waiting for. The same counter semantics also
mean ③ can be lit while a long prefill is still *in progress* (an unfinished
chunked prefill ticks no counter until it completes), which is why ③ stays
"inferred" and the measured ④ is its complement.

## Where the thresholds come from

Honest answer: **measured on the reference engine, not derived from theory.**

| threshold | value | how it was set |
|-----------|-------|----------------|
| ② chunk | `chunk_prefill` from `/get_server_info` (4096 on the reference engine) | the engine's own config; fallback 4096 |
| ③ window | 21 points (~10 s) | long enough to be a state, short enough to be a state *change* |
| ③ decode strength | 250 tok/s | between single-stream (~60) and full-batch (300+) decode on the reference engine |
| ④ prompt spike | 2000 tok/window | a completion-batched counter; ~2k tokens is "big" next to a 32–700-token probe prompt |
| ⑥ light decode | 150 tok/s | below a full batch, above a single stream |

The important property is that **they scale with the engine's behavior, not
its identity**: point the monitor at an 8-slot engine with a different
per-stream speed and the right move is to retune ③/⑥ against that engine's
observed batch rates (fire a `burst`, watch `decodeRate` with 4 and with 8
running, and set the thresholds between). The flags are heuristics; the
*inputs* to the heuristics are measured. That's the difference between a
monitor that tells you something and one that asserts something.

## What each bubble's note says

The notes (abridged) tie the flag back to its measured evidence:

- ①: `N request(s) queued for M slots` — queue gauge vs running-slot cap.
- ②: `only N free tokens < 4,096-token chunk` — the free-token count vs the
  chunk size, the exact gate condition.
- ③: `decode dominant ~10 s, no prefill tokens (inferred)` — the inference,
  labeled.
- ④: `big prefill observed: ~N prompt tok this window` — the delta that fired.
- ⑤: `engine idle`.
- ⑥: `light decode: N req, R tok/s` — the running count and the rate.

A good dashboard rule, worth generalizing: **a flag without its evidence
shown is an assertion; a flag with its evidence is a measurement.** The strip
shows both, which is why the strip is worth looking at even when everything is
green.
