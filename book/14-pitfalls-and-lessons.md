# 14 · Pitfalls & lessons

Every non-obvious design decision in this project exists because something
broke first. This chapter is the post-mortem collection: what failed, why,
what fixed it, and the rule that now keeps it from recurring.

## 1. `le="+Inf"` crashed the parser

**Symptom.** First run: the whole poll loop died with `ValueError: could not
convert string to float: '+Inf'`.
**Root cause.** Histogram bucket edges are emitted as *quoted* labels —
`le="0.1"`, `le="+Inf"` — and `float("+Inf")` with the quotes (or even
bare `+Inf` through a naive split) isn't a number.
**Fix.** Strip quotes from label values; map `+Inf` → `float('inf')`
(Chapter 9).
**Lesson.** Parse the format you actually receive; don't pattern-match from
memory of the spec. The spec's examples hide the quoting.

## 2. Every gauge read exactly 2× too high

**Symptom.** `num_running_reqs` reported 8 on an engine with 4 slots.
**Root cause.** TP=2: each tensor-parallel rank reports the same logical value
on its own series, and the first parser summed all series by name.
**Fix.** Strip rank labels (`tp_rank` et al.), collapse rank-duplicates by
**max**, and only then sum across genuine label splits (Chapter 9's
two-axis rule).
**Lesson.** Verify aggregates against a known constant. "running ≤
max_running" took ten seconds to check and would have saved a day of
debugging downstream panels.

## 3. `token_usage` said 39% while the pool was 97% occupied

**Symptom.** The KV panel looked "almost empty" during the exact moments the
scheduler's gate was closing.
**Root cause.** `token_usage = active / total` — it **excludes** the radix
cache. The pool was `active + evictable + free == total`; the gauge showed
only the first term.
**Fix.** Verified the partition identity against raw `/metrics` at one instant
(active 156,890 + evictable 232,121 + free 11,480 = 400,491, exactly). The
dashboard now shows true occupancy (`kvUsed + kvEvict`) and the ② gate keys on
free tokens only.
**Lesson.** A metric named like a concept may not *be* that concept. Derive
the partition, check the invariant, and use the terms that compose.

## 4. The prompt-token "rate" was flat, then spiked — and nobody believed it

**Symptom.** `prompt_tokens_total` looked broken: zero for minutes, then a
jump of thousands.
**Root cause.** It's not broken — it's **batched at request completion**. The
engine ticks prompt/output token counters when a request finishes, not as
tokens stream. Between completions the delta is exactly 0.
**Fix.** Verified by timing the counter (a probe completion moved it by
exactly its token count). The throughput panel was redesigned: decode rate
comes from the *per-token* ITL `_count`, and prompt tokens render as labeled
spikes — events, not a line (Chapter 12).
**Lesson.** Before building UI, **time the counter's ticks**: fire one known
request and watch which metrics move, and by how much. Metric *names*
describe the engine's accounting, not its tick semantics.

## 5. Bubble ② flickered on a clause that meant nothing

**Symptom.** The KV gate lit up intermittently with the pool half empty.
**Root cause.** An early rule was `token_usage >= 0.98 OR kvAvail < chunk` —
the OR clause was vestigial, from before we understood `token_usage`
(pitfall 3). It fired on the wrong axis and made the gate untrustworthy.
**Fix.** One condition, one definition: `kvAvail < chunk`. Removed the
clause; the gate now matches the scheduler's actual admission test.
**Lesson.** When a flag has two clauses, ask whether both measure the same
thing. If one clause is a leftover, it isn't "extra safety" — it's a second,
contradictory definition.

## 6. `GET /api/probe/tail?id=P1` returned 404

