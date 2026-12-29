---
title: "Hexagon hardware loops: loop0, LC0 and who saves them"
date: 2026-12-28 12:00:00 +0530
categories: [Hexagon, Architecture]
tags: [hexagon, isa, vliw, llvm, qemu, linux, zephyr, arm, riscv, xtensa]
description: >-
  How Hexagon zero-overhead loops work: loop0/loop1, SA0/LC0, the loop-end parse bits, sp2loop0, who saves LC0, and how Arm, Xtensa and PowerPC compare.
widgets: [hexagon]
image:
  path: /assets/img/posts/hexagon-hardware-loops/og.png
  alt: "Encoding of a one-instruction packet ending in :endloop0, padded with a nop, from llvm-mc 22"
---

## TL;DR

Hexagon can run a loop with **zero branch instructions**. `loop0(start, count)` loads
two registers, `SA0` (start address) and `LC0` (loop count). You tag the last packet of
the body with `:endloop0`, and when that packet retires the core checks `LC0`,
decrements it and jumps back to `SA0`. No compare, no branch, no penalty. There's a
second set (`loop1`, `SA1`/`LC1`) for the outer loop.

Sounds simple. Then you use it for a while and find the sharp edges:

- the body **always runs at least once**, even if you ask for 0 trips
- `:endloop0` isn't an instruction at all. It's two bits in the encoding, which is
  why the assembler randomly pads your loop with `nop`s
- `LC0`/`SA0` are caller-saved, so **a call inside a hardware loop can wreck it**.
  Compilers just won't make that loop a hardware loop, and kernels have to save these
  regs (plus `USR`) on every exception

The [HVM post]({% post_url 2026-12-27-hexagon-isa-and-the-hexagon-vm %}) gave hardware
loops one paragraph. This is the long version. Everything below is checked against
the V73 manual, `llvm-mc`/clang 22.1 and QEMU's Hexagon target, and at the end
there's a comparison with how Arm, Xtensa, PowerPC and RISC-V handle the same problem.

Hover any dotted-underlined word if the jargon gets thick.

## The two-line version

```text
	loop0(.Lbody, #3)          // SA0 = &.Lbody, LC0 = 3
.Lbody:
	{ r0 = mpyi(r0, r0) }:endloop0
```

The loop regs are plain control registers (`SA0` = `C0`, `LC0` = `C1`, `SA1` = `C2`,
`LC1` = `C3`), so you can read and write them by hand too: `lc0 = r1`, `r9 = sa1`.
`loopN` is just the shortcut that sets both in one go.

The manual's pseudo-code for the end of the loop fits on one line:

```text
endloop0:  if (LC0 > 1) { PC = SA0; LC0 = LC0 - 1 }
           // otherwise fall through to the next packet
```

Read it twice, b/c most of this post falls out of it:

1. Nobody checks the count when the loop **starts**. The first check is at the end of
   the first trip.
2. The test is `> 1`, not `> 0`. On the last trip `LC0` is 1, the test fails and the
   core falls through **without decrementing**. So after a normal exit `LC0` reads 1,
   not 0.

Here's the loop going packet by packet. Try `count = 0`, that's the fun one.

{% include widget.html name="hexagon-hwloop" fallback="Hardware loop stepper" caption="A `loop0` loop, one frame per packet. Addresses are from `llvm-mc` 22." %}

## Rule 1: the body runs at least once

I didn't want to just trust the pseudo-code, so I ran it on QEMU: a one-packet body,
the trip count in `r2`, and `LC0` read right after the loop.

| count in `r2` | body ran | `LC0` after |
|---:|---:|---:|
| 0 | **1** | 0 |
| 1 | 1 | 1 |
| 2 | 2 | 1 |
| 5 | 5 | 1 |

So a count of 0 means "once". Not "never", and not "4 billion times" either (more on
who *does* do 4 billion later). If 0 is a legit count for you, you need a real branch
around the loop. Zephyr's Hexagon startup code does exactly that before it clears BSS:

```text
	r3 = sub(r1, r0)
	r3 = lsr(r3, #2)        /* number of 4-byte words */
	p0 = cmp.gt(r3, #0)
	if (!p0) jump #_bss_done

	loop0(_bss_loop, r3)
_bss_loop:
	{
		memw(r0++#4) = r2
	} :endloop0
```

