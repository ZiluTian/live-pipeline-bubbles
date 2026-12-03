#!/usr/bin/env python3
"""Build the Pipeline Bubbles design book into a static site.

Reads  book/00-contents.md + book/NN-*.md  and writes a self-contained
static site (HTML + one CSS + one small JS + favicon + demo gif):

    <out>/index.html
    <out>/ch/NN-slug.html
    <out>/sim.html, sim.css, sim.js   (the interactive scheduler simulator)
    <out>/pool.html, pool.css, pool.js (the device-pool simulator, after LLMServingSim 2.0)
    <out>/style.css, book.js, favicon.svg, assets/demo.gif

Usage:
    py book\\build_site.py --src book --out <dir> [--assets <repo-assets-dir>]

Dependencies:  pip install markdown pygments
All links inside the book are rewritten:
    ../server.py   ->  <repo>/blob/main/server.py
    NN-*.md        ->  ch/NN-*.html
Nothing else needs a build; the output is pure static files, ready for
GitHub Pages (push it as the root of the gh-pages branch).
"""
import argparse
import html as _html
import math
import os
import re
import sys

try:
    import markdown
    from pygments import highlight
    from pygments.formatters import HtmlFormatter
    from pygments.lexers import get_lexer_by_name
    from pygments.util import ClassNotFound
except ImportError:
    sys.exit('need `pip install markdown pygments`')

REPO = 'https://github.com/ZiluTian/live-pipeline-bubbles'

# (part, slug, title, blurb) — blurb is the "short version" from 00-contents,
# lightly trimmed for the cards. part is the PARTS key for sidebar grouping.
PARTS = [
    ('I',   'The scheduler', 'How an LLM engine orders its work — passes, pools, queues, gates.'),
    ('II',  'The instrument', 'Building the monitor that shows the scheduler pass by pass.'),
    ('III', 'The picture',    'The dashboard, the portability contract, and the scars.'),
]

CHAPTERS = [
    # ---- Part I: the scheduler -------------------------------------------
    ('I', 1,  '01-two-phases',             'Prefill and decode',
     'The two phases of a request, priced in FLOPs and bytes: the roofline equations behind compute-bound prefill and bandwidth-bound decode, the tensor shapes a batched pass presents to the model, and the asymmetry the whole scheduler exists to manage.'),
    ('I', 2,  '02-continuous-batching',    'Continuous batching &amp; the pass',
     'Iteration-level scheduling, the scheduler\'s loop, "prefill first", the mixed-pass flag, the slot cap, who waits in ①, a pass-by-pass trace, an interactive simulator, and why 2 GPUs serve 4 requests.'),
    ('I', 3,  '03-kv-cache',               'The KV cache',
     'The fixed pool, its three-way partition, the <code>token_usage</code> trap, and the radix tree that turns yesterday\'s requests into today\'s free prefill.'),
    ('I', 4,  '04-chunked-prefill-retraction', 'Chunked prefill &amp; retraction',
     'The chunk as a pass budget, the three admission gates, what happens when decode runs out of KV, and why retracted requests never re-enter the cache.'),
    ('I', 5,  '05-blind-spots',            'What the scheduler can\'t see',
     'The per-request gap, agent-loop tool waits, the boundary of TTFT/ITL/E2E, and why "idle" means two different things on shared engines.'),
    ('I', 6,  '06-reading-the-scheduler',  'Reading the scheduler',
     'Gauges vs counters vs histograms, TP-rank duplication, label splits, tick semantics, and how each scheduling decision shows up in a metric.'),
    # ---- Part II: the instrument -----------------------------------------
    ('II', 7,  '07-design-decisions',       'Design decisions',
     'Why a local poller + <code>ThreadingHTTPServer</code>, why stdlib-only, the measured-vs-inferred line, and the probe strategy.'),
    ('II', 8,  '08-architecture',          'Architecture',
     'The <code>LiveMonitor</code> class, the thread model, the lock, data flow, the snapshot, the HTTP handler, and record &amp; replay.'),
    ('II', 9,  '09-metric-aggregation',    'Metric aggregation',
     'Parsing Prometheus text, collapsing rank-duplicates, summing label splits, histogram buckets, counter deltas with reset detection.'),
    ('II', 10, '10-bubble-detection',      'Bubble detection',
     'The ①–⑥ rules, the thresholds, and why ③ is inferred.'),
    ('II', 11, '11-probe-layer',           'The probe layer',
     'Why probes exist, SSE streaming, reasoning models, the TTFT/ITL/E2E math, caps, and the live tail.'),
    # ---- Part III: the picture -------------------------------------------
    ('III', 12, '12-the-dashboard',        'The dashboard',
     'The four canvas panels, chips, bubble strip, probe table + tail, the replay transport, the walkthrough card, and the drawing choices.'),
    ('III', 13, '13-portability',          'Portability',
     'Pointing it at another model/host, the logical-signal contract, the <code>--metrics</code> mapping, and graceful degradation.'),
    ('III', 14, '14-pitfalls-and-lessons', 'Pitfalls &amp; lessons',
     'Every bug that mattered — including a <code>deque</code> that doesn\'t slice — and the design choice each one forced.'),
]

