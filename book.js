/* Pipeline Bubbles — design book
   Tiny reader script: theme, progress bar, scroll-spy, heading anchors,
   keyboard chapter navigation, mobile sidebar, back-to-top. No deps. */
(function () {
  'use strict';

  /* ------------------------------------------------ theme toggle */
  var root = document.documentElement;
  var toggle = document.querySelector('.theme-toggle');
  function paintToggle() {
    if (!toggle) return;
    toggle.textContent = root.dataset.theme === 'dark' ? '☀' : '◐';
  }
  if (toggle) {
    toggle.addEventListener('click', function () {
      var t = root.dataset.theme === 'dark' ? 'light' : 'dark';
      root.dataset.theme = t;
      try { localStorage.setItem('pb-theme', t); } catch (e) {}
      paintToggle();
    });
  }
  paintToggle();

  /* ------------------------------------------------ progress + to-top */
  var bar = document.querySelector('.progress-bar');
  var toTop = document.querySelector('.to-top');
  function onScroll() {
    var h = document.documentElement;
    var max = h.scrollHeight - h.clientHeight;
    if (bar) bar.style.width = (max > 0 ? (h.scrollTop / max) * 100 : 0) + '%';
    if (toTop) toTop.classList.toggle('show', h.scrollTop > 650);
    spy();
  }
  if (toTop) toTop.addEventListener('click', function () {
    window.scrollTo({ top: 0, behavior: 'smooth' });
  });

  /* ------------------------------------------------ scroll-spy (mini TOC) */
  var links = Array.prototype.slice.call(document.querySelectorAll('.side-h2'));
  var heads = links.map(function (a) {
    return document.getElementById(decodeURIComponent(a.getAttribute('href').slice(1)));
  }).filter(Boolean);
  function spy() {
    if (!heads.length) return;
    var cur = null;
    for (var i = 0; i < heads.length; i++) {
      if (heads[i].getBoundingClientRect().top < 132) cur = heads[i].id;
    }
    links.forEach(function (a) { a.classList.remove('active'); });
    if (cur) {
      var el = document.querySelector('.side-h2[href="#' + CSS.escape(cur) + '"]');
      if (el) el.classList.add('active');
    }
  }

  var ticking = false;
  window.addEventListener('scroll', function () {
    if (!ticking) {
      ticking = true;
      requestAnimationFrame(function () { onScroll(); ticking = false; });
    }
  }, { passive: true });
  onScroll();

  /* ------------------------------------------------ mobile sidebar */
  var navBtn = document.querySelector('.nav-toggle');
  var side = document.getElementById('sidebar');
  if (navBtn && side) {
    navBtn.addEventListener('click', function () {
      var open = side.classList.toggle('open');
      navBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
    });
    side.querySelectorAll('a').forEach(function (a) {
      a.addEventListener('click', function () { side.classList.remove('open'); });
    });
    window.addEventListener('resize', function () {
      if (window.innerWidth > 940) side.classList.remove('open');
    });
  }

  /* ------------------------------------------------ heading anchors */
  Array.prototype.slice.call(
    document.querySelectorAll('article h2[id], article h3[id]')
  ).forEach(function (h) {
    var a = document.createElement('a');
    a.className = 'h-anchor';
    a.href = '#' + h.id;
    a.textContent = '¶';
    a.setAttribute('aria-label', 'Link to this section');
    h.appendChild(a);
  });

  /* ------------------------------------------------ keyboard prev/next */
  var prev = document.querySelector('a.pager-prev');
  var next = document.querySelector('a.pager-next');
  window.addEventListener('keydown', function (e) {
    if (e.altKey || e.metaKey || e.ctrlKey) return;
    var t = e.target;
    if (t && /INPUT|TEXTAREA|SELECT/.test(t.tagName)) return;
    if (e.key === 'ArrowLeft' && prev) location.href = prev.href;
    if (e.key === 'ArrowRight' && next) location.href = next.href;
  });
})();
