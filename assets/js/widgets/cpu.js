/*
 * Generic CPU widgets. Needs core.js (window.Widgets) and assets/css/widgets.css.
 *   cpu-mca  llvm-mca -timeline output for the same code on several cores, cycle by cycle.
 *            Config comes from _data/widgets/<name>.yml: cores[] with key, cpu, label,
 *            cycles and rows, where rows are the timeline lines exactly as llvm-mca
 *            printed them. Nothing is simulated here, it only replays those strings.
 */
(function (W) {
  'use strict';

  var h = W.h;

  /* llvm-mca timeline letters -> highlight class and what they mean */
  var MARK = {
    'D': ['w-hl w-hl-blue', 'dispatched'],
    '=': ['w-hl w-hl-amber', 'dispatched, waiting to execute'],
    'e': ['w-hl w-hl-green', 'executing'],
    'E': ['w-hl w-hl-green', 'done executing'],
    '-': ['w-hl w-hl-purple', 'done, waiting to retire in order'],
    'R': ['w-hl w-hl-purple', 'retired']
  };

  /* "[0,3]     DeeeE-----------R   mul x5, x5, x6" -> { cells: "DeeeE---...R", asm: "mul x5, x5, x6" } */
  function parseRow(line, cycles) {
    var start = line.indexOf(']') + 6;
    return { cells: line.substr(start, cycles), asm: line.substr(start + cycles).trim() };
  }

  W.register('cpu-mca', function (root, cfg) {
    var cores = (cfg.cores || []).map(function (c) {
      return { key: c.key, label: c.label, cpu: c.cpu, kind: c.kind, cycles: c.cycles,
        rows: c.rows.map(function (r) { return parseRow(r, c.cycles); }) };
    });
    var width = Math.max.apply(null, cores.map(function (c) { return c.cycles; }));
    var core = cores[0];
    var tabs = W.tabs(cores.map(function (c) { return [c.key, c.label]; }), function (k) {
      core = cores.filter(function (c) { return c.key === k; })[0];
      ctl.reset();
    });
    var wrap = h('div', 'w-table-wrap');
    var note = h('p', 'w-note');
    var stats = h('div', 'w-kv');
    stats.style.setProperty('--kv-min', '9rem');
    var legend = h('p', 'w-legend');
    Object.keys(MARK).forEach(function (k) {
      legend.appendChild(h('code', MARK[k][0], k));
      legend.appendChild(document.createTextNode(' ' + MARK[k][1] + '  '));
    });
    var ctl = W.stepper({ last: width, back: true, reset: true, interval: 650, render: render });
    W.append(root, [tabs.el, wrap, ctl.el, note, stats, legend]);

    function at(r, c) { return c < r.cells.length ? r.cells.charAt(c) : ' '; }

    function render(i) {
      tabs.set(core.key);
      var table = h('table', 'w-compact w-tight');
      var head = table.appendChild(h('thead')).appendChild(h('tr'));
      head.appendChild(h('th', null, 'cycle'));
      for (var c = 0; c < width; c++) {
        var th = head.appendChild(h('th', 'w-nowrap'));
        if (c === i - 1) th.appendChild(h('span', 'w-hl w-hl-purple', String(c)));
        else th.textContent = String(c);
      }
      var body = table.appendChild(h('tbody'));
      core.rows.forEach(function (r) {
        var tr = body.appendChild(h('tr'));
        tr.appendChild(h('th', 'w-nowrap', r.asm));
        for (var c2 = 0; c2 < width; c2++) {
          var td = tr.appendChild(h('td', 'w-nowrap'));
          var ch = at(r, c2);
          if (c2 >= i || !MARK[ch]) continue;
          td.appendChild(h('code', MARK[ch][0], ch));
        }
      });
      wrap.textContent = '';
      wrap.appendChild(table);

      if (!i) {
        note.textContent = 'Same 8 instructions, ' + cores.map(function (x) { return x.cpu; }).join(' vs ') +
          '. Each column is one cycle (llvm-mca counts from 0), each row one instruction in program order.';
      } else if (i - 1 >= core.cycles) {
        note.textContent = core.cpu + ' finished in ' + core.cycles + ' cycles.';
      } else {
        var busy = [], wait = [];
        core.rows.forEach(function (r) {
          var ch = at(r, i - 1);
          if (ch === 'e' || ch === 'E') busy.push(r.asm);
          if (ch === '=') wait.push(r.asm);
        });
        note.textContent = 'cycle ' + (i - 1) + ': executing ' + (busy.join(', ') || 'nothing') +
          (wait.length ? '. Waiting: ' + wait.join(', ') : '') + '.';
      }
      var done = 0;
      core.rows.forEach(function (r) { if (r.cells.slice(0, i).indexOf('E') >= 0) done++; });
      W.kv(stats, [['cycle', i ? String(i - 1) : '\u2026'], ['executed', done + '/' + core.rows.length],
        ['total cycles', String(core.cycles), i - 1 >= core.cycles - 1 ? 'is-dst' : '']]);
    }

    ctl.go(0);
  });

})(window.Widgets);