# ---------------------------------------------------------------- markdown --

def slugify(value):
    s = re.sub(r'[^\w\u00c0-\uffff -]+', '', value.strip().lower())
    return re.sub(r'[\s-]+', '-', s).strip('-')


CODE = re.compile(r'<pre><code(?: class="language-([\w+.-]+)")?>(.*?)</code></pre>',
                  re.S)

LEXER_ALIASES = {'jsonc': 'json', 'js': 'javascript', 'sh': 'bash', 'shell': 'bash'}


def render_code(m):
    lang = (m.group(1) or '').lower()
    raw = _html.unescape(m.group(2))
    label = lang if lang else 'text'
    try:
        lex = get_lexer_by_name(LEXER_ALIASES.get(lang, lang))
        body = highlight(raw, lex, HtmlFormatter(nowrap=False))
    except ClassNotFound:
        body = _html.escape(raw)
    return ('<div class="codecard"><div class="codecard-bar">'
            '<span class="codecard-dots"><i></i><i></i><i></i></span>'
            '<span class="codecard-lang">' + _html.escape(label) + '</span></div>'
            '<pre>' + body + '</pre></div>')


def rewrite_links(src):
    """Rewrite relative links in Markdown *source* (so code blocks can't
    shadow them): ../x -> GitHub blob, NN-slug.md -> ch/NN-slug.html.
    ../sim.html and ../pool.html are the site's own simulator pages
    (siblings of ch/), not repo files — they must stay site-relative."""
    src = re.sub(r'\]\((\.\./[\w./-]+)\)',
                 lambda m: m.group(0) if m.group(1) in ('../sim.html', '../pool.html')
                 else '](' + REPO + '/blob/main/' + m.group(1)[3:] + ')', src)
    src = re.sub(r'\]\((\d\d-[\w-]+\.md)\)',
                 lambda m: '](ch/' + m.group(1)[:-3] + '.html)', src)
    return src


def md_to_body(md_text):
    md = markdown.Markdown(extensions=['tables', 'fenced_code', 'sane_lists'])
    md_text = rewrite_links(md_text)
    md_text = re.sub(r'^```jsonc', '```json', md_text, flags=re.M)
    out = md.convert(md_text)
    out = CODE.sub(render_code, out)
    out = re.sub(r'<table>', '<div class="table-scroll"><table>', out)
    out = re.sub(r'</table>', '</table></div>', out)
    # external links open in a new tab (code blocks carry no href= attributes)
    out = re.sub(r'href="(https?://[^"]+)"',
                 r'href="\1" target="_blank" rel="noopener"', out)
    # heading ids (same slugify as the sidebar)
    out = re.sub(r'<h([23])([^>]*)>',
                 lambda m: '<h%s id=""%s>' % (m.group(1), m.group(2)), out)
    def fill(m):
        inner = re.sub(r'<[^>]+>', '', m.group(2))
        return '<h%s id="%s">%s</h%s>' % (m.group(1), slugify(inner), m.group(2), m.group(1))
    out = re.sub(r'<h([23]) id="">(.*?)</h\1>', fill, out, flags=re.S)
    # the chapter file's own leading H1 duplicates the template title: drop it
    out = re.sub(r'^\s*<h1>.*?</h1>\s*', '', out, count=1, flags=re.S)
    return out


