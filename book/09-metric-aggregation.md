# 09 · Metric aggregation

Chapter 6 defined *what* each signal means. This chapter is the machinery that
turns raw Prometheus text into one engine-level point per poll: parse, fold the
labels, and convert counters into window rates. All of it is a few pure
functions around `LiveMonitor._poll()` — no state beyond the previous sample.

## Parsing the exposition format

Prometheus text is line-oriented and boring, which is exactly why we hand-roll
it instead of pulling in `prometheus_client`:

```python
LINE_RE = re.compile(r'^([a-zA-Z_:][\w:]*)(?:\{(.*)\})? ([-]?[\d.eE+]+|nan)$')
```

One regex covers everything we meet in practice:

- the metric name (including `:` — reserved for recorded-rule metrics),
- an *optional* `{k="v",k2="v2"}` label block,
- the value: integer, float, scientific notation, or `nan`.

Lines starting with `#` (HELP/TYPE comments) are skipped, and anything that
doesn't match the regex is skipped. Unknown metric names are dropped, not
warned: the `KIND` table built from the `LOGICAL` config (below) *is* the
whitelist, so a metrics dump with hundreds of series costs us only the lines we
care about.

```python
def _parse_collapsed(text):
    """Series-level parse: {(name, canon): value} with rank-dup collapsed (max)."""
    series = {}
    for line in text.splitlines():
        if not line or line[0] == '#':
            continue
        m = LINE_RE.match(line)
        ...
```

## The two-axis label problem

This is the part that breaks naive scrapers. A single metric name can be
split across label values in **two different ways** that demand **opposite
aggregations**:

| axis | example | relationship | correct fold |
|------|---------|--------------|--------------|
| **rank duplication** | `num_running_reqs{tp_rank="0"}`, `{tp_rank="1"}` | the *same* logical value, reported by each TP rank | **max** (they agree) |
| **population split** | `inter_token_latency_seconds_count{is_streaming="true"}`, `{is_streaming="false"}` | *disjoint* subsets of events | **sum** |

Sum everything and you double the rank-duplicated gauges. Max everything and
you throw away half of every label-split population. The rule we use:

1. **Strip the rank labels** — `tp_rank`, `pp_rank`, `moe_ep_rank`, `dp_rank`,
   `pid`. Those labels never change the logical value; they only mark which
   rank reported it.
2. Group the remaining lines by `(name, canonical_labels)` — the canonical
   string is the label block with rank labels removed.
3. Within one `(name, canon)` group, **take the max** — that's the rank
   duplicate. Max is safe even if ranks drift a tick apart (e.g. one rank's
   sample is a poll behind): the max can't under-count a gauge that all ranks
   agree on, and it won't double it.
4. Across different canonicals for the same name, **sum** — that's the
   population split (streaming vs not, endpoint variants).

```python
RANK_LABELS = {'tp_rank', 'pp_rank', 'moe_ep_rank', 'dp_rank', 'pid'}
...
        key = (name, canon)
        if key in series:
            series[key] = max(series[key], val)   # rank duplicate
        else:
            series[key] = val
```

A worked example (TP=2, one poll):

```
sglang:num_running_reqs{tp_rank="0"} 4
sglang:num_running_reqs{tp_rank="1"} 4
sglang:inter_token_latency_seconds_count{is_streaming="true",tp_rank="0"}  4123
sglang:inter_token_latency_seconds_count{is_streaming="true",tp_rank="1"}  4123
sglang:inter_token_latency_seconds_count{is_streaming="false",tp_rank="0"} 12
sglang:inter_token_latency_seconds_count{is_streaming="false",tp_rank="1"} 12
   →  num_running_reqs                = max(4,4)                  = 4
   →  itl count  (streaming)          = max(4123,4123)            = 4123
   →  itl count  (non-streaming)      = max(12,12)                = 12
   →  inter_token_latency_seconds_count = 4123 + 12               = 4135
```

If you ever see "exactly 2× too high" numbers on a TP engine, you've summed
axis 1; if every second is missing from a rate, you've maxed axis 2.

## Histogram buckets

Histogram `_bucket` lines carry their edge in a **quoted** label:
`le="0.1"`, `le="1.0"`, `le="+Inf"`. Two traps live there: the quotes, and
`+Inf`, which is a string, not a number.

```python
def _le_from_labels(canon):
    for p in canon.split(','):
        if p.startswith('le='):
            v = p[3:].strip('"').strip("'")
            return float('inf') if v == '+Inf' else float(v)
    return None
```

`aggregate()` folds buckets the same way gauges fold: sum the count for a
given `le` across the label split, then sort with `+Inf` last:

```python
pts = sorted(arr.items(), key=lambda p: (p[0] == float('inf'), p[0]))
```

The monitor's current panels use `_count`/`_sum` (Chapter 9's rates); the
bucket arrays are kept on the point so quantile estimates (p50/p95 of TTFT,
say) are a one-function change away.