Compilers emit the guard too, it's just easy to miss. Here's clang 22
(`-O2 -fno-unroll-loops`) on a boring sum:

```c
int sum(const int *a, unsigned n)
{
	int s = 0;
	for (unsigned i = 0; i < n; i++)
		s += a[i];
	return s;
}
```

```text
sum:
	{ p0 = cmp.eq(r1,#0)                // n == 0: return 0 right away
	  if (p0.new) jumpr:nt r31
	  r0 = #0
	  r2 = r0 }
	{ r3 = add(r1,#-1)                  // the loop runs n - 1 times...
	  p0 = cmp.gtu(r1,#1)
	  r1 = memw(r2++#4) }               // ...b/c a[0] is loaded up front
	{ loop0(.LBB0_2,r3)
	  if (!p0) jump:nt .LBB0_3 }        // n == 1: n - 1 = 0 would still run once
.LBB0_2:
	{ r0 = add(r1,r0)
	  r1 = memw(r2++#4) }:endloop0
.LBB0_3:
	{ r0 = add(r1,r0)
	  jumpr r31 }
```

Two guards, not one. `n == 0` bails early, and `n == 1` jumps over the loop b/c the
rotated loop would need a trip count of 0, which (see above) means 1. Also check the
setup packet: `loop0` and the guard branch share it. Legal, and free.

## Where `:endloop0` actually lives

There's no `endloop` instruction in the encoding. Every 32-bit word spends bits 15:14
on a **parse field**. Normally that just says "more words coming" (`01`) or "end of
packet" (`11`), plus `00` for duplexes. For a loop's last packet the manual reuses
those same bits in the first two words:

