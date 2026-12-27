/*
 * Hexagon widgets. Needs core.js (window.Widgets) and assets/css/widgets.css.
 *   hexagon-packet  read -> execute -> write back for one packet, incl. .new cases
 *   hexagon-slots   what fits in a packet, with real llvm-mc errors
 * The HVM syscall walk-through is the generic `timeline` widget fed from
 * _data/widgets/hvm-syscall.yml.
 */
(function (W) {
  'use strict';

  var h = W.h;
  var fmt = W.fmt;

  /* ------------------------------------------------------------------ */
  /* Packet stepper: read -> execute -> write                            */
  /* ------------------------------------------------------------------ */

  var PACKETS = {
    swap: {
      label: 'Swap',
      asm: '{ r2 = r3; r3 = r2 }',
      init: { r2: 5, r3: 9 },
      insns: [
        { asm: 'r2 = r3', src: ['r3'], dst: 'r2', op: function (v) { return v[0]; } },
        { asm: 'r3 = r2', src: ['r2'], dst: 'r3', op: function (v) { return v[0]; } }
      ],
      note: 'Every instruction reads the register file before anything is written back, ' +
        'so this swaps r2 and r3 with no temporary register.'
    },
    newval: {
      label: 'New-value store',
      asm: '{ r7 = add(r1, #1); memw(r6) = r7.new }',
      init: { r1: 41, r6: 0x1000, r7: 0, 'mem[0x1000]': 0 },
      insns: [
        { asm: 'r7 = add(r1, #1)', src: ['r1'], dst: 'r7', op: function (v) { return v[0] + 1; } },
        { asm: 'memw(r6) = r7.new', src: ['r6'], fwd: 0, fwdName: 'r7.new', dst: 'mem[0x1000]',
          op: function (v, f) { return f; } }
      ],
      note: 'r7.new is not read from the register file: it is forwarded from the producer ' +
        'in the same packet. This is one of the few places where a packet does not have ' +
        'pure parallel semantics.'
    },
    dotnew: {
      label: 'Dot-new predicate',
      asm: '{ p0 = cmp.eq(r5, #0); if (p0.new) r0 = #1 }',
      init: { r5: 0, p0: 0, r0: 7 },
      insns: [
        { asm: 'p0 = cmp.eq(r5, #0)', src: ['r5'], dst: 'p0', op: function (v) { return v[0] === 0 ? 1 : 0; } },
        { asm: 'if (p0.new) r0 = #1', src: [], pred: 0, predName: 'p0.new', dst: 'r0', op: function () { return 1; } }
      ],
      note: 'The compare and the instruction it guards sit in the same packet. With plain ' +
        'p0 (no .new) the conditional would see the old p0 = 0 and do nothing.'
    }
  };

  var PHASES = ['Ready', '1. Read sources', '2. Execute', '3. Write back'];

  /* run the packet's instructions with packet semantics, null = squashed */
  function execute(ex) {
    var vals = ex.insns.map(function (ins) { return ins.src.map(function (n) { return ex.init[n]; }); });
    var res = [];
    ex.insns.forEach(function (ins, i) {
      var f = ins.fwd !== undefined ? res[ins.fwd] : undefined;
      var go = ins.pred === undefined || res[ins.pred];
      res[i] = go ? ins.op(vals[i], f) : null;
    });
    var after = Object.assign({}, ex.init);
    ex.insns.forEach(function (ins, i) { if (res[i] !== null) after[ins.dst] = res[i]; });
    return { vals: vals, res: res, after: after };
  }

  /* same instructions run one at a time, for the comparison line */
  function runSequential(ex) {
    var s = Object.assign({}, ex.init);
    var res = [];
    ex.insns.forEach(function (ins, i) {
      var v = ins.src.map(function (n) { return s[n]; });
      var f = ins.fwd !== undefined ? res[ins.fwd] : undefined;
      var go = ins.pred === undefined || res[ins.pred];
      res[i] = go ? ins.op(v, f) : undefined;
      if (go) s[ins.dst] = res[i];
    });
    return s;
  }

  W.register('hexagon-packet', function (root) {
    var key = 'swap';
    var tabs = W.tabs(Object.keys(PACKETS).map(function (k) { return [k, PACKETS[k].label]; }),
      function (k) { key = k; ctl.reset(); });
    var title = h('div', 'w-title');
    var phaseBar = h('div', 'w-phases');
    PHASES.forEach(function (p) { phaseBar.appendChild(h('span', 'w-phase', p)); });
    var board = h('div', 'w-split');
    board.style.setProperty('--split', '3fr 2fr');
    var cards = board.appendChild(h('div', 'w-stack'));
    var regs = board.appendChild(h('div', 'w-kv'));
    var note = h('p', 'w-note');
    var seq = h('p', 'w-aside');
    var ctl = W.stepper({ last: 3, reset: true, interval: 1300, render: render });
    W.append(root, [tabs.el, title, phaseBar, board, ctl.el, note, seq]);

    function render(phase) {
      var ex = PACKETS[key];
      var r = execute(ex);
      var state = phase === 3 ? r.after : ex.init;
      tabs.set(key);
      title.textContent = ex.asm;
      Array.prototype.forEach.call(phaseBar.children, function (p, i) {
        p.classList.toggle('is-on', i === phase);
        p.classList.toggle('is-done', i < phase);
      });

      cards.textContent = '';
      ex.insns.forEach(function (ins, i) {
        var card = h('div', 'w-card');
        card.appendChild(h('div', 'w-card-h', ins.asm));
        var body = card.appendChild(h('div', 'w-card-body'));
        if (phase >= 1) {
          var parts = ins.src.map(function (n, j) { return n + ' = ' + fmt(r.vals[i][j]); });
          if (ins.fwd !== undefined) parts.push(ins.fwdName + ' = (from producer)');
          if (ins.pred !== undefined) parts.push(ins.predName + ' = (from compare)');
          body.appendChild(h('div', 'w-muted', 'read: ' + (parts.join(', ') || 'nothing')));
        }
        if (phase >= 2) {
          var line;
          if (r.res[i] === null) {
            line = ins.predName + ' = 0, so this one is squashed';
          } else {
            line = ins.dst + ' \u2190 ' + fmt(r.res[i]);
            if (ins.fwd !== undefined) line += '  (forwarded ' + ins.fwdName + ' = ' + fmt(r.res[ins.fwd]) + ')';
            if (ins.pred !== undefined) line += '  (' + ins.predName + ' = 1)';
          }
          body.appendChild(h('div', r.res[i] === null ? 'w-text-warn w-strike' : 'w-text-ok', line));
        }
        cards.appendChild(card);
      });

      W.kv(regs, Object.keys(state).map(function (n) {
        var isSrc = phase === 1 && ex.insns.some(function (ins) { return ins.src.indexOf(n) >= 0; });
        var isDst = phase === 3 && ex.insns.some(function (ins, i) { return ins.dst === n && r.res[i] !== null; });
        return [n, fmt(state[n]), isSrc ? 'is-src' : isDst ? 'is-dst' : ''];
      }));

      note.textContent = phase === 3 ? ex.note : '';
      seq.textContent = '';
      if (phase === 3) {
        var s = runSequential(ex);
        var diff = Object.keys(s).some(function (n) { return s[n] !== state[n]; });
        if (diff) {
          seq.textContent = 'Run them one after another instead and you get: ' +
            Object.keys(s).map(function (n) { return n + ' = ' + fmt(s[n]); }).join(', ') + '.';
        }
      }
    }

    ctl.go(0);
  });

  /* ------------------------------------------------------------------ */
  /* Slot packer: what fits in one packet                                */
  /* ------------------------------------------------------------------ */

  var SLOT_CLASSES = {
    3: 'XTYPE, ALU32, J, CR',
    2: 'XTYPE, ALU32, J, JR',
    1: 'LD, ST, ALU32',
    0: 'LD, ST, ALU32, NV, SYSTEM'
  };
  var CLS_SLOTS = { ALU32: [3, 2, 1, 0], XTYPE: [3, 2], LD: [1, 0], ST: [1, 0] };

  var PACKS = {
    four: {
      label: 'Four ALU32',
      insns: [['r0 = add(r1,r2)', 'ALU32'], ['r3 = add(r4,r5)', 'ALU32'],
        ['r6 = add(r7,r8)', 'ALU32'], ['r9 = add(r10,r11)', 'ALU32']],
      ok: '4 instructions, 4 words: f3014200 f3044503 f3074806 f30acb09 (parse bits 01 01 01 11).'
    },
    five: {
      label: 'Five ALU32',
      insns: [['r0 = add(r1,r2)', 'ALU32'], ['r3 = add(r4,r5)', 'ALU32'],
        ['r6 = add(r7,r8)', 'ALU32'], ['r9 = add(r10,r11)', 'ALU32'], ['r12 = add(r13,r14)', 'ALU32']],
      err: 'error: invalid instruction packet: out of slots'
    },
    loads: {
      label: 'Three loads',
      insns: [['r0 = memw(r1)', 'LD'], ['r2 = memw(r3)', 'LD'], ['r4 = memw(r5)', 'LD']],
      err: 'note: Instruction can utilize slots: 0, 1   (x3)\nerror: invalid instruction packet: slot error'
    },
    xtype: {
      label: 'Three XTYPE',
      insns: [['r1:0 = add(r3:2,r5:4)', 'XTYPE'], ['r7:6 = add(r9:8,r11:10)', 'XTYPE'],
        ['r13:12 = add(r15:14,r17:16)', 'XTYPE']],
      err: 'note: Instruction can utilize slots: 2, 3   (x3)\nerror: invalid instruction packet: slot error'
    },
    mixed: {
      label: 'Mixed (fits)',
      insns: [['r1:0 = add(r3:2,r5:4)', 'XTYPE'], ['r6 = memw(r3)', 'LD'],
        ['memw(r4) = r5', 'ST'], ['r7 = add(r8,r9)', 'ALU32']],
      ok: '4 instructions, 3 words: d30244e0 f3084907 80360045. The load and store share one duplex word.'
    }
  };

  /* maximum matching of instructions to slots (tiny backtracking search) */
  function assignSlots(insns) {
    var best = { n: -1, a: [] };
    var cur = [];
    var used = {};
    (function go(i, n) {
      if (i === insns.length) {
        if (n > best.n) best = { n: n, a: cur.slice() };
        return;
      }
      if (n + (insns.length - i) <= best.n) return;
      CLS_SLOTS[insns[i][1]].forEach(function (sl) {
        if (used[sl]) return;
        used[sl] = true; cur[i] = sl;
        go(i + 1, n + 1);
        used[sl] = false;
      });
      cur[i] = null;
      go(i + 1, n);
    })(0, 0);
    return best.a;
  }

  function chip(ins, cls) {
    var c = h('div', 'w-chip' + (cls ? ' ' + cls : ''));
    c.appendChild(h('span', 'w-chip-h', ins[0]));
    c.appendChild(h('span', 'w-chip-sub', ins[1] + ' \u2192 slot ' + CLS_SLOTS[ins[1]].slice().sort().join('/')));
    return c;
  }

  W.register('hexagon-slots', function (root) {
    var key = 'four';
    var assign = assignSlots(PACKS[key].insns);
    var tabs = W.tabs(Object.keys(PACKS).map(function (k) { return [k, PACKS[k].label]; }),
      function (k) { key = k; assign = assignSlots(PACKS[k].insns); ctl.reset(); });
    var title = h('div', 'w-title');
    var board = h('div', 'w-split');
    board.style.setProperty('--split', 'minmax(10rem, 1fr) 3fr');
    var queue = board.appendChild(h('div', 'w-stack'));
    var grid = board.appendChild(h('div', 'w-grid'));
    grid.style.setProperty('--cols', '4');
    var out = h('pre', 'w-out');
    var ctl = W.stepper({ last: function () { return PACKS[key].insns.length; }, reset: true, interval: 900, render: render });
    W.append(root, [tabs.el, title, board, ctl.el, out]);

    function render(placed) {
      var ex = PACKS[key];
      tabs.set(key);
      title.textContent = '{ ' + ex.insns.map(function (i) { return i[0]; }).join('; ') + ' }';

      queue.textContent = '';
      queue.appendChild(h('div', 'w-col-h', 'Instructions'));
      ex.insns.forEach(function (ins, i) {
        if (i < placed && assign[i] !== null) return;
        queue.appendChild(chip(ins, i < placed ? 'is-bad' : ''));
      });

      grid.textContent = '';
      [3, 2, 1, 0].forEach(function (sl) {
        var box = h('div', 'w-box');
        box.appendChild(h('div', 'w-box-h', 'Slot ' + sl));
        box.appendChild(h('div', 'w-box-sub', SLOT_CLASSES[sl]));
        var idx = assign.indexOf(sl);
        if (idx !== -1 && idx < placed) {
          box.classList.add('is-full');
          box.appendChild(chip(ex.insns[idx], 'is-in'));
        } else {
          box.appendChild(h('div', 'w-placeholder', 'free'));
        }
        grid.appendChild(box);
      });

      var failed = assign.slice(0, placed).indexOf(null) !== -1;
      out.className = 'w-out';
      if (!placed) {
        out.textContent = '$ llvm-mc -triple=hexagon -mcpu=hexagonv73 -filetype=obj';
      } else if (failed) {
        out.classList.add('is-bad');
        out.textContent = 'No slot left that this instruction can use.\n' + ex.err;
      } else if (placed >= ex.insns.length) {
        out.classList.add('is-ok');
        out.textContent = ex.ok;
      } else {
        out.textContent = 'placed ' + placed + ' of ' + ex.insns.length;
      }
    }

    ctl.go(0);
  });
})(window.Widgets);
