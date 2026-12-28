/*
 * Widget core: tiny DOM helpers, shared controls and the mount registry.
 * No dependencies. Styling lives in assets/css/widgets.css.
 *
 *   Widgets.register('topic-thing', function (root, cfg, W) { ... });
 *
 * mounts on every <div class="w-widget" data-widget="topic-thing">. `cfg` is the parsed
 * <script type="application/json"> child if there is one (the widget.html include writes it
 * from _data/widgets/*.yml or an inline capture), otherwise {}.
 */
(function () {
  'use strict';

  var W = window.Widgets = window.Widgets || {};
  var registry = {};

  /* ---------- DOM helpers ---------- */

  W.h = function (tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = text;
    return e;
  };

  W.append = function (parent, kids) {
    kids.forEach(function (k) { if (k) parent.appendChild(k); });
    return parent;
  };

  W.hex = function (v, digits) {
    if (typeof v !== 'number') return String(v);
    return '0x' + (v >>> 0).toString(16).padStart(digits || 8, '0');
  };

  /* small numbers in decimal, address-looking ones in hex */
  W.fmt = function (v) {
    if (typeof v !== 'number') return String(v);
    return v > 0xffff ? W.hex(v) : String(v);
  };

  W.button = function (label, onClick) {
    var b = W.h('button', 'w-btn', label);
    b.type = 'button';
    b.addEventListener('click', onClick);
    return b;
  };

  /* ---------- shared controls ---------- */

  /*
   * Tab strip. items: { key: label, ... } or [[key, label], ...].
   * Returns { el, set(key) }. onPick(key) fires on click.
   */
  W.tabs = function (items, onPick) {
    var el = W.h('div', 'w-bar');
    var pairs = Array.isArray(items) ? items : Object.keys(items).map(function (k) { return [k, items[k]]; });
    pairs.forEach(function (p) {
      var b = W.button(p[1], function () { api.set(p[0]); onPick(p[0]); });
      b.dataset.key = p[0];
      el.appendChild(b);
    });
    var api = {
      el: el,
      set: function (key) {
        Array.prototype.forEach.call(el.children, function (b) { b.classList.toggle('is-on', b.dataset.key === key); });
      }
    };
    return api;
  };

  /*
   * Step / Back / Play / Reset controller over an index 0..last.
   *   o.last      number or function returning the last index (can change per tab)
   *   o.render    function (i) that draws frame i. Keep it pure so Back works
   *   o.interval  autoplay period in ms (default 1300)
   *   o.back      show a Back button        o.reset  show a Reset button
   * Step on the last frame wraps to 0 ("Again"), autoplay stops on the last frame.
   * Returns { el, go(i), reset(), stop(), index() }.
   */
  W.stepper = function (o) {
    var i = 0;
    var timer = null;
    var el = W.h('div', 'w-bar');
    var backBtn = o.back ? W.button('\u25C0 Back', function () { stop(); if (i > 0) go(i - 1); }) : null;
    var stepBtn = W.button('Step \u25B6', next);
    var playBtn = W.button('Play', play);
    var resetBtn = o.reset ? W.button('Reset', reset) : null;
    W.append(el, [backBtn, stepBtn, playBtn, resetBtn]);

    function last() { return typeof o.last === 'function' ? o.last() : o.last; }

    function go(n) {
      i = n;
      o.render(i);
      stepBtn.textContent = i >= last() ? 'Again \u21BB' : 'Step \u25B6';
      if (backBtn) backBtn.disabled = i === 0;
    }

    function next() {
      if (i >= last()) { stop(); go(0); return; }
      go(i + 1);
      if (timer && i >= last()) stop();
    }

    function play() {
      if (timer) { stop(); return; }
      if (i >= last()) go(0);
      playBtn.textContent = 'Pause';
      timer = setInterval(next, o.interval || 1300);
    }

    function stop() {
      if (timer) clearInterval(timer);
      timer = null;
      playBtn.textContent = 'Play';
    }

    function reset() { stop(); go(0); }

    return { el: el, go: go, reset: reset, stop: stop, index: function () { return i; } };
  };

  /*
   * Key/value grid (registers, CPU state). rows: [[key, value, 'is-src'|'is-dst'|'is-changed'|''], ...]
   */
  W.kv = function (el, rows) {
    el.textContent = '';
    rows.forEach(function (r) {
      var row = W.h('div', 'w-kv-row' + (r[2] ? ' ' + r[2] : ''));
      row.appendChild(W.h('span', null, r[0]));
      row.appendChild(W.h('span', null, r[1]));
      el.appendChild(row);
    });
    return el;
  };

  /*
   * Code listing with per-row state (a program counter walking through code).
   * rows: [[addr, text, 'is-now'|'is-next'|'is-dim'|'', note], ...]. addr and note are optional.
   */
  W.listing = function (el, rows) {
    el.textContent = '';
    el.classList.add('w-code');
    rows.forEach(function (r) {
      var row = W.h('div', 'w-code-row' + (r[2] ? ' ' + r[2] : ''));
      row.appendChild(W.h('span', 'w-code-addr', r[0] || ''));
      row.appendChild(W.h('span', 'w-code-text', r[1]));
      row.appendChild(W.h('span', 'w-code-note', r[3] || ''));
      el.appendChild(row);
    });
    return el;
  };

  /* ---------- registry ---------- */

  function config(el) {
    var s = el.querySelector('script[type="application/json"]');
    return s ? JSON.parse(s.textContent) : {};
  }

  W.mountAll = function () {
    Array.prototype.forEach.call(document.querySelectorAll('.w-widget[data-widget]'), function (el) {
      var name = el.dataset.widget;
      var fn = registry[name];
      if (el.dataset.wMounted || !fn) return;
      el.dataset.wMounted = '1';
      try {
        var cfg = config(el);
        el.textContent = '';
        fn(el, cfg, W);
      } catch (e) {
        el.textContent = '';
        el.appendChild(W.h('p', 'w-noscript', 'This widget failed to load (' + name + ').'));
        if (window.console) console.error('widget ' + name, e);
      }
    });
  };

  W.register = function (name, fn) {
    registry[name] = fn;
    if (document.readyState !== 'loading') W.mountAll();
  };

  /* ---------- built-in generic widgets ---------- */

  /*
   * timeline: swim lanes + a moving dot + a state table, driven entirely by config.
   * cfg = {
   *   lanes: [{ id, label }],
   *   steps: [{ lane, tag, text, state: { key: "value" }, changed: [key] }],
   *   interval: 1800, kvMin: "15rem"
   * }
   */
  W.register('timeline', function (root, cfg) {
    var steps = cfg.steps || [];
    var n = steps.length;
    var lanes = W.h('div', 'w-lanes');
    var tracks = {};
    (cfg.lanes || []).forEach(function (l) {
      var row = W.h('div', 'w-lane');
      row.appendChild(W.h('div', 'w-lane-label', l.label));
      tracks[l.id] = row.appendChild(W.h('div', 'w-track'));
      lanes.appendChild(row);
    });
    var text = W.h('p', 'w-note');
    var table = W.h('div', 'w-kv');
    if (cfg.kvMin) table.style.setProperty('--kv-min', cfg.kvMin);

    var ctl = W.stepper({ last: n - 1, back: true, interval: cfg.interval || 1800, render: render });
    W.append(root, [lanes, ctl.el, text, table]);

    function render(i) {
      var st = steps[i];
      Object.keys(tracks).forEach(function (k) { tracks[k].textContent = ''; });
      steps.forEach(function (s, j) {
        var dot = W.h('span', 'w-dot ' + (j < i ? 'is-past' : j === i ? 'is-now' : 'is-future'));
        dot.style.left = (4 + j * (92 / Math.max(n - 1, 1))) + '%';
        dot.title = s.tag || '';
        tracks[s.lane].appendChild(dot);
        if (j === i && s.tag) {
          var tag = W.h('span', 'w-dot-tag', s.tag);
          tag.style.left = dot.style.left;
          tracks[s.lane].appendChild(tag);
        }
      });
      text.textContent = (i + 1) + '/' + n + ': ' + (st.text || '');
      var changed = st.changed || [];
      W.kv(table, Object.keys(st.state || {}).map(function (k) {
        return [k, String(st.state[k]), changed.indexOf(k) >= 0 ? 'is-changed' : ''];
      }));
    }

    ctl.go(0);
  });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', W.mountAll);
  } else {
    W.mountAll();
  }
})();