def h2_list(md_text):
    return re.findall(r'^##\s+(.+)$', md_text, re.M)


def read_time(md_text):
    return max(1, round(len(md_text.split()) / 200.0))


# ---------------------------------------------------------------- templates --

FONT_LINK = ('https://fonts.googleapis.com/css2?'
             'family=Inter:wght@400;500;600;700&'
             'family=Source+Serif+4:ital,opsz,wght@0,8..60,400;0,8..60,600;0,8..60,700;1,8..60,400;1,8..60,600&'
             'family=JetBrains+Mono:wght@400;500;600&display=swap')

THEME_BOOT = ('<script>(function(){try{var t=localStorage.getItem("pb-theme");'
              'if(!t)t=matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light";'
              'document.documentElement.dataset.theme=t}catch(e){document.documentElement.dataset.theme="light"}})()</script>')


def head(title, desc, css_root='..'):
    return f'''<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{title}</title>
<meta name="description" content="{desc}">
<link rel="icon" href="{css_root}/favicon.svg" type="image/svg+xml">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="{FONT_LINK}">
{THEME_BOOT}
<link rel="stylesheet" href="{css_root}/style.css">
<script src="{css_root}/book.js" defer></script>
</head>
'''


def sidebar(current_slug, minitoc):
    items = []
    for part_id, part_label, _ in PARTS:
        items.append(f'<div class="side-label side-part">Part {part_id} — {_html.escape(part_label)}</div>')
        for part, num, slug, title, _ in CHAPTERS:
            if part != part_id:
                continue
            cls = 'side-ch' + (' active' if slug == current_slug else '')
            items.append(f'<a class="{cls}" href="{slug}.html">'
                         f'<span class="side-num">{num:02d}</span>'
                         f'<span class="side-title">{title.replace("&amp;", "&")}</span></a>')
    mini = ''.join(
        f'<a class="side-h2" href="#{slugify(t)}">{_html.escape(t)}</a>' for t in minitoc)
    return f'''<aside class="sidebar" id="sidebar">
<nav class="chapters" aria-label="Chapters">
{''.join(items)}
</nav>
{('<nav aria-label="On this page"><div class="side-label">On this page</div>' + mini + '</nav>') if mini else ''}
</aside>'''


def pager(cur):
    prev = CHAPTERS[cur - 1] if cur > 0 else None
    nxt = CHAPTERS[cur + 1] if cur < len(CHAPTERS) - 1 else None
    def card(c, cls, side):
        if c is None:
            href = '../index.html' + ('' if side == 'prev' else '#contents')
            small = 'Contents'
            big = 'Start over' if side == 'prev' else 'See the contents'
        else:
            href, small, big = f'{c[2]}.html', f'{side.upper()} · chapter {c[1]:02d}', c[3]
        return (f'<a class="pager-card {cls}" href="{href}"><span>{small}</span>'
                f'<strong>{big.replace("&amp;", "&")}</strong></a>')
    return '<nav class="pager">' + card(prev, 'pager-prev', 'prev') + card(nxt, 'pager-next', 'next') + '</nav>'


def plain(s):
    """blurb/title -> safe attribute text (strip markup, fix &amp;)."""
    return _html.escape(re.sub(r'<[^>]+>', '', s).replace('&amp;', '&'))