| packet | parse bits, word 0 | parse bits, word 1 |
|---|---|---|
| not a loop end | `01` (or `11` if it's the only word) | `01` / `11` |
| last in loop 0 | **`10`** | `01` / `11` |
| last in loop 1 | `01` | **`10`** |
| last in both | **`10`** | **`10`** |

Catch: the packet needs enough words to carry those bits. Two for `endloop0`, and
three for `endloop1`, b/c its flag sits in word 1 and word 1 can't also be the last
word. Packet too short? The assembler pads it. Pick a loop end and an instruction
count and watch the `nop`s show up:

{% include widget.html name="hexagon-loopend" fallback="Loop-end encoding explorer" caption="Real `llvm-mc` 22 encodings for the last packet of a loop. Parse bits are highlighted." %}

That's why `{ r0 = add(r0, #1) }:endloop0` disassembles as
`{ r0 = add(r0,#0x1); nop }:endloop0`. It also explains the manual's flex that one
packet can do **six** things: four instructions in the four slots, plus the
`endloop0` and `endloop1` checks, which don't eat a slot.

### The setup instruction

`loop0` is a CR-class instruction and only runs in slot 3. Same for `loop1`, so you
can't set up both loops in one packet:

```text
	{ loop1(3f, #2); loop0(3f, #5) }
```

```text
note: Instruction can utilize slots: 3
note: Instruction can utilize slots: 3
error: invalid instruction packet: slot error
```

Here's the immediate form, `loop0(.Lbody, #3)`, sitting at address 0 with the loop at 4:

<div class="w-table-wrap"><table class="w-compact">
<thead><tr><th>bits</th><th>31..28</th><th>27..21</th><th>20..16</th><th>15..14</th><th>13</th><th>12..8</th><th>7..5</th><th>4..3</th><th>2</th><th>1..0</th></tr></thead>
<tbody>
<tr><td>field</td><td>ICLASS</td><td>opcode</td><td><span class="w-hl w-hl-amber">U10[9:5]</span></td><td><span class="w-hl w-hl-green">parse</span></td><td>-</td><td><span class="w-hl w-hl-blue">r[8:4]</span></td><td><span class="w-hl w-hl-amber">U10[4:2]</span></td><td><span class="w-hl w-hl-blue">r[3:2]</span></td><td>-</td><td><span class="w-hl w-hl-amber">U10[1:0]</span></td></tr>
<tr><td><code>6900c00b</code></td><td><code>0110</code></td><td><code>1001000</code></td><td><code>00000</code></td><td><code>11</code></td><td><code>0</code></td><td><code>00000</code></td><td><code>000</code></td><td><code>01</code></td><td><code>0</code></td><td><code>11</code></td></tr>
</tbody></table></div>
<p class="w-legend"><span class="w-hl w-hl-amber">count</span> = 3 (<code>#U10</code>, split three ways), <span class="w-hl w-hl-blue">offset</span> = 1 × 4 = +4 bytes from the packet start, <span class="w-hl w-hl-green">11</span> = end of packet.</p>

So two limits:

- **The immediate count is 10 bits**, 0 to 1023. `loop0(1f, #1024)` gets you
  `error: invalid operand for instruction`. Bigger than that, put the count in a reg.
- **The start offset is 7 bits, signed, ×4**, so −256 to +252 bytes. Plenty when
  `loop0` sits right before the body. If the body is further away, the assembler
  quietly adds a constant extender and the setup packet grows a word:

```text
   0:  00004004   { immext(#0x100)
   4:  6900c203     loop0(0x108,#0x3) }
```

## Nesting: two levels, and they can share an end

`loop1` is the outer loop. Clang does this on its own for a row-sum over a 100×200
matrix:

```text
mat:
	{ loop1(.LBB3_1,#100)
	  r2 = #0 }
.LBB3_1:
	{ loop0(.LBB3_2,#199)               // 199, not 200: the first load is peeled
	  r4 = #0
	  r3 = r0 }
	{ r5 = memw(r3++#4) }
.LBB3_2:
	{ r4 = add(r5,r4)
	  r5 = memw(r3++#4) }:endloop0
	{ r3 = add(r5,r4)
	  r0 = add(r0,#800)
	  r2 = add(r2,#1)
	  memw(r1+r2<<#2) = r3.new }:endloop1
```

Both loops can also end on the **same** packet (`:endloop0:endloop1`). The manual
spells out the combined behaviour, and the order is the sane one, inner loop first:

```text
endloop01:  if (LC0 > 1)      { PC = SA0; LC0 = LC0 - 1 }
            else if (LC1 > 1) { PC = SA1; LC1 = LC1 - 1 }
```

Want a third level? Tough, there's no `loop2`. Back to compare-and-branch.

## What you can't put in the last packet

The manual (§8.2.5) has a list of restrictions, and `llvm-mc` catches most of them.
Here's what it says when you try:

| in the `:endloop0` packet | `llvm-mc` 22 says |
|---|---|
| `jump`, `call`, `if (p0) jump`, `dealloc_return` | `Branches cannot be in a packet with hardware loops` |
| `lc0 = r0` | ``register `LC0' modified more than once`` |
| `loop0(1b, #2)` | ``register `SA0' modified more than once`` |
| `trap0(#1)` | ``Instruction is marked `isSolo' and cannot have other instructions in the same packet`` |
| `lc1 = r0` | accepted (and the manual's fine with it) |

The "modified more than once" wording kinda gives away how the assembler models it:
`:endloop0` counts as a write to `LC0` and `SA0`.

It doesn't catch everything though. These are all banned by §8.2.5, and `llvm-mc` 22
assembles every one of them without a peep:

- a **new-value compare-jump** in the setup packet,
  `{ loop0(1f,#3); r1 = add(r0,#1); if (cmp.eq(r1.new,#0)) jump:nt 2f }`
- `dealloc_return` in the setup packet
- writing **`P3`** in the last packet of an `spNloop0` loop (next section)

The manual calls the result undefined. So don't treat "it assembled" as "it's valid".

## `sp2loop0`, `P3` and `USR.LPCFG`

VLIW loops are usually software-pipelined: the load for trip N+2, the multiply for
N+1 and the store for N all go in one packet. That needs a prologue to fill the
pipeline first. The manual's own example has a two-packet prologue and a two-packet
epilogue around a one-packet kernel, i.e. more setup than loop lol.

`p3 = spNloop0(start, count)` (N = 1 to 3) gets rid of the prologue. It's `loop0`,
plus:

- `P3` gets cleared
- `USR.LPCFG` (bits 9:8 of `USR`) gets set to N
- every `endloop0` decrements `LPCFG`, and the one that sees `LPCFG == 1` sets `P3`

You predicate the stores on `P3`, so the first N trips run the loads and the math but
don't store anything. Hit the `sp2loop0` tab in the stepper above to watch it happen.
QEMU agrees with the stepper: for `count = 5` the guarded add runs on trips 3, 4 and 5
(`r1 = 12`).

### A trap: leftover `LPCFG`

`LPCFG` only counts down when an `endloop0` actually fires. So if an `sp2loop0` loop
runs fewer than two trips, it exits with `LPCFG` still non-zero. `loop0` and
`spNloop0` reset `LPCFG` when they set up the next loop, but setting `LC0`/`SA0` by
hand doesn't:

```text
	{ p3 = sp2loop0(1f, #1) }
1:	{ nop; nop }:endloop0          // one trip: LPCFG 2 -> 1, and it stays 1
	p3 = ...                       // p3 = 0
	r0 = #3;    lc0 = r0           // a plain loop, set up by hand
	r0 = ##2f;  sa0 = r0
2:	{ nop; nop }:endloop0          // first endloop0 sees LPCFG == 1 and sets P3
```

On QEMU: `LPCFG after short sp2loop0 = 1; p3 before hand-made loop = 0x0, after = 0xff`.
A loop that never even mentions `P3` changed it anyway. Fair warning, I've only seen
this on QEMU. It matches the manual's pseudo-code exactly, but I haven't confirmed it
on silicon. Either way, `USR` belongs in the saved context right next to `LC0` and
`SA0`.

## Who saves `LC0`?

A running loop is fully described by four regs (plus `USR.LPCFG` and `P3` for the
pipelined kind). Pausing and resuming one is just saving and restoring those regs.
So whose job is that?

### Across a call: nobody, so don't

The ABI treats the loop regs as **caller-saved**, and LLVM doesn't even allocate them
(`HexagonRegisterInfo.cpp` reserves `SA0`–`LC1`, `P3:0` and `USR`). So any function is
free to run its own `loop0` and leave `LC0` at 1. Here's a hand-written 10-trip loop
that calls a function, and the function happens to have a hardware loop inside:

```text
	loop0(1f, #10)
1:	{ r0 = ...; r1 = ... }
	call sq                        // sq() runs its own loop0 and returns with LC0 = 1
	{ count = add(count, #1); nop }:endloop0
```

```text
asked for 10 iterations, got 1
```

Yep. That's why LLVM's `HexagonHardwareLoops` pass just refuses:

```cpp
// Call is not allowed because the callee may use a hardware loop except for
// the case when the call never returns.
if (MI->getDesc().isCall())
  return !TII->doesNotReturn(*MI);
```

So a loop with a call in it gets a plain counter and compare-jump, even when the trip
count is known:

```text
.LBB2_2:
	{ call ext
	  r0 = r17
	  r17 = add(r17,#1) }
	{ r16 = add(r16,#-1)
	  if (!cmp.eq(r16.new,#0)) jump:t .LBB2_2 }
```

Inline asm has to play by the same rule. Linux's `clear_page()` lists `"lc0", "sa0"`
as clobbers, and the Zephyr Hexagon port lists `sa0`–`lc1` and `usr` in the clobber
list for every `trap1` HVM call.

### Across an interrupt: the kernel, always

An interrupt can land in the middle of any loop, and the handler is C code that'll
happily use `loop0` itself. So the event entry path has to save the whole set. Linux
does it in `vm_entry.S` (`lc0`/`sa0`/`lc1`/`sa1` go into `pt_regs` next to `usr` and
`p3:0`), and they're in the signal frame too. The Zephyr Hexagon port does the same in
`event_handlers.S`:

```text
	/* Save hardware loop, modifier, and USR registers.
	 * These are caller-saved and will be clobbered by the C handler.
	 */
	r0 = sa0
	memw(r29+#EVENT_CTX_SA0) = r0
	r0 = lc0
	memw(r29+#EVENT_CTX_LC0) = r0
	...
	r0 = usr
	memw(r29+#EVENT_CTX_USR) = r0
```

Zephyr's cooperative `arch_switch` **doesn't** save them, and that's correct, not a
bug. A cooperative switch is a function call, and a function call already treats them
as trashed. Only the async path (exceptions and interrupts) needs them.

To test the async path end to end I ran a 200,000,000-trip `loop0` under QEMU user
mode, which emulates Linux's signal delivery and signal frame. A 1 ms `SIGALRM` kept
interrupting it, and the handler ran its own hardware loop each time:

```text
asked for 200000000, got 200000000, signal handler (with its own loop0) ran 441 times
```

All 441 interruptions resumed with the right `LC0`. Compare that with the "got 1"
above: same regs, but this time somebody saved them.

## How everyone else does it

Hexagon isn't the only one with zero-overhead loops. DSPs have had them forever, and
even Arm's microcontrollers picked them up. I compiled the same `sum()` with clang 22
(`-O2 -fno-unroll-loops -fno-vectorize`) for a few targets, and read the QEMU and Linux
code for the parts a compiler can't show.

### Arm: Cortex-M low-overhead branches

Armv8.1-M (Cortex-M55, M85) added the **low-overhead branch** extension. Same idea,
different plumbing:

```text
sum:                            // thumbv8.1m.main, -mcpu=cortex-m55
    push      {r7, lr}
    movs      r2, #0
    wls       lr, r1, .LBB0_2   // LR = n; n == 0 skips the loop
.LBB0_1:
    ldr       r1, [r0], #4
    add       r2, r1
    le        lr, .LBB0_1       // if (LR > 1) { LR--; goto .LBB0_1 }
.LBB0_2:
    mov       r0, r2
    pop       {r7, pc}
```

Notice what's missing: the `n == 0` guard. `WLS` ("while loop start") *is* the guard,
it skips the loop when the count is 0. Hexagon has nothing like it, which is why clang
emits that extra `cmp.eq`/`jumpr` up top for Hexagon. Arm also has `DLS` ("do loop
start") with no zero check, and QEMU's model of `LE` uses the exact same test as
`endloop0` (exit if `LR <= 1`, without decrementing), so `DLS` with 0 runs the body
once, just like `loop0`. Same rule, different ISA.

The differences that matter:

- **The counter is `LR`.** A normal register, the link register even. A `bl` overwrites
  it, so LLVM's Arm pass also refuses any loop that might contain a call (or inline
  asm). Exact same rule as Hexagon, for a more obvious reason.
- **`LE` is a real instruction.** It's a branch, and the core is allowed to remember
  the loop (the `LO_BRANCH_INFO` cache) so later trips don't pay for it. The
  architecture lets an implementation throw that cache away *at any time*. QEMU never
  fills it at all.
- **Interrupts are cheap to handle.** Since the cache can be dropped whenever, the
  only state that must survive an exception is `LR`, and Cortex-M stacks `LR` in
  hardware on exception entry anyway. Compare that with Hexagon's four loop regs, `USR`
  and `P3`, all saved by hand.
- **One level.** There's only one `LR`, so there's no `loop1` equivalent.

With MVE turned on, clang goes one step further and uses the tail-predicated form,
`dlstp.32`/`letp`, which handles the leftover elements by masking off vector lanes
instead of running a scalar tail loop. Note the guard comes back, b/c `DLSTP` doesn't
skip on zero:

```text
    cbz       r1, .LBB0_4
    movs      r2, #0
    dlstp.32  lr, r1
.LBB0_2:
    vldrw.u32 q0, [r0], #16
    vaddva.u32 r2, q0
    letp      lr, .LBB0_2
```

### Xtensa: the actual DSP competitor

Cadence's Tensilica HiFi audio DSPs are built on Xtensa, so this is the closest
like-for-like comparison. Xtensa has `LOOP`, `LOOPNEZ` and `LOOPGTZ`, which set three
special registers: `LBEG`, `LEND` and `LCOUNT`. The upstream LLVM 22 release binaries
don't ship the Xtensa backend, so this part is from QEMU's `target/xtensa` and Linux's
`arch/xtensa` rather than compiler output:

- **The loop end is an address, not a flag.** Whenever the PC reaches `LEND` and
  `LCOUNT != 0`, the core decrements `LCOUNT` and jumps to `LBEG`. Hexagon marks the
  one packet in the encoding. Xtensa compares addresses.
- **Count 0 is scary.** `LOOP` sets `LCOUNT = count - 1`, so a count of 0 wraps to
  `0xffffffff` and the body runs 2<sup>32</sup> times. That's the "4 billion" from
  earlier. `LOOPNEZ` and `LOOPGTZ` exist so you can skip the loop on 0 (or ≤ 0), and
  Linux's `memset`/`memcpy` use `loopnez` everywhere.
- **The kernel has to be careful.** B/c the loop end is address-based, any code
  passing `LEND` with a live `LCOUNT` would loop. Linux's exception entry saves
  `LCOUNT` and zeroes it in one go (`xsr a2, lcount` with `a2 = 0`), then saves `LBEG`
  and `LEND` into `pt_regs`. And `sigreturn` refuses a signal frame whose `LBEG`/`LEND`
  point into the kernel while `LCOUNT > 0`, b/c otherwise userspace could make the
  kernel jump wherever it liked. Hexagon's loop end is in the encoding, so it doesn't
  have that problem.
- **One level.** One set of `LBEG`/`LEND`/`LCOUNT`.

### PowerPC: the count register

PowerPC has had a counter-driven branch since forever: `mtctr` loads `CTR`, and
`bdnz` decrements it and branches while it's non-zero.

```text
sum:                            // powerpc64le
    cmplwi    4, 0
    beq       0, .LBB0_4        // n == 0 guard, otherwise bdnz wraps
    mtctr     4                 // CTR = n
    addi      5, 3, -4
    li        3, 0
.LBB0_2:
    lwzu      4, 4(5)
    add       3, 4, 3
    bdnz      .LBB0_2           // CTR--; if (CTR != 0) goto .LBB0_2
```

It's not zero-overhead in the Hexagon sense (`bdnz` is a real branch that the
predictor has to deal with), but it frees up a general-purpose reg and the compare.
Same story with calls: `CTR` is volatile across calls in the ABI, and LLVM's
`PPCCTRLoops` treats any call as a `CTR` clobber. clang 22's `calls()` loop on PowerPC
is a plain `addi`/`cmpldi`/`bc`, just like on Hexagon. `CTR` lives in `pt_regs` like
any other reg.

### RISC-V, AArch64, x86: no hardware loops

Base RISC-V has nothing. clang 22 turns `sum()` into a plain pointer compare and
`bne`. Some cores add their own: OpenHW's CV32E40P has a custom CORE-V hardware-loop
extension, but while LLVM 22 ships a bunch of CORE-V extensions (`xcvalu`, `xcvmac`,
`xcvmem`, ...), the hardware-loop one isn't among them. AArch64 and x86 don't bother
either. Their big out-of-order cores predict a backwards branch basically for free.
x86 even has a `LOOP` instruction, and compilers don't touch it.

### Side by side

| | Hexagon | Arm v8.1-M | Xtensa | PowerPC |
|---|---|---|---|---|
| setup | `loop0`/`loop1` | `DLS`/`WLS` | `LOOP`/`LOOPNEZ`/`LOOPGTZ` | `mtctr` |
| loop end | 2 parse bits, no instruction | `LE` instruction | PC reaches `LEND` | `bdnz` instruction |
| counter | `LC0`/`LC1` (control regs) | `LR` | `LCOUNT` | `CTR` |
| count = 0 | runs **once** | `WLS` skips, `DLS` runs once | `LOOP` runs **2<sup>32</sup>** times, `LOOPNEZ` skips | **2<sup>64</sup>** trips, so guard it |
| levels | 2 | 1 | 1 | 1 |
| call inside loop | LLVM refuses | LLVM refuses | (not tested) | LLVM refuses |
| saved on exception | `SA0`–`LC1`, `USR`, `P3`, by software | `LR`, stacked by hardware | `LBEG`/`LEND`/`LCOUNT`, by software | `CTR`, by software |

Hexagon's version is the most "free" (zero instructions at the loop end, two levels,
works inside a packet), and the price is the most state to save and the weirdest
encoding rules. Arm's is the most interrupt-friendly. Xtensa's zero-count behaviour is
the one most likely to ruin your day.

## Stuff I noticed along the way

**1. `LC0` doesn't end at 0.** After a normal exit it's 1. The only way to see 0 is to
start with 0. If you read `LC0` to figure out how far a loop got (in an exception
handler, say), plan for that.

**2. A loop end can be bigger than the code you wrote.** A one-instruction
`:endloop1` body takes three words, b/c the flag needs a second word that isn't the
last one. If you're counting bytes for alignment (`.falign`) or for the ±256-byte
`loop0` range, count the padding too.

**3. The setup packet is a great place to hide work.** `loop0` takes slot 3 but leaves
the other three free. Clang stuffs the guard branch and reg copies in there, so the
setup costs no extra packet.

**4. `loop0` and `loop1` can't share a packet,** since both are slot-3 only. A nested
loop needs at least two setup packets, and clang puts the inner setup inside the outer
body anyway.

**5. The assembler checks the end packet carefully and the setup packet barely at
all.** It rejects every branch next to `:endloop0`, but happily takes a new-value
compare-jump or `dealloc_return` next to `loop0`, both of which §8.2.5 bans.

**6. Pipelined loops carry extra state.** With `sp1loop0`–`sp3loop0`, `USR.LPCFG`
and `P3` are part of the loop. Saving only `LC0`/`SA0` isn't enough, and a leftover
`LPCFG` can flip `P3` in some later loop that never asked for it.

**7. Everyone lands on the same compiler rule.** Hexagon, Arm and PowerPC all keep
their loop counter in a reg a call can clobber, and LLVM has the same "no calls in the
loop" check in all three backends. I didn't expect it to be that consistent tbh.

## Takeaways

- A Hexagon hardware loop is four regs and two parse bits. The branch is free, but the
  body always runs once and `LC0` stops at 1.
- `:endloop` lives in the encoding, so loop ends have a minimum size (2 words for
  `loop0`, 3 for `loop1`) and the assembler pads them.
- `SA0`/`LC0`/`SA1`/`LC1`, `USR` and `P3` are caller-saved: no hardware loop around a
  call, a clobber list on inline asm, and a full save on every exception entry.
- A clean `llvm-mc` run isn't proof the code is valid. §8.2.5 bans more than the
  assembler checks.
- Every ISA with a loop counter has its own zero-count rule. Hexagon runs once, Xtensa
  `LOOP` runs 4 billion times, Arm `WLS` skips. Know which one you're on.

## References

- *Qualcomm Hexagon V73 Programmer's Reference Manual*, 80-N2040-53 Rev. AB:
  [PDF](https://docs.qualcomm.com/bundle/publicresource/80-N2040-53_REV_AB_Qualcomm_Hexagon_V73_Programmers_Reference_Manual.pdf).
  §2.2.2 loop registers, §2.2.3 `USR.LPCFG`, §8.2 hardware loops (§8.2.4 pipelined
  loops, §8.2.5 restrictions), §10.6 loop packets, §11.2 CR (`loopN`, `spNloop0`,
  `endloopN` behaviour and encodings).
- LLVM: [`HexagonHardwareLoops.cpp`](https://github.com/llvm/llvm-project/blob/main/llvm/lib/Target/Hexagon/HexagonHardwareLoops.cpp)
  (when clang makes a hardware loop), `HexagonRegisterInfo.cpp` (reserved loop
  registers), [`ARMLowOverheadLoops.cpp`](https://github.com/llvm/llvm-project/blob/main/llvm/lib/Target/ARM/ARMLowOverheadLoops.cpp)
  and `ARMTargetTransformInfo.cpp` (Arm), `PPCCTRLoops.cpp` (PowerPC). Encodings and
  errors are from `llvm-mc` 22.1.8, compiler output from clang 22.1.8 with
  `-O2 -fno-unroll-loops` (`--target=hexagon -mcpu=hexagonv73` for Hexagon).
- QEMU [`target/hexagon`](https://github.com/qemu/qemu/tree/master/target/hexagon):
  `gen_endloop0()` and friends in `genptr.c`. The runs above used `qemu-hexagon` 11.1
  in user mode, linked against musl. Also `target/arm/tcg/translate.c` (`trans_WLS`,
  `trans_LE`) and `target/xtensa/translate.c` (`translate_loop`,
  `gen_check_loop_end`).
- Linux [`arch/hexagon`](https://github.com/torvalds/linux/tree/master/arch/hexagon):
  `kernel/vm_entry.S` (save/restore), `kernel/signal.c` (signal frame),
  `include/asm/page.h` (`clear_page`). And
  [`arch/xtensa`](https://github.com/torvalds/linux/tree/master/arch/xtensa):
  `kernel/entry.S`, `kernel/signal.c`, `lib/memset.S`.
- *Armv8-M Architecture Reference Manual*, Arm DDI 0553:
  [developer.arm.com](https://developer.arm.com/documentation/ddi0553/latest/)
  (low-overhead branch extension, `LO_BRANCH_INFO`).
- The earlier post: [Hexagon, from the packet up]({% post_url 2026-12-27-hexagon-isa-and-the-hexagon-vm %}).
