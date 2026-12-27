/*
 * Small interactive diagrams for the Hexagon ISA / HVM post.
 * No dependencies. Each widget mounts on <div class="hx-widget" data-hx="...">.
 */
(function () {
  'use strict';

  function h(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  function hex(v) {
    if (typeof v !== 'number') return String(v);
    return '0x' + (v >>> 0).toString(16).padStart(8, '0');
  }

  function fmt(v) {
    if (typeof v !== 'number') return String(v);
    return v > 0xffff ? hex(v) : String(v);
  }

  function button(label, onClick) {
    var b = h('button', 'hx-btn', label);
    b.type = 'button';
    b.addEventListener('click', onClick);
    return b;
  }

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

  function mountPacket(root) {
    var key = 'swap';
    var phase = 0;
    var timer = null;
    var state, vals, res;

    var tabs = h('div', 'hx-tabs');
    var title = h('div', 'hx-asm');
    var board = h('div', 'hx-board');
    var slots = h('div', 'hx-slots');
    var regs = h('div', 'hx-regs');
    board.appendChild(slots);
    board.appendChild(regs);
    var phaseBar = h('div', 'hx-phases');
    var note = h('p', 'hx-note');
    var seq = h('p', 'hx-seq');
    var controls = h('div', 'hx-controls');

    Object.keys(PACKETS).forEach(function (k) {
      var b = button(PACKETS[k].label, function () { key = k; reset(); });
      b.dataset.key = k;
      tabs.appendChild(b);
    });

    var stepBtn = button('Step \u25B6', step);
    var playBtn = button('Play', play);
    var resetBtn = button('Reset', reset);
    controls.appendChild(stepBtn);
    controls.appendChild(playBtn);
    controls.appendChild(resetBtn);

    PHASES.forEach(function (p) { phaseBar.appendChild(h('span', 'hx-phase', p)); });

    [tabs, title, phaseBar, board, controls, note, seq].forEach(function (e) { root.appendChild(e); });

    function reset() {
      stop();
      phase = 0;
      state = Object.assign({}, PACKETS[key].init);
      vals = [];
      res = [];
      render();
    }

    function step() {
      var ex = PACKETS[key];
      if (phase === 3) { reset(); return; }
      phase++;
      if (phase === 1) {
        vals = ex.insns.map(function (ins) { return ins.src.map(function (n) { return state[n]; }); });
      } else if (phase === 2) {
        ex.insns.forEach(function (ins, i) {
          var f = ins.fwd !== undefined ? res[ins.fwd] : undefined;
          var go = ins.pred === undefined || res[ins.pred];
          res[i] = go ? ins.op(vals[i], f) : null;
        });
      } else if (phase === 3) {
        var next = Object.assign({}, state);
        ex.insns.forEach(function (ins, i) { if (res[i] !== null) next[ins.dst] = res[i]; });
        state = next;
      }
      render();
      if (phase === 3) stop();
    }

    function play() {
      if (timer) { stop(); return; }
      if (phase === 3) reset();
      playBtn.textContent = 'Pause';
      timer = setInterval(step, 1300);
    }

    function stop() {
      if (timer) clearInterval(timer);
      timer = null;
      playBtn.textContent = 'Play';
    }

    function render() {
      var ex = PACKETS[key];
      Array.prototype.forEach.call(tabs.children, function (b) {
        b.classList.toggle('hx-on', b.dataset.key === key);
      });
      title.textContent = ex.asm;
      Array.prototype.forEach.call(phaseBar.children, function (p, i) {
        p.classList.toggle('hx-on', i === phase);
        p.classList.toggle('hx-done', i < phase);
      });

      slots.textContent = '';
      ex.insns.forEach(function (ins, i) {
        var card = h('div', 'hx-insn');
        card.appendChild(h('div', 'hx-insn-asm', ins.asm));
        var info = h('div', 'hx-insn-info');
        if (phase >= 1) {
          var parts = ins.src.map(function (n, j) { return n + ' = ' + fmt(vals[i][j]); });
          if (ins.fwd !== undefined) parts.push(ins.fwdName + ' = (from producer)');
          if (ins.pred !== undefined) parts.push(ins.predName + ' = (from compare)');
          info.appendChild(h('div', 'hx-read', 'read: ' + (parts.join(', ') || 'nothing')));
        }
        if (phase >= 2) {
          var line;
          if (res[i] === null) {
            line = ins.predName + ' = 0, so this one is squashed';
          } else {
            line = ins.dst + ' \u2190 ' + fmt(res[i]);
            if (ins.fwd !== undefined) line += '  (forwarded ' + ins.fwdName + ' = ' + fmt(res[ins.fwd]) + ')';
            if (ins.pred !== undefined) line += '  (' + ins.predName + ' = 1)';
          }
          info.appendChild(h('div', res[i] === null ? 'hx-squash' : 'hx-exec', line));
        }
        card.appendChild(info);
        slots.appendChild(card);
      });

      regs.textContent = '';
      Object.keys(state).forEach(function (n) {
        var cell = h('div', 'hx-reg');
        var isSrc = phase === 1 && ex.insns.some(function (ins) { return ins.src.indexOf(n) >= 0; });
        var isDst = phase === 3 && ex.insns.some(function (ins, i) { return ins.dst === n && res[i] !== null; });
        if (isSrc) cell.classList.add('hx-src');
        if (isDst) cell.classList.add('hx-dst');
        cell.appendChild(h('span', 'hx-reg-n', n));
        cell.appendChild(h('span', 'hx-reg-v', fmt(state[n])));
        regs.appendChild(cell);
      });

      stepBtn.textContent = phase === 3 ? 'Again \u21BB' : 'Step \u25B6';
      note.textContent = phase === 3 ? ex.note : '';
      if (phase === 3) {
        var s = runSequential(ex);
        var diff = Object.keys(s).some(function (n) { return s[n] !== state[n]; });
        seq.textContent = diff
          ? 'Run them one after another instead and you get: ' +
            Object.keys(s).map(function (n) { return n + ' = ' + fmt(s[n]); }).join(', ') + '.'
          : '';
      } else {
        seq.textContent = '';
      }
    }

    reset();
  }

  /* ------------------------------------------------------------------ */
  /* HVM event stepper: a syscall from user mode and back                */
  /* ------------------------------------------------------------------ */

  var LANES = [
    { id: 'user', label: 'User' },
    { id: 'guest', label: 'Guest (OS kernel)' },
    { id: 'mon', label: 'VMM (monitor)' }
  ];

  var USP = 0x7ffff000;
  var KSP = 0xc0ff8000;

  var EVENT_STEPS = [
    {
      lane: 'user', insn: 'trap0(#1)',
      text: 'A user program makes a system call. GOSP is holding the guest kernel\'s stack pointer.',
      s: { Mode: 'User', IE: 1, PC: 0x00020040, R29: USP, GOSP: KSP, GELR: '-', GSR: '-' }
    },
    {
      lane: 'mon', insn: '(hardware exception)',
      text: 'trap0 is an exception. The real hardware hands it to the monitor, which owns the ' +
        'real EVB, ELR and SSR. The guest never sees those registers.',
      s: { Mode: 'User', IE: 1, PC: 'VMM vector', R29: USP, GOSP: KSP, GELR: '-', GSR: '-' },
      changed: ['PC']
    },
    {
      lane: 'mon', insn: 'build event record',
      text: 'The VMM writes the event record: GELR = the packet after the trap, GSR = {UM=1, IE=1, ' +
        'cause=1 (the trap number)}. It swaps R29 and GOSP, turns virtual interrupts off and ' +
        'switches the vCPU to guest mode.',
      s: { Mode: 'Guest', IE: 0, PC: 'VMM vector', R29: KSP, GOSP: USP, GELR: 0x00020044, GSR: 0xc0000001 },
      changed: ['Mode', 'IE', 'R29', 'GOSP', 'GELR', 'GSR']
    },
    {
      lane: 'guest', insn: 'jump _K_enter_trap0',
      text: 'The guest resumes at GEVB + 5 * 4 (event 5 is Trap0). R29 is already the kernel stack.',
      s: { Mode: 'Guest', IE: 0, PC: 0xc0001014, R29: KSP, GOSP: USP, GELR: 0x00020044, GSR: 0xc0000001 },
      changed: ['PC']
    },
    {
      lane: 'guest', insn: 'R1:0 = G1:0; R3:2 = G3:2',
      text: 'The handler copies the event record out of G0-G3 into its pt_regs and runs the ' +
        'system call. (Before V4 this was trap1(#22), vmgetregs.)',
      s: { Mode: 'Guest', IE: 0, PC: 'handler', R29: KSP - 0x100, GOSP: USP, GELR: 0x00020044, GSR: 0xc0000001 },
      changed: ['PC', 'R29']
    },
    {
      lane: 'guest', insn: 'trap1(#1)  /* vmrte */',
      text: 'The handler puts the event record back (G1:0 = R1:0, G3:2 = R3:2) and returns with vmrte.',
      s: { Mode: 'Guest', IE: 0, PC: 'handler exit', R29: KSP, GOSP: USP, GELR: 0x00020044, GSR: 0xc0000001 },
      changed: ['PC', 'R29']
    },
    {
      lane: 'mon', insn: 'vmrte',
      text: 'GSR.UM = 1, so the VMM swaps R29 and GOSP back and drops to user mode. ' +
        'IE comes back from GSR.IE and PC from GELR.',
      s: { Mode: 'User', IE: 1, PC: 0x00020044, R29: USP, GOSP: KSP, GELR: 0x00020044, GSR: 0xc0000001 },
      changed: ['Mode', 'IE', 'PC', 'R29', 'GOSP']
    },
    {
      lane: 'user', insn: '(next packet)',
      text: 'The user program carries on at the packet after its trap0, with its own stack.',
      s: { Mode: 'User', IE: 1, PC: 0x00020044, R29: USP, GOSP: KSP, GELR: 0x00020044, GSR: 0xc0000001 },
      changed: []
    }
  ];

  function gsrText(v) {
    if (typeof v !== 'number') return v;
    return hex(v) + '  (UM=' + ((v >>> 31) & 1) + ' IE=' + ((v >>> 30) & 1) + ' cause=' + (v & 0xffff) + ')';
  }

  function mountEvent(root) {
    var i = 0;
    var timer = null;

    var lanes = h('div', 'hx-lanes');
    var laneEls = {};
    LANES.forEach(function (l) {
      var row = h('div', 'hx-lane');
      row.appendChild(h('div', 'hx-lane-label', l.label));
      var track = h('div', 'hx-lane-track');
      row.appendChild(track);
      laneEls[l.id] = track;
      lanes.appendChild(row);
    });

    var text = h('p', 'hx-note');
    var table = h('div', 'hx-state');
    var controls = h('div', 'hx-controls');
    var prevBtn = button('\u25C0 Back', function () { stop(); if (i > 0) { i--; render(); } });
    var nextBtn = button('Step \u25B6', next);
    var playBtn = button('Play', play);
    controls.appendChild(prevBtn);
    controls.appendChild(nextBtn);
    controls.appendChild(playBtn);

    [lanes, controls, text, table].forEach(function (e) { root.appendChild(e); });

    function next() {
      if (i === EVENT_STEPS.length - 1) { i = 0; stop(); } else { i++; }
      render();
      if (timer && i === EVENT_STEPS.length - 1) stop();
    }

    function play() {
      if (timer) { stop(); return; }
      if (i === EVENT_STEPS.length - 1) i = 0;
      render();
      playBtn.textContent = 'Pause';
      timer = setInterval(next, 1800);
    }

    function stop() {
      if (timer) clearInterval(timer);
      timer = null;
      playBtn.textContent = 'Play';
    }

    function render() {
      var st = EVENT_STEPS[i];
      Object.keys(laneEls).forEach(function (k) { laneEls[k].textContent = ''; });
      EVENT_STEPS.forEach(function (s, j) {
        var dot = h('span', 'hx-dot');
        dot.style.left = (4 + j * (92 / (EVENT_STEPS.length - 1))) + '%';
        if (j < i) dot.classList.add('hx-past');
        if (j === i) dot.classList.add('hx-now');
        if (j > i) dot.classList.add('hx-future');
        dot.title = s.insn;
        laneEls[s.lane].appendChild(dot);
        if (j === i) {
          var tag = h('span', 'hx-dot-tag', s.insn);
          tag.style.left = dot.style.left;
          laneEls[s.lane].appendChild(tag);
        }
      });

      text.textContent = (i + 1) + '/' + EVENT_STEPS.length + ': ' + st.text;

      table.textContent = '';
      Object.keys(st.s).forEach(function (k) {
        var row = h('div', 'hx-state-row');
        if ((st.changed || []).indexOf(k) >= 0) row.classList.add('hx-changed');
        row.appendChild(h('span', 'hx-state-k', k));
        var v = st.s[k];
        row.appendChild(h('span', 'hx-state-v', k === 'GSR' ? gsrText(v) : (typeof v === 'number' && k !== 'IE' ? hex(v) : String(v))));
        table.appendChild(row);
      });

      prevBtn.disabled = i === 0;
      nextBtn.textContent = i === EVENT_STEPS.length - 1 ? 'Again \u21BB' : 'Step \u25B6';
    }

    render();
  }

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

  function mountSlots(root) {
    var key = 'four';
    var placed = 0;
    var timer = null;
    var assign = [];

    var tabs = h('div', 'hx-tabs');
    var title = h('div', 'hx-asm');
    var board = h('div', 'hx-pack');
    var queue = h('div', 'hx-queue');
    var grid = h('div', 'hx-slotgrid');
    board.appendChild(queue);
    board.appendChild(grid);
    var out = h('pre', 'hx-asmout');
    var controls = h('div', 'hx-controls');

    Object.keys(PACKS).forEach(function (k) {
      var b = button(PACKS[k].label, function () { key = k; reset(); });
      b.dataset.key = k;
      tabs.appendChild(b);
    });
    var stepBtn = button('Step \u25B6', step);
    var playBtn = button('Play', play);
    var resetBtn = button('Reset', reset);
    [stepBtn, playBtn, resetBtn].forEach(function (b) { controls.appendChild(b); });
    [tabs, title, board, controls, out].forEach(function (e) { root.appendChild(e); });

    function reset() {
      stop();
      placed = 0;
      assign = assignSlots(PACKS[key].insns);
      render();
    }

    function done() { return placed >= PACKS[key].insns.length; }

    function step() {
      if (done()) { reset(); return; }
      placed++;
      render();
      if (done()) stop();
    }

    function play() {
      if (timer) { stop(); return; }
      if (done()) reset();
      playBtn.textContent = 'Pause';
      timer = setInterval(step, 900);
    }

    function stop() {
      if (timer) clearInterval(timer);
      timer = null;
      playBtn.textContent = 'Play';
    }

    function chip(ins, cls) {
      var c = h('div', 'hx-chip ' + (cls || ''));
      c.appendChild(h('span', 'hx-chip-asm', ins[0]));
      c.appendChild(h('span', 'hx-chip-cls', ins[1] + ' \u2192 slot ' + CLS_SLOTS[ins[1]].slice().sort().join('/')));
      return c;
    }

    function render() {
      var ex = PACKS[key];
      Array.prototype.forEach.call(tabs.children, function (b) {
        b.classList.toggle('hx-on', b.dataset.key === key);
      });
      title.textContent = '{ ' + ex.insns.map(function (i) { return i[0]; }).join('; ') + ' }';

      queue.textContent = '';
      queue.appendChild(h('div', 'hx-col-h', 'Instructions'));
      ex.insns.forEach(function (ins, i) {
        if (i < placed && assign[i] !== null) return;
        var bad = i < placed && assign[i] === null;
        queue.appendChild(chip(ins, bad ? 'hx-chip-bad' : ''));
      });

      grid.textContent = '';
      [3, 2, 1, 0].forEach(function (sl) {
        var box = h('div', 'hx-slotbox');
        box.appendChild(h('div', 'hx-slot-h', 'Slot ' + sl));
        box.appendChild(h('div', 'hx-slot-cls', SLOT_CLASSES[sl]));
        var idx = assign.indexOf(sl);
        if (idx !== -1 && idx < placed) {
          box.classList.add('hx-full');
          box.appendChild(chip(ex.insns[idx], 'hx-chip-in'));
        } else {
          box.appendChild(h('div', 'hx-slot-free', 'free'));
        }
        grid.appendChild(box);
      });

      var failed = assign.slice(0, placed).indexOf(null) !== -1;
      out.className = 'hx-asmout';
      if (!placed) {
        out.textContent = '$ llvm-mc -triple=hexagon -mcpu=hexagonv73 -filetype=obj';
      } else if (failed) {
        out.classList.add('hx-asmout-bad');
        out.textContent = 'No slot left that this instruction can use.\n' + ex.err;
      } else if (done()) {
        out.classList.add('hx-asmout-ok');
        out.textContent = ex.ok;
      } else {
        out.textContent = 'placed ' + placed + ' of ' + ex.insns.length;
      }
    }

    reset();
  }

  var MOUNTS = { packet: mountPacket, event: mountEvent, slots: mountSlots };

  function init() {
    Array.prototype.forEach.call(document.querySelectorAll('.hx-widget[data-hx]'), function (el) {
      if (el.dataset.hxMounted) return;
      var fn = MOUNTS[el.dataset.hx];
      if (!fn) return;
      el.dataset.hxMounted = '1';
      el.textContent = '';
      fn(el);
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