def build_chapter(part, num, slug, title, blurb, md_text):
    part_label = dict((p[0], p[1]) for p in PARTS)[part]
    body = md_to_body(md_text)
    # drop cap on the first body paragraph (not on the blurb lead-in)
    if body.lstrip().startswith('<p>'):
        body = body.replace('<p>', '<p class="dropcap">', 1)
    minitoc = h2_list(md_text)
    minutes = read_time(md_text)
    doc = head(f'{num:02d} · {title} — Pipeline Bubbles', plain(blurb))
    doc += f'''<body data-ch="{num:02d}">
<div class="progress" aria-hidden="true"><div class="progress-bar"></div></div>
<header class="topbar">
  <button class="nav-toggle" aria-label="Menu" aria-expanded="false">☰</button>
  <a class="topbar-brand" href="../index.html">Pipeline&nbsp;Bubbles<span class="brand-bub"><i class="bb1"></i><i class="bb2"></i><i class="bb3"></i></span></a>
  <div class="topbar-right">
    <a href="../index.html#contents">Contents</a>
    <button class="theme-toggle" aria-label="Toggle color theme">◐</button>
  </div>
</header>
<div class="layout">
{sidebar(slug, minitoc)}
<main class="content">
<article>
  <div class="chapter-eyebrow">Part {part} · Chapter {num:02d} · {minutes} min read</div>
  <h1>{title}</h1>
  <p class="chapter-blurb">{blurb}</p>
  {body}
</article>
{pager(num - 1)}
</main>
</div>
<footer class="site-footer">
  <span>Pipeline Bubbles — design &amp; implementation</span>
  <span><a href="{REPO}">source</a> · <a href="../index.html#honesty">a note on honesty</a> · <a href="../index.html#contents">contents</a></span>
</footer>
<button class="to-top" aria-label="Back to top">↑</button>
</body>
</html>
'''
    return doc


def build_index(front_md):
    """front_md = book/00-contents.md raw text."""
    tagline_m = re.search(r'\n\*(.+?)\*\n', front_md, re.S)
    tagline = re.sub(r'\s+', ' ', tagline_m.group(1)).strip() if tagline_m else ''

    def section(name):
        m = re.search(r'^##\s+' + re.escape(name) + r'\s*$(.*?)(?=^##\s|\Z)',
                      front_md, re.S | re.M)
        return md_to_body(m.group(1).strip()) if m else ''

    who = section('Who this is for')
    how = section('How to read it')
    honesty = section('A note on honesty')

    toc = []
    for part_id, part_label, part_desc in PARTS:
        cards = []
        for part, num, slug, title, blurb in CHAPTERS:
            if part != part_id:
                continue
            cards.append(f'''<a class="toc-card" href="ch/{slug}.html">
  <span class="toc-num">{num:02d}</span>
  <span class="toc-title">{title}</span>
  <span class="toc-blurb">{blurb}</span>
</a>''')
        toc.append(f'''<div class="toc-part">
  <span class="toc-part-num">Part {part_id}</span>
  <span class="toc-part-title">{_html.escape(part_label)}</span>
  <span class="toc-part-desc">{_html.escape(part_desc)}</span>
</div>
{chr(10).join(cards)}
</div>''')
    toc_blocks = chr(10).join(toc)

    total_min = 0  # filled in after chapters are read
    # css_root='.' — the index sits at the site root, so assets are beside it.
    # ('..' would escape the subpath when the site is served from
    # /<repo>/, e.g. GitHub Pages.)
    doc = head('Pipeline Bubbles — Design & Implementation',
               'How an LLM inference engine schedules its work — prefill, decode, the KV cache, '
               'retraction — and the ~1,100-line monitor built to show it, pass by pass.',
               css_root='.')
    doc += f'''<body>
<div class="progress" aria-hidden="true"><div class="progress-bar"></div></div>
<header class="topbar">
  <a class="topbar-brand" href="index.html">Pipeline&nbsp;Bubbles<span class="brand-bub"><i class="bb1"></i><i class="bb2"></i><i class="bb3"></i></span></a>
  <div class="topbar-right">
    <a href="#contents">Contents</a>
    <a href="{REPO}">Source</a>
    <button class="theme-toggle" aria-label="Toggle color theme">◐</button>
  </div>
</header>
<section class="hero">
  <div class="hero-bubbles" aria-hidden="true"><i class="bub b1"></i><i class="bub b2"></i><i class="bub b3"></i></div>
  <div class="hero-inner">
    <div class="hero-eyebrow">A design &amp; implementation book</div>
    <h1>Pipeline&nbsp;Bubbles</h1>
    <p class="hero-tag">{tagline}</p>
    <div class="hero-stats" id="heroStats"></div>
    <div class="hero-cta">
      <a class="btn solid" href="ch/01-two-phases.html">Start reading <span>→</span></a>
      <a class="btn ghost" href="sim.html">Try the simulator <span>→</span></a>
      <a class="btn ghost" href="pool.html">Explore the device pool <span>→</span></a>
      <a class="btn ghost" href="#intro">Who this is for ↓</a>
    </div>
  </div>
</section>
<section class="intro" id="intro">
<h2>Who this is for</h2>
{who}
<h2>How to read it</h2>
{how}
</section>
<section class="toc-section" id="contents">
  <h2 class="sec-title">Contents</h2>
  <div class="toc-groups">
{toc_blocks}
  </div>
</section>
<section class="intro" id="honesty">
<h2>A note on honesty</h2>
{honesty}
</section>
<footer class="site-footer">
  <span>Pipeline Bubbles — design &amp; implementation</span>
  <span><a href="{REPO}">source</a> · one 1,100-line Python file, zero dependencies</span>
</footer>
</body>
</html>
'''
    return doc, total_min


