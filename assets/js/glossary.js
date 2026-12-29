/*
 * Hover glossary. Terms come from _data/glossary.yml, which _includes/metadata-hook.html
 * writes into <script id="gl-data">. The first time a term appears in a post (in prose,
 * or as the whole of an inline `code` span) it gets a dotted underline and a popover with
 * a one-line explanation and a "read more" link.
 *
 * Entries with an `asm:` list are instruction mnemonics. They also match a whole inline
 * `code` span, and inside code blocks tagged `{: .asm}` the first use of each one in the
 * block gets marked, so you can hover an instruction right in a listing.
 *
 * Opt a post out with `glossary: false` in its front matter.
 */
(function () {
  'use strict';

  var SKIP = 'pre, a, h1, h2, h3, h4, h5, h6, script, style, button, kbd, .gl, .w-widget, .gl-pop';

  function init() {
    var data = document.getElementById('gl-data');
    var root = document.querySelector('article .content');
    if (!data || !root) return;
    var entries;
    try { entries = JSON.parse(data.textContent); } catch (e) { return; }

    /* every spelling -> entry, longest spelling first so "hardware loop" beats "loop" */
    var byText = {};
    var words = [];
    var asmBy = {};
    var asmWords = [];
    Object.keys(entries).forEach(function (id) {
      var e = entries[id];
      e.id = id;
      if (e.match !== false) (e.match || [e.term]).forEach(function (m) {
        byText[m] = e;
        words.push(m);
      });
      (e.asm || []).forEach(function (m) {
        asmBy[m] = e;
        asmWords.push(m);
        if (!byText[m]) byText[m] = e;
      });
    });
    if (!words.length) return;
    words.sort(function (a, b) { return b.length - a.length; });
    var esc = function (s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); };
    var re = new RegExp('(^|[^\\w.-])(' + words.map(esc).join('|') + ')(?![\\w-])');

    var used = {};
    var targets = [];

    /* inline code that is exactly a term, e.g. `LC0` */
    root.querySelectorAll('code').forEach(function (c) {
      if (c.closest(SKIP)) return;
      var e = byText[c.textContent.trim()];
      if (e) targets.push({ node: c, entry: e, code: true });
    });

    /* prose */
    var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode: function (n) {
        var p = n.parentElement;
        if (!p || p.closest(SKIP) || p.closest('code')) return NodeFilter.FILTER_REJECT;
        return re.test(n.nodeValue) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
      }
    });
    for (var n = walker.nextNode(); n; n = walker.nextNode()) targets.push({ node: n, entry: null });

    /* keep document order so "first occurrence" means first on the page */
    targets.sort(function (a, b) {
      return a.node.compareDocumentPosition(b.node) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1;
    });

    targets.forEach(function (t) {
      if (t.code) {
        if (used[t.entry.id]) return;
        used[t.entry.id] = true;
        var w = mark(t.entry);
        t.node.parentNode.insertBefore(w, t.node);
        w.appendChild(t.node);
        return;
      }
      wrapText(t.node);
    });

    markListings();

    /* code blocks tagged {: .asm }: first use of each mnemonic per block */
    function markListings() {
      if (!asmWords.length) return;
      asmWords.sort(function (a, b) { return b.length - a.length; });
      var plain = asmWords.filter(function (w) { return /^\w/.test(w); });
      var other = asmWords.filter(function (w) { return !/^\w/.test(w); });
      var alts = [];
      /* a mnemonic can't follow a letter or a dot (labels like .Lft1_rte), ".new" and
         ":endloop0" can follow anything */
      if (plain.length) alts.push('(?<![\\w.])(?:' + plain.map(esc).join('|') + ')');
      if (other.length) alts.push('(?:' + other.map(esc).join('|') + ')');
      var asmRe = new RegExp('(?:' + alts.join('|') + ')(?!\\w)', 'g');

      root.querySelectorAll('.asm pre').forEach(function (pre) {
        var seen = {};
        var nodes = [];
        var tw = document.createTreeWalker(pre, NodeFilter.SHOW_TEXT);
        for (var t = tw.nextNode(); t; t = tw.nextNode()) nodes.push(t);
        nodes.forEach(function (node) {
          var hits = [];
          var m;
          /* leave comments alone, "and" in a comment is just English */
          var skip = [];
          var cre = /\/\*[\s\S]*?(\*\/|$)|\/\/.*/g;
          while ((m = cre.exec(node.nodeValue))) skip.push([m.index, m.index + m[0].length]);
          asmRe.lastIndex = 0;
          while ((m = asmRe.exec(node.nodeValue))) {
            var at = m.index;
            if (skip.some(function (r) { return at >= r[0] && at < r[1]; })) continue;
            var e = asmBy[m[0]];
            if (seen[e.id]) continue;
            seen[e.id] = true;
            hits.push([m.index, m[0].length, e]);
          }
          /* split from the back so earlier offsets stay valid */
          for (var i = hits.length - 1; i >= 0; i--) {
            var hit = node.splitText(hits[i][0]);
            hit.splitText(hits[i][1]);
            var w = mark(hits[i][2]);
            hit.parentNode.insertBefore(w, hit);
            w.appendChild(hit);
          }
        });
      });
    }

    /* wrap the first unused term in a text node, then keep scanning what's left of it */
    function wrapText(node) {
      var s = node.nodeValue;
      var m, offset = 0;
      var local = new RegExp(re.source, 'g');
      while ((m = local.exec(s))) {
        var e = byText[m[2]];
        if (used[e.id]) continue;
        used[e.id] = true;
        var start = m.index + m[1].length;
        var hit = node.splitText(start - offset);
        var rest = hit.splitText(m[2].length);
        var w = mark(e);
        hit.parentNode.insertBefore(w, hit);
        w.appendChild(hit);
        node = rest;
        offset = start + m[2].length;
      }
    }
  }

  function mark(e) {
    var w = document.createElement('span');
    w.className = 'gl';
    w.tabIndex = 0;
    w.dataset.gl = e.id;
    w._gl = e;
    return w;
  }

  /* ---------- popover ---------- */

  var pop, owner, showT, hideT;

  function build() {
    pop = document.createElement('div');
    pop.className = 'gl-pop';
    pop.id = 'gl-pop';
    pop.setAttribute('role', 'tooltip');
    pop.hidden = true;
    document.body.appendChild(pop);
    pop.addEventListener('pointerenter', function () { clearTimeout(hideT); });
    pop.addEventListener('pointerleave', function (ev) { if (ev.pointerType === 'mouse') hideSoon(); });
    pop.addEventListener('focusout', function (ev) {
      if (!pop.contains(ev.relatedTarget) && ev.relatedTarget !== owner) hideSoon();
    });
  }

  function show(el) {
    clearTimeout(hideT);
    if (!pop) build();
    var e = el._gl;
    pop.textContent = '';
    var head = pop.appendChild(document.createElement('div'));
    head.className = 'gl-term';
    head.textContent = e.term;
    if (e.expand) {
      var x = head.appendChild(document.createElement('span'));
      x.className = 'gl-expand';
      x.textContent = e.expand;
    }
    var p = pop.appendChild(document.createElement('p'));
    /* `backticks` in the YAML become inline code */
    e.short.split('`').forEach(function (part, i) {
      if (!part) return;
      if (i % 2) p.appendChild(document.createElement('code')).textContent = part;
      else p.appendChild(document.createTextNode(part));
    });
    /* no point linking to the page you're already on */
    var self = e.link && !/^https?:/.test(e.link) &&
      e.link.split('#')[0].replace(/\/$/, '') === location.pathname.replace(/\/$/, '');
    if (e.link && !self) {
      var a = pop.appendChild(document.createElement('a'));
      a.href = e.link;
      a.textContent = (e.more || 'Read more') + (/^https?:/.test(e.link) ? ' ↗' : ' →');
      if (/^https?:/.test(e.link)) { a.target = '_blank'; a.rel = 'noopener'; }
    }
    if (owner && owner !== el) owner.removeAttribute('aria-describedby');
    owner = el;
    el.setAttribute('aria-describedby', 'gl-pop');
    pop.hidden = false;
    place(el);
  }

  function place(el) {
    var rects = el.getClientRects();
    var r = rects[0] || el.getBoundingClientRect();
    var pw = pop.offsetWidth, ph = pop.offsetHeight, gap = 6;
    var left = Math.min(Math.max(8, r.left), document.documentElement.clientWidth - pw - 8);
    var top = r.bottom + gap;
    if (top + ph > window.innerHeight - 8 && r.top - gap - ph > 8) top = r.top - gap - ph;
    pop.style.left = (left + window.scrollX) + 'px';
    pop.style.top = (top + window.scrollY) + 'px';
  }

  function hide() {
    clearTimeout(showT);
    if (pop) pop.hidden = true;
    if (owner) owner.removeAttribute('aria-describedby');
    owner = null;
  }

  function hideSoon() { clearTimeout(hideT); hideT = setTimeout(hide, 180); }

  document.addEventListener('pointerover', function (ev) {
    if (ev.pointerType !== 'mouse') return;
    var el = ev.target.closest && ev.target.closest('.gl');
    if (!el) return;
    clearTimeout(hideT);
    clearTimeout(showT);
    showT = setTimeout(function () { show(el); }, 120);
  });
  document.addEventListener('pointerout', function (ev) {
    if (ev.pointerType !== 'mouse') return;
    var el = ev.target.closest && ev.target.closest('.gl');
    if (el && !el.contains(ev.relatedTarget)) { clearTimeout(showT); hideSoon(); }
  });
  /* touch and pen: tap toggles */
  document.addEventListener('click', function (ev) {
    var el = ev.target.closest && ev.target.closest('.gl');
    if (el) {
      if (owner === el && pop && !pop.hidden) hide(); else show(el);
      return;
    }
    if (pop && !pop.hidden && !pop.contains(ev.target)) hide();
  });
  document.addEventListener('focusin', function (ev) {
    var el = ev.target.closest && ev.target.closest('.gl');
    if (el) show(el);
  });
  document.addEventListener('focusout', function (ev) {
    var el = ev.target.closest && ev.target.closest('.gl');
    if (el && !(pop && pop.contains(ev.relatedTarget))) hideSoon();
  });
  document.addEventListener('keydown', function (ev) {
    if (ev.key === 'Escape' && pop && !pop.hidden) {
      var o = owner;
      hide();
      if (o) o.focus();
    }
  });
  window.addEventListener('resize', function () { if (owner && pop && !pop.hidden) place(owner); });

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
