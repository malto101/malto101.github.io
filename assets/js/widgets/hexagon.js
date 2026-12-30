/*
 * Hexagon widgets. Needs core.js (window.Widgets) and assets/css/widgets.css.
 *   hexagon-packet  read -> execute -> write back for one packet, incl. .new cases
 *   hexagon-slots   what fits in a packet, with real llvm-mc errors
 *   hexagon-hwloop  a loop0 / sp2loop0 loop run packet by packet (SA0, LC0, P3, USR.LPCFG)
 *   hexagon-loopend where :endloop0 / :endloop1 live in the parse bits, with real encodings
 *   hexagon-barrel  IMT vs DMT thread scheduling, cycle by cycle (toy model, see the comment there)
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

  /* ------------------------------------------------------------------ */
  /* Hardware loop stepper: loop0 / sp2loop0, packet by packet           */
  /* ------------------------------------------------------------------ */

  /*
   * Addresses and the padding nop are what llvm-mc 22 produces for:
   *   { r0 = #0; r1 = #0; loop0(.Lbody, r2) }
   *   .Lbody: { r0 = add(r0, #1) }
   *           { r1 = add(r1, r0) }:endloop0
   *   { jumpr r31 }
   */
  var LOOPS = {
    three: { label: 'count = 3', n: 3 },
    one: { label: 'count = 1', n: 1 },
    zero: { label: 'count = 0', n: 0 },
    sp2: { label: 'sp2loop0, count = 5', n: 5, sp: 2 }
  };

  function loopProgram(ex) {
    return ex.sp
      ? ['{ p3 = sp' + ex.sp + 'loop0(.Lbody, r2); r0 = #0; r1 = #0 }',
        '{ r0 = add(r0, #1) }',
        '{ if (p3) r1 = add(r1, r0) }:endloop0',
        '{ jumpr r31 }']
      : ['{ loop0(.Lbody, r2); r0 = #0; r1 = #0 }',
        '{ r0 = add(r0, #1) }',
        '{ r1 = add(r1, r0) }:endloop0',
        '{ jumpr r31 }'];
  }

  var LOOP_ADDR = [0x00, 0x08, 0x0c, 0x14];
  var LOOP_LABEL = ['', '.Lbody:', '', ''];

  /* run it and record one frame per executed packet */
  function loopTrace(ex) {
    var s = { PC: 0x00, r2: ex.n, SA0: '-', LC0: '-', r0: '-', r1: '-' };
    if (ex.sp) { s.P3 = '-'; s['USR.LPCFG'] = '-'; }
    var frames = [{ ran: -1, next: 0, s: Object.assign({}, s), changed: [],
      note: 'r2 = ' + ex.n + ' is the trip count. Nothing has been set up yet.' }];
    var iter = 0;
    var pc = 0;
    var guard = 0;
    while (pc !== -1 && guard++ < 64) {
      var prev = Object.assign({}, s);
      var note;
      if (pc === 0) {
        s.SA0 = 0x08; s.LC0 = ex.n; s.r0 = 0; s.r1 = 0;
        note = (ex.sp ? 'sp' + ex.sp + 'loop0' : 'loop0') + ' sets SA0 = PC + 8 = 0x08 and LC0 = r2 = ' + ex.n + '.';
        if (ex.sp) {
          s.P3 = 0; s['USR.LPCFG'] = ex.sp;
          note += ' It also clears P3 and puts ' + ex.sp + ' in USR.LPCFG: the first ' + ex.sp +
            ' trips are pipeline warm-up.';
        }
        if (ex.n === 0) note += ' Nobody checks LC0 here, so a count of 0 is not "skip".';
        pc = 1;
      } else if (pc === 1) {
        iter++;
        s.r0 = s.r0 + 1;
        note = 'Trip ' + iter + ': an ordinary packet. r0 = ' + s.r0 + '.';
        pc = 2;
      } else if (pc === 2) {
        var p3 = ex.sp ? prev.P3 : 1;
        if (p3) s.r1 = prev.r1 + prev.r0;
        note = 'Last packet of the body. ';
        if (ex.sp) {
          note += p3 ? 'P3 is set, so the add runs: r1 = ' + s.r1 + '. ' : 'P3 is still 0, so the add is squashed. ';
          var lp = prev['USR.LPCFG'];
          if (lp) {
            if (lp === 1) { s.P3 = 1; note += 'LPCFG was 1, so endloop0 sets P3 for the next trip. '; }
            s['USR.LPCFG'] = lp - 1;
          }
        } else {
          note += 'r1 = ' + s.r1 + '. ';
        }
        if (prev.LC0 > 1) {
          s.LC0 = prev.LC0 - 1;
          note += ':endloop0 sees LC0 = ' + prev.LC0 + ' > 1: LC0 becomes ' + s.LC0 +
            ' and the next PC is SA0. No branch instruction and no slot used.';
          pc = 1;
        } else {
          note += ':endloop0 sees LC0 = ' + prev.LC0 + ', which is not > 1, so it falls through to 0x14. ' +
            'LC0 is not decremented on the way out.';
          pc = 3;
        }
      } else {
        note = 'Done. The body ran ' + iter + ' time' + (iter === 1 ? '' : 's') + ' for a count of ' + ex.n +
          ', r1 = ' + s.r1 + ', and LC0 is left at ' + s.LC0 + '.';
        if (ex.n === 0) note += ' A zero count still runs the body once.';
        if (ex.sp) note += ' The first ' + ex.sp + ' trips skipped the add, which is what replaces the prologue.';
        pc = -1;
      }
      s.PC = pc === -1 ? 'r31' : LOOP_ADDR[pc];
      var changed = Object.keys(s).filter(function (k) { return s[k] !== prev[k]; });
      frames.push({ ran: frames[frames.length - 1].next, next: pc, s: Object.assign({}, s), changed: changed, note: note });
    }
    return frames;
  }

  W.register('hexagon-hwloop', function (root) {
    var key = 'three';
    var trace = loopTrace(LOOPS[key]);
    var tabs = W.tabs(Object.keys(LOOPS).map(function (k) { return [k, LOOPS[k].label]; }),
      function (k) { key = k; trace = loopTrace(LOOPS[k]); ctl.reset(); });
    var board = h('div', 'w-split');
    board.style.setProperty('--split', '3fr 2fr');
    var code = board.appendChild(h('div'));
    var regs = board.appendChild(h('div', 'w-kv'));
    regs.style.setProperty('--kv-min', '7rem');
    var note = h('p', 'w-note');
    var ctl = W.stepper({ last: function () { return trace.length - 1; }, back: true, reset: true,
      interval: 1200, render: render });
    W.append(root, [tabs.el, board, ctl.el, note]);

    function render(i) {
      var f = trace[i];
      var prog = loopProgram(LOOPS[key]);
      tabs.set(key);
      W.listing(code, prog.map(function (txt, j) {
        var cls = j === f.ran ? 'is-now' : j === f.next ? 'is-next' : '';
        var tag = j === f.ran ? 'ran' : j === f.next ? 'next' : '';
        return [W.hex(LOOP_ADDR[j], 2), (LOOP_LABEL[j] ? LOOP_LABEL[j] + ' ' : '') + txt, cls, tag];
      }));
      W.kv(regs, Object.keys(f.s).map(function (k) {
        var v = f.s[k];
        return [k, k === 'PC' || k === 'SA0' ? (typeof v === 'number' ? W.hex(v, 2) : v) : fmt(v),
          f.changed.indexOf(k) >= 0 ? 'is-changed' : ''];
      }));
      note.textContent = (i ? i + '/' + (trace.length - 1) + ': ' : '') + f.note;
    }

    ctl.go(0);
  });

  /* ------------------------------------------------------------------ */
  /* Loop-end encoding: parse bits, padding nops                         */
  /* ------------------------------------------------------------------ */

  /*
   * Words from llvm-mc 22 (-mcpu=hexagonv73) for the loop's last packet
   *   { r0 = add(r0,#100); r1 = add(r1,#101); ... }<suffix>
   * Immediates >= 64 keep the assembler from turning pairs into duplexes.
   */
  var END_KINDS = {
    none: { label: 'not a loop end', suffix: '', min: 1 },
    e0: { label: ':endloop0', suffix: ':endloop0', min: 2 },
    e1: { label: ':endloop1', suffix: ':endloop1', min: 3 },
    e01: { label: ':endloop0:endloop1', suffix: ':endloop0:endloop1', min: 3 }
  };
  var END_WORDS = {
    none: [['b000cc80'], ['b0004c80', 'b001cca1'], ['b0004c80', 'b0014ca1', 'b002ccc2'],
      ['b0004c80', 'b0014ca1', 'b0024cc2', 'b003cce3']],
    e0: [['b0008c80', '7f00c000'], ['b0008c80', 'b001cca1'], ['b0008c80', 'b0014ca1', 'b002ccc2'],
      ['b0008c80', 'b0014ca1', 'b0024cc2', 'b003cce3']],
    e1: [['b0004c80', '7f008000', '7f00c000'], ['b0004c80', 'b0018ca1', '7f00c000'],
      ['b0004c80', 'b0018ca1', 'b002ccc2'], ['b0004c80', 'b0018ca1', 'b0024cc2', 'b003cce3']],
    e01: [['b0008c80', '7f008000', '7f00c000'], ['b0008c80', 'b0018ca1', '7f00c000'],
      ['b0008c80', 'b0018ca1', 'b002ccc2'], ['b0008c80', 'b0018ca1', 'b0024cc2', 'b003cce3']]
  };
  var PARSE_HL = { '01': 'w-hl-blue', '11': 'w-hl-green', '10': 'w-hl-purple', '00': 'w-hl-amber' };
  var PARSE_MEANS = { '01': 'not last', '11': 'last in packet', '10': 'not last + loop-end flag', '00': 'duplex' };

  function bitsCell(word) {
    var b = parseInt(word, 16).toString(2).padStart(32, '0');
    var td = h('td', 'w-nowrap');
    var c = td.appendChild(h('code'));
    var nib = function (from, to) { return b.slice(from, to).replace(/(.{4})(?=.)/g, '$1 '); };
    c.appendChild(document.createTextNode(nib(0, 16) + ' '));
    c.appendChild(h('span', 'w-hl ' + PARSE_HL[b.slice(16, 18)], b.slice(16, 18)));
    c.appendChild(document.createTextNode(b.slice(18, 20) + ' ' + nib(20, 32)));
    return td;
  }

  W.register('hexagon-loopend', function (root) {
    var kind = 'e0';
    var count = 1;
    var kinds = W.tabs(Object.keys(END_KINDS).map(function (k) { return [k, END_KINDS[k].label]; }),
      function (k) { kind = k; render(); });
    var counts = W.tabs([1, 2, 3, 4].map(function (n) { return [String(n), n + ' insn' + (n > 1 ? 's' : '')]; }),
      function (n) { count = Number(n); render(); });
    var title = h('div', 'w-title');
    var wrap = h('div', 'w-table-wrap');
    var table = wrap.appendChild(h('table', 'w-compact'));
    var note = h('p', 'w-note');
    W.append(root, [kinds.el, counts.el, title, wrap, note]);

    function render() {
      var k = END_KINDS[kind];
      var words = END_WORDS[kind][count - 1];
      kinds.set(kind);
      counts.set(String(count));
      var insns = [];
      for (var i = 0; i < count; i++) insns.push('r' + i + ' = add(r' + i + ',#' + (100 + i) + ')');
      title.textContent = '{ ' + insns.join('; ') + ' }' + k.suffix;

      table.textContent = '';
      var head = table.appendChild(h('thead')).appendChild(h('tr'));
      ['word', 'hex', 'bits 31..0 (15:14 = parse)', 'instruction'].forEach(function (t) {
        head.appendChild(h('th', null, t));
      });
      var body = table.appendChild(h('tbody'));
      words.forEach(function (w, j) {
        var tr = body.appendChild(h('tr'));
        var pb = parseInt(w, 16).toString(2).padStart(32, '0').slice(16, 18);
        tr.appendChild(h('td', null, String(j)));
        tr.appendChild(h('td', 'w-nowrap')).appendChild(h('code', null, w));
        tr.appendChild(bitsCell(w));
        var it = tr.appendChild(h('td'));
        if (j < count) it.appendChild(h('code', null, insns[j]));
        else it.appendChild(h('span', 'w-text-warn', 'nop (padding)'));
        it.appendChild(h('div', 'w-muted', PARSE_MEANS[pb]));
      });

      var pad = words.length - count;
      var msg = k.min === 1
        ? 'An ordinary packet: every word but the last says 01, the last says 11.'
        : k.suffix + ' is not an instruction. It is the parse bits of word 0' +
          (kind === 'e0' ? ' (10)' : kind === 'e1' ? ' (01) and word 1 (10)' : ' and word 1 (both 10)') +
          ', so the packet needs at least ' + k.min + ' words.';
      if (pad) msg += ' You wrote ' + count + ', so the assembler padded it with ' + pad + ' nop' + (pad > 1 ? 's' : '') + '.';
      else if (k.min > 1) msg += ' ' + count + ' instructions is enough, no padding needed.';
      note.textContent = msg;
    }

    render();
  });
  /* ------------------------------------------------------------------ */
  /* Barrel threads: IMT (V1-V4) vs DMT (V5), cycle by cycle             */
  /* ------------------------------------------------------------------ */

  /*
   * Toy model of the scheduling described in Codrescu, Hot Chips 2013 (slides 12-13) and
   * Gwennap, Microprocessor Report Aug 2013. Not a simulation of real silicon.
   *   - 3 threads, one packet issued per cycle at most
   *   - a packet takes `lat` cycles (3, or 2 for "simple" packets) before the same thread
   *     can issue again, plus `miss` extra cycles if its load misses
   *   - IMT: cycle c belongs to thread c % 3, if it isn't ready the slot is wasted
   *   - DMT: the next ready thread in round-robin order gets the cycle
   */
  function pk(prefix, lats, misses) {
    return lats.map(function (l, i) { return { n: prefix + (i + 1), lat: l, miss: (misses && misses[i]) || 0 }; });
  }
  var BARREL_PROGS = [
    pk('a', [3, 2, 2, 2, 2, 3]),
    pk('b', [3, 3, 3, 3], [0, 8]),
    pk('c', [3, 2, 2, 2, 3, 2])
  ];
  var BARREL_MODES = {
    imt3: { label: 'IMT, 3 threads', dmt: false, threads: 3 },
    dmt3: { label: 'DMT, 3 threads', dmt: true, threads: 3 },
    imt1: { label: 'IMT, 1 thread', dmt: false, threads: 1 },
    dmt1: { label: 'DMT, 1 thread', dmt: true, threads: 1 }
  };

  function barrelTrace(mode) {
    var progs = BARREL_PROGS.slice(0, mode.threads);
    var T = progs.length;
    var pc = progs.map(function () { return 0; });
    var readyAt = progs.map(function () { return 0; });
    var missUntil = progs.map(function () { return -1; });
    var doneAt = progs.map(function () { return null; });
    var cells = [];
    var notes = [];
    var last = -1;
    var empty = 0;
    for (var c = 0; c < 60 && pc.some(function (p, t) { return p < progs[t].length; }); c++) {
      var pick = -1;
      if (!mode.dmt) {
        var own = c % 3;
        if (own < T && pc[own] < progs[own].length && readyAt[own] <= c) pick = own;
      } else {
        for (var k = 1; k <= T; k++) {
          var t = (last + k) % T;
          if (pc[t] < progs[t].length && readyAt[t] <= c) { pick = t; break; }
        }
      }
      var col = [];
      var why = [];
      for (var t2 = 0; t2 < T; t2++) {
        if (t2 === pick) {
          var p = progs[t2][pc[t2]];
          col.push({ k: p.lat === 2 ? 'fast' : 'pkt', s: p.n });
        } else if (pc[t2] >= progs[t2].length) {
          col.push({ k: 'done', s: '' });
        } else if (c < missUntil[t2]) {
          col.push({ k: 'miss', s: 'm' });
          why.push('T' + t2 + ' is waiting on a cache miss');
        } else {
          col.push({ k: 'idle', s: '\u00b7' });
          if (readyAt[t2] > c) why.push('T' + t2 + '\'s last packet is still in flight');
          else if (!mode.dmt && c % 3 !== t2) why.push('T' + t2 + ' is ready but it isn\'t its turn');
        }
      }
      var note = 'Cycle ' + (c + 1) + ': ';
      if (pick >= 0) {
        var q = progs[pick][pc[pick]];
        note += 'T' + pick + ' issues ' + q.n + (q.lat === 2 ? ' (a 2-cycle packet)' : '') + '.';
        if (q.miss) note += ' Its load misses, so T' + pick + ' is out for ' + q.miss + ' extra cycles.';
        readyAt[pick] = c + q.lat + q.miss;
        if (q.miss) missUntil[pick] = c + q.lat + q.miss;
        pc[pick]++;
        if (pc[pick] === progs[pick].length) doneAt[pick] = c + 1;
        last = pick;
      } else {
        empty++;
        note += 'nothing issues, the cycle is wasted.';
        if (!mode.dmt && c % 3 >= T) why.unshift('this slot belongs to a thread that isn\'t running');
        else if (!mode.dmt) why.unshift('this slot belongs to T' + (c % 3));
      }
      if (why.length) note += ' (' + why.join(', ') + '.)';
      cells.push(col);
      notes.push({ text: note, empty: empty, done: doneAt.slice() });
    }
    return { T: T, cells: cells, notes: notes };
  }

  W.register('hexagon-barrel', function (root) {
    var key = 'imt3';
    var tr = barrelTrace(BARREL_MODES[key]);
    var tabs = W.tabs(Object.keys(BARREL_MODES).map(function (k) { return [k, BARREL_MODES[k].label]; }),
      function (k) { key = k; tr = barrelTrace(BARREL_MODES[k]); ctl.reset(); });
    var wrap = h('div', 'w-table-wrap');
    var stats = h('div', 'w-kv');
    stats.style.setProperty('--kv-min', '7.5rem');
    var note = h('p', 'w-note');
    var legend = h('p', 'w-legend');
    W.append(legend, [h('span', 'w-hl w-hl-blue', 'a1'), document.createTextNode(' 3-cycle packet  '),
      h('span', 'w-hl w-hl-green', 'a2'), document.createTextNode(' 2-cycle packet  '),
      h('span', 'w-hl w-hl-amber', 'm'), document.createTextNode(' waiting on memory  '),
      document.createTextNode('\u00b7 no issue')]);
    var ctl = W.stepper({ last: function () { return tr.cells.length; }, back: true, reset: true,
      interval: 700, render: render });
    W.append(root, [tabs.el, wrap, ctl.el, note, stats, legend]);

    var HL = { pkt: 'w-hl w-hl-blue', fast: 'w-hl w-hl-green', miss: 'w-hl w-hl-amber' };

    function render(i) {
      tabs.set(key);
      var n = tr.cells.length;
      var table = h('table', 'w-compact w-tight');
      var head = table.appendChild(h('thead')).appendChild(h('tr'));
      head.appendChild(h('th', null, 'cycle'));
      for (var c = 0; c < n; c++) {
        var th = head.appendChild(h('th', 'w-nowrap'));
        if (c === i - 1) th.appendChild(h('span', 'w-hl w-hl-purple', String(c + 1)));
        else th.textContent = String(c + 1);
      }
      var body = table.appendChild(h('tbody'));
      for (var t = 0; t < tr.T; t++) {
        var row = body.appendChild(h('tr'));
        row.appendChild(h('th', null, 'T' + t));
        for (var c2 = 0; c2 < n; c2++) {
          var td = row.appendChild(h('td', 'w-nowrap'));
          if (c2 >= i) continue;
          var cell = tr.cells[c2][t];
          if (HL[cell.k]) td.appendChild(h('code', HL[cell.k], cell.s));
          else td.textContent = cell.s;
        }
      }
      wrap.textContent = '';
      wrap.appendChild(table);
      var f = i ? tr.notes[i - 1] : { text: '', empty: 0, done: [] };
      note.textContent = i ? f.text : 'Step through the cycles. Each column is one clock, each row a hardware thread.';
      var rows = [['cycle', String(i)], ['wasted', String(f.empty)]];
      for (var t2 = 0; t2 < tr.T; t2++) {
        rows.push(['T' + t2 + ' done', f.done[t2] ? String(f.done[t2]) : '\u2026', f.done[t2] ? 'is-dst' : '']);
      }
      W.kv(stats, rows);
    }

    ctl.go(0);
  });

})(window.Widgets);