# --------------------------------------------------------------------- main --

def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument('--src', default=os.path.join(os.path.dirname(__file__)))
    ap.add_argument('--out', required=True)
    ap.add_argument('--assets', default=None,
                    help='repo assets dir containing demo.gif (copied to out/assets/)')
    a = ap.parse_args()

    site = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'site')
    os.makedirs(a.out, exist_ok=True)
    for f in ('style.css', 'book.js', 'favicon.svg',
              'sim.html', 'sim.css', 'sim.js',
              'pool.html', 'pool.css', 'pool.js'):
        with open(os.path.join(site, f), 'rb') as src, \
                open(os.path.join(a.out, f), 'wb') as dst:
            dst.write(src.read())

    front = open(os.path.join(a.src, '00-contents.md'), encoding='utf-8').read()
    index_html, _ = build_index(front)
    open(os.path.join(a.out, 'index.html'), 'w', encoding='utf-8').write(index_html)

    chdir = os.path.join(a.out, 'ch')
    if os.path.isdir(chdir):
        import shutil
        shutil.rmtree(chdir)
    os.makedirs(chdir, exist_ok=True)
    total_min = 0
    for part, num, slug, title, blurb in CHAPTERS:
        md_text = open(os.path.join(a.src, f'{slug}.md'), encoding='utf-8').read()
        html_doc = build_chapter(part, num, slug, title, blurb, md_text)
        open(os.path.join(chdir, f'{slug}.html'), 'w', encoding='utf-8').write(html_doc)
        total_min += read_time(md_text)

    # hero stats line
    stats = (f'{len(CHAPTERS)} chapters · ~{total_min} min read · '
             f'one 1,100-line Python file · zero dependencies')
    index_html = index_html.replace('<div class="hero-stats" id="heroStats"></div>',
                                    f'<div class="hero-stats">{stats}</div>')
    open(os.path.join(a.out, 'index.html'), 'w', encoding='utf-8').write(index_html)

    if a.assets and os.path.exists(os.path.join(a.assets, 'demo.gif')):
        os.makedirs(os.path.join(a.out, 'assets'), exist_ok=True)
        import shutil
        shutil.copy(os.path.join(a.assets, 'demo.gif'),
                    os.path.join(a.out, 'assets', 'demo.gif'))
    print('built %s  (%d chapters, ~%d min read)' % (a.out, len(CHAPTERS), total_min))


if __name__ == '__main__':
    main()