**Symptom.** The live tail never loaded; probes otherwise fine.
**Root cause.** The router compared the **raw request path** —
`/api/probe/tail?id=P1` — against the literal string `/api/probe/tail`. The
query string is part of `self.path`.
**Fix.** Split on `?` before routing: route on the path, parse the query
separately.
**Lesson.** Route on the path, never on the raw URI. (This is the classic
`http.server` footgun; it's a one-liner once you know where the `?` lives.)

## 7. Probes finished with zero tokens and null ITL

**Symptom.** Fast probes reported a sane TTFT but `completion_tokens`
behavior looked wrong and ITL was null on reasoning-model runs.
**Root cause.** Qwen3 (a reasoning model) streams its **thinking** in
`delta.reasoning_content` and the final answer in `delta.content`. A reader
that only looked at `content` saw almost nothing — the engine *was*
generating, into a field we weren't reading.
**Fix.** `delta.get('content') or delta.get('reasoning_content')` — both are
generated tokens, both count toward ITL, both render in the tail (Chapter 11).
**Lesson.** The SSE payload is model-family-specific. Check the *actual
bytes* of one streaming response before writing the parser, especially for
reasoning models — and when a probe "produces nothing," suspect the reader,
not the engine.

## 8. There is no per-request telemetry — so we stopped asking for it

**Symptom.** The original design wanted to "watch the in-flight requests."
**Root cause.** The engine exposes **no per-request state over HTTP**:
`/get_load`, `/v1/get_load`, `/load` — all 404. The metrics are engine-level
aggregates; request 42 is not addressable.
**Fix.** The probe layer (Chapter 11): inject small, capped, *named* requests
and time them ourselves. Labeled synthetic, in the UI and in the README.
**Lesson.** Probe the API surface **before** designing the view. A whole
feature (the probe layer) exists because of four 404s.

## 9. A counter went backwards and the dashboard went negative

**Symptom.** After an engine restart, rates showed large negative values for
one window.
**Root cause.** Counters reset to 0 on restart; `new − old < 0`.
**Fix.** `delta()` returns `None` on a negative result → the window renders
`—` (Chapter 9). No "assume monotonic" papering over it.
**Lesson.** Counters are valid only *between* restarts. Design the delta for
the discontinuity, not against it.

## 10. `file://` was never going to be enough

**Symptom.** The first dashboard attempt was a static `index.html` that
`fetch()`ed the engine directly.
**Root cause.** The engine doesn't send CORS headers, and — more
fundamentally — a static page can't **inject** probe requests through a
browser (CORS again) and can't hold probe state.
**Fix.** A local stdlib server (Chapter 7): the browser talks to *us* (same
origin, no CORS), and we talk to the engine. The page gained its live JSON
feed and the probe API in the same move.
**Lesson.** When the data source has no API for your use case, the server
exists to be the API — for the browser *and* for the engine.

## 11. The lock has exactly one rule

**Symptom (near-miss).** Early on, a point could be observed by `snapshot()`
mid-construction: gauges from the new poll, rates from the old.
**Root cause.** The poll thread updated shared state field-by-field without
holding the lock across the update.
**Fix.** Build the point *inside* the critical section; snapshot() deep-copies
point and history tail under the lock (Chapter 8).
**Lesson.** At 2 Hz with short sections, one coarse lock and an iron rule —
*"a point is born complete"* — beats any fine-grained scheme for
correctness *and* readability.

## 12. `deque` has no slicing

**Symptom.** The first time a probe ran, every poll with `running > 0` died
with `TypeError: sequence index must be integer, not 'slice'` — and the trace
being recorded in the same session went *quiet exactly where the activity
was*, which was worse than the crash itself: a hole shaped like the event you
were trying to capture.
**Root cause.** A "micro-optimization" changed the ③ lookback from
`list(prior)[-21:-1]` to `prior[-21:-1]`, assuming `deque` slices like
`list`. It only supports *integer* indexing; a slice raises.
**Fix.** `(prior if isinstance(prior, list) else list(prior))[-21:-1]` — the
`list()` of a 2,400-slot deque is a C-level pointer copy, negligible at 2 Hz,
while a recorded list slices directly.
**Lesson.** Two parts. First: "obviously cheap" standard-library idioms are
the ones to test against the *actual* container type, not the mental model.
Second: when a recording has a suspiciously quiet stretch, check the
recorder's stderr before trusting the data — the gap was in the pipeline, not
in the engine.

## Invariants we keep testing against

These four checks (Chapter 9) have caught every aggregation bug so far, and
they're cheap enough to run by eye after any parser change:

1. `kvUsed + kvEvict + kvAvail == kvTotal` — the KV partition identity.
2. `running ≤ max_running` — rank misfold detector.
3. idle ⇒ `decodeRate → 0` and `promptTokRate → 0` — stale-counter detector.
4. probes: `ttft < e2e`, and `completion_tokens == chunks counted` — reader
   sanity (pitfall 7's check).

## What we'd do differently

- **Write Chapter 6 first, as a document, before any code.** The metric
  semantics table (kinds, tick behavior, label axes) is the real spec; the
  code is its implementation. It cost iterations to learn; it should have been
  written down first.
- **Name the signals logically from day one.** The `LOGICAL` layer (Chapter 9)
  is now load-bearing for portability; retrofitting indirection is always more
  expensive than designing it in.
- **Time the counters before building panels.** Half of the "this looks
  broken" moments were the UI presenting batched data as continuous (pitfall
  4). A fifteen-minute counter-timing probe per signal would have pre-empted
  the panel redesigns.
- **Keep the measured/inferred line in the UI forever.** Every temptation to
  drop the "(inferred)" tag from ③ was a temptation to make a monitoring tool
  a prediction tool. The tag is the product.