## The logical-name layer

Nothing downstream of the parser ever sees `sglang:*`. Everything goes through
a logical name:

```python
LOGICAL = {
    'running':       ('sglang:num_running_reqs', 'gauge'),
    'kvAvail':       ('sglang:kv_available_tokens', 'gauge'),
    'itlC':          ('sglang:inter_token_latency_seconds_count', 'hist_c'),
    ...
}
```

From this table, `_rebuild_maps()` derives:

- `KIND` — actual metric name → kind (`gauge` / `counter` / `hist_c` /
  `hist_s`), which is the parser's whitelist, and
- `HIST_NAMES` — the histogram base names, so `<base>_bucket` lines are
  recognized even though the `_count`/`_sum` names are the ones configured.

`_make_point()` then reads values through a single indirection:

```python
def G(logical):
    return g.get(LOGICAL[logical][0])
```

This is the whole portability mechanism (Chapter 13): a different engine is a
different *table*, not a different *program*. It also means that when SGLang
renames a metric in a release, the fix is one line in one dict.

`load_metrics_override(path)` merges a JSON file of
`{"logical": "actual_name"}` into `LOGICAL` — unknown logical names are
warned and ignored, and only the names you list are changed.

## Counters → window rates

A point is not just the latest gauges; it's the *change* since the last poll.
Three helpers do it, and every one of them is defensive by design:

```python
dt = now - prev_ts        # measured, not assumed — a slow poll gets a wider window

def delta(logical):
    a, b = prev_c.get(LOGICAL[logical][0]), g.get(LOGICAL[logical][0])
    if a is None or b is None:
        return None
    d = b - a
    return d if d >= 0 else None     # counter reset (engine restart)

def rate(logical):
    d = delta(logical)
    return d / dt if d is not None else None

def hist_avg(c_logical, s_logical):
    ca, sa = delta(c_logical), delta(s_logical)
    if ca and ca > 0 and sa is not None:
        return sa / ca
    return None
```

Notes on the choices:

- **`dt` is measured from the timestamps of consecutive points**, not assumed
  to be the poll interval. If a poll takes 3 s because the engine is slow, the
  window is 3 s and the rate stays correct.
- **Negative counter deltas become `null`, not negative rates.** A counter
  going backwards means the engine (re)started; the window has no data, and the
  UI shows `—`. (Chapter 14, pitfall 9.)
- **`hist_avg` guards `count > 0`**: Δsum/Δcount is undefined when no events
  were observed in the window — and that happens a lot for ITL while the
  engine is idle.

And the two rates that carry the dashboard:

```python
'decodeRate':  rate('itlC'),        # ITL samples tick once per generated token
'promptTokRate': rate('promptTok'), # batched at completion — spikes are real
```

`decodeRate` is the engine's heartbeat (Chapter 6, Trap 1): every generated
token across every request adds exactly one `inter_token_latency` sample, so
its per-second delta *is* decode tokens/second. `promptTokRate` keeps the same
math even though its signal is spiky — because the spikiness is the data: a
prompt-token counter that jumps 3,400 in one window is a completed ~3,400-token
request (bubble ④), not a bug.

The point that results:

```python
return {
    'ts': now,
    'running': G('running'), 'queue': G('queue'),
    'kvUsed': G('kvUsed'), 'kvTotal': G('kvTotal'),
    'kvAvail': G('kvAvail'), 'kvEvict': G('kvEvict'),
    'usage': G('usage'), 'genThroughput': G('genThroughput'),
    'hitRate': G('hitRate'), 'retracted': G('retracted'),
    'decodeSeqLens': G('decodeSeqLens'),
    **win,   # dt, completions, avgE2E, ttftEvents, avgTTFT, avgITL, avgQueue,
             # decodeRate, promptTokRate, genTokRate, cachedRate, evictRate,
             # idleFrac, retractedDelta
}
```

## Invariants, as cheap tests

Because the parsing is hand-rolled, we hold it against invariants that *must*
hold, and check them by eye when anything looks wrong:

1. **KV partition identity**: `kvUsed + kvEvict + kvAvail == kvTotal` at every
   point. One poll, verified to the token. If this ever breaks, a parser bug
   is summing a label split it shouldn't (or the engine changed semantics).
2. **`running ≤ max_running`** from `/get_server_info`. Violation → rank
   misfold.
3. **Rank agreement**: with the fold in place, `max == any rank` for a gauge;
   if you see sawtooth on a gauge that should be smooth, the two axes are
   confused.
4. **Idle ⇒ zero rates**: when `running == 0` for a while, `decodeRate` and
   `promptTokRate` settle to 0. Non-zero idle rates mean stale-counter math.

These four checks have caught every aggregation bug this project has had —
cheaper than any unit test suite, because they run against the real engine.
