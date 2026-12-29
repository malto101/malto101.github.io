---
title: "Reading Hexagon asm you didn't write"
date: 2026-12-30 12:00:00 +0530
categories: [Hexagon, Toolchain]
tags: [hexagon, asm, llvm, qemu, linux, zephyr, minivm]
description: >-
  How I read Hexagon assembly: start with tiny compiler output, then cold-read real code from Linux, Zephyr and minivm, and check every guess with LLVM and QEMU.
widgets: true
---

## TL;DR

Reading asm is a separate skill from writing it, and on Hexagon it has a twist: every
packet runs at once, so you can't read it top to bottom like C. What works for me:

- **Start tiny.** Compile five one-line C functions and read what clang makes. You learn
  the calling convention and the packet tricks with the answer key right next to you.
- **Then read real code cold.** Pick someone else's file, ignore the comments, and write
  pseudo-C packet by packet. Here that's Linux's `__hexagon_udivsi3` (no comments at
  all), Zephyr's context switch and minivm's `trap1` fast path.
- **Never trust your reading until you've run it.** `llvm-mc` tells you if a packet is
  even legal, `llvm-objdump -r` tells you where a call really goes, and
  `qemu-hexagon -d cpu` shows you every register after every packet.
  lldb on top of `qemu-hexagon -g` lets you stop and poke at it.

The big lesson from the real code: the asm itself is rarely the hard part. The hard part
is the context that lives somewhere else, in a header with offsets, in a C file that
builds a fake stack frame, in a Makefile that pins a register.

## How I got here

<!-- CHECK (Dhruv): this section is your story, reword it so it's true to how it went -->

Most of what I do on Hexagon is in code I didn't start. Brian Cain
([androm3da](https://github.com/androm3da)) landed the
[Zephyr Hexagon port](https://github.com/zephyrproject-rtos/zephyr/commit/5761d7d7077a368c164d01aba959e47a88b65564)
on 2026-05-12 and he wrote most of the asm in
[minivm](https://github.com/qualcomm/hexagonMVM), the reference HVM monitor. My first
commit to Zephyr's `switch.S` is from 2026-09-28. Before I could change that file I had
to understand it, and before that I had to be able to read Hexagon asm at all.

My first attempts went the obvious way: open the `.S`, read it line by line, look up
every instruction I didn't know in the PRM. That works on Arm or RISC-V. On Hexagon it
gets you wrong answers, because a packet like `{ r1:0 = combine(r0,r4); r4 = r1 }` is not
two steps. Both halves read the *old* `r1`. Reading it as two steps gives you a different
program.

So I changed how I read it. Small, known programs first, then real code with a method,
and a tool to check every guess. The rest of this post is that.

## The cheat sheet

You need very little to get going. This is what I keep in my head:

| what | where |
|---|---|
| arguments | `r0`–`r5`, more on the stack |
| return value | `r0` (or `r1:0` for 64-bit) |
| callee-saved | `r16`–`r27` |
| stack, frame, link | `sp` = `r29`, `fp` = `r30`, `lr` = `r31` |
| return | `jumpr r31`, or `dealloc_return` if there's a frame |

The PRM doesn't have a calling convention chapter. The table above comes from LLVM's
[`HexagonCallingConv.td`](https://github.com/llvm/llvm-project/blob/release/22.x/llvm/lib/Target/Hexagon/HexagonCallingConv.td),
which is the thing the compiler actually follows.

And the reading rules:

- **A packet is `{ ... }` and it all happens at once.** Every instruction reads the
  register values from *before* the packet. Order inside the braces means nothing.
- **`.new` is the exception.** `p0.new` or `r2.new` means "the value produced earlier in
  this same packet".
- **Pairs are high:low.** `r1:0` is `r1` (high word) and `r0` (low word). `memd` loads
  and stores a pair.
- **`##` means a 32-bit immediate**, which costs an extra `immext` word in front.
- **`allocframe(#n)` pushes `fp` and `lr` and moves `sp` down by `n + 8`.** It's the
  function prologue in one instruction (PRM §7.5). `dealloc_return` undoes it and
  returns.
- **The disassembler prints instructions in encoding order**, not the order the source
  had them. Since order inside a packet doesn't matter that's fine, but it means a
  listing and its source can look different.

## Small sets first

Here's the warmup file. Five functions, nothing clever:

```c
struct pt { int x, y, z; };

int add3(int a, int b, int c) { return a + b + c; }
int get_z(struct pt *p) { return p->z; }
int clamp0(int v) { return v < 0 ? 0 : v; }

int sum(const int *a, int n)
{
	int s = 0;
	for (int i = 0; i < n; i++)
		s += a[i];
	return s;
}

int helper(int);
int twice(int v) { return helper(v) + helper(v + 1); }
```

Built with clang 22.1.8 at `-O2 -fno-unroll-loops` (unrolling makes `sum` four times
longer and teaches nothing new):

```sh
clang --target=hexagon-unknown-linux-musl -mcpu=hexagonv73 -O2 -fno-unroll-loops -c small.c
llvm-objdump -d --no-show-raw-insn --print-imm-hex small.o
```

### add3, get_z, clamp0

```
00000000 <add3>:
       0: { 	r2 += add(r1,r0) }
       4: { 	r0 = r2; 	jumpr r31 }

00000010 <get_z>:
      10: { 	r0 = memw(r0+#0x8); 	jumpr r31 }

00000020 <clamp0>:
      20: { 	r1 = #0x0 }
      24: { 	r0 = max(r0,r1)
      28:   	jumpr r31 }
```
{: .asm}

Things to see:

- `add3` has `a`, `b`, `c` in `r0`, `r1`, `r2`. Hexagon has a three-input
  add-accumulate, `r2 += add(r1,r0)`, so the whole sum is one instruction.
- The `;` between two instructions on one line is how `llvm-objdump` shows a
  **duplex**, two 16-bit instructions in one 32-bit word. `r0 = r2; jumpr r31` is a
  single word. You read it the same as two lines.
- `jumpr r31` shares a packet with the last bit of work. A return doesn't cost its own
  packet.
- `get_z` loads at offset 8 because `z` is the third `int`. Struct offsets are the first
  "context" you'll have to supply when reading real code.
- `clamp0` is `max(v, 0)`. No branch. Hexagon has a lot of these, and when you see
  `max`, `min`, `mux` or a predicated op, the C was often an `if` or a `?:`.
- The `nop` packets after each function (I cut them here) are just padding to the next
  16-byte boundary.

### sum, a loop

```
00000030 <sum>:
      30: { 	p0 = cmp.gt(r1,#0x0)
      34:   	if (!p0.new) jumpr:nt r31
      38:   	r0 = #0x0; 	r2 = r0 }
      3c: { 	r3 = add(r1,#-0x1)
      40:   	p0 = cmp.gtu(r1,#0x1)
      44:   	r1 = memw(r2++#0x4) }
      48: { 	loop0(0x50,r3)
      4c:   	if (!p0) jump:nt 0x58 <sum+0x28> }
      50: { 	r0 = add(r1,r0)
      54:   	r1 = memw(r2++#0x4) }  :endloop0
      58: { 	r0 = add(r1,r0)
      5c:   	jumpr r31 }
```
{: .asm}

This is where reading line by line breaks. Look at the first packet:

- `p0 = cmp.gt(r1,#0x0)` computes `n > 0`, and `if (!p0.new) jumpr:nt r31` uses it in
  the same packet thanks to `.new`. So `if (n <= 0) return`.
- `r0 = #0x0` sets the return value to 0 **in the same packet as the return**. If we
  leave, we return 0.
- `r2 = r0` copies the pointer `a` to `r2`. It reads the *old* `r0` (the pointer), not
  the 0 written next to it. Line-by-line reading gets this wrong.

Then the loop. My pseudo-C for it:

```c
if (n <= 0) return 0;
s = 0; p = a;
t = *p++;                 // first load, pulled out of the loop
if (n > 1) {
	for (k = n - 1; k; k--) {   // loop0, LC0 = n - 1
		s += t;
		t = *p++;           // load the next one while adding this one
	}
}
return s + t;
```

The compiler peeled the first load out so the body can add one element while loading
the next, both in one packet. The last add happens after the loop. And there's a guard
for `n == 1` because a `loop0` with a count of 0 still runs the body once. I wrote about
that in the [hardware loops post](/posts/hexagon-hardware-loops/). The `p0` from the
second packet is still live in the third, which is why `if (!p0)` has no `.new`.

### twice, a call and a frame

```
00000060 <twice>:
      60: { 	call 0x60 <twice>
      64:   	r16 = r0
      68:   	memd(r29+#-0x10) = r17:16; 	allocframe(#0x8) }
      6c: { 	call 0x6c <twice+0xc>
      70:   	r17 = r0; 	r0 = add(r16,#1) }
      74: { 	r0 = add(r0,r17)
      78:   	r17:16 = memd(r29+#0x0); 	dealloc_return }
```
{: .asm}

Two surprises here.

**The calls point at themselves.** `call 0x60 <twice>` is not recursion. This is an
object file and the call hasn't been linked yet, so the offset is 0 and the disassembler
shows the call's own address. `-r` shows what's really there:

```
      60: { 	call 0x60 <twice>
			00000060:  R_HEX_B22_PCREL	helper
```
{: .asm}

If you're reading a `.o`, always pass `-r`.

**The whole prologue is one packet.** Taking the first packet apart:

- `allocframe(#0x8)` pushes `fp` and `lr` at `sp - 8` and sets `sp` to `sp - 16`.
- `memd(r29+#-0x10) = r17:16` saves the callee-saved pair at the *old* `sp - 16`, which
  is the *new* `sp + 0`. Both read the old `r29`.
- `r16 = r0` keeps `v` in a callee-saved register so it survives the call. The `memd`
  next to it stores the *old* `r16`, which is what the caller wants back.
- `call helper` with `r0` still `v`. The call happens after the packet, and `allocframe`
  saved the old `lr` before `call` overwrote it.

In the second packet, `r17 = r0` grabs the first result and `r0 = add(r16,#1)` sets up
`v + 1` as the argument, in the same packet as the call. Then the last packet adds the
two, restores `r17:16` from `sp + 0` and returns.

`clang -S` agrees and labels it for you:

```
	{
		call helper
		r16 = r0
		memd(r29+#-16) = r17:16
		allocframe(#8)
	}                                       // 8-byte Folded Spill
```
{: .asm}

This is why I start small. In five functions you've seen the ABI, duplexes, `.new`, old
values in a packet, a hardware loop with a peeled load and a one-packet prologue. When
those show up in real code you recognize them instead of decoding them.

## The method

When I open a file I didn't write, this is the routine:

1. **Find the edges.** Labels, `.globl`, `.size`, every `jumpr r31` and
   `dealloc_return`. Now you know where functions start and stop.
2. **Ins and outs from the ABI.** `r0`–`r5` coming in, `r0` going out. If the function
   touches `r16`–`r27` it has to save them, so look for the `memd` that does.
3. **Keep a register table.** One column per register, one row per packet. Write the
   meaning, not the value: "remainder", "quotient bit", "pointer to old thread".
4. **One line of pseudo-C per packet**, computed from the old values. Then clean it up
   into something that reads like C.
5. **Find the context.** Every `#SOMETHING` offset, every magic number. Where's it
   defined? Who calls this and what did they set up?
6. **Run it.** Assemble it, trace it, compare against what your pseudo-C says.

Step 6 is the one people skip and it's the one that catches mistakes.

## Real code, no comments: Linux's udivsi3

Hexagon has no integer divide instruction. When C divides, the compiler calls a helper.
Linux has its own copy in
[`arch/hexagon/lib/udivsi3.S`](https://github.com/torvalds/linux/blob/v7.4/arch/hexagon/lib/udivsi3.S)
(v7.4). It's five packets and there's not a single comment in it. Perfect.

I assembled it on its own (renamed to `linux_udivsi3` so it doesn't clash with
compiler-rt), linked it into a test and disassembled it:

```
{ r2 = cl0(r0); r3 = cl0(r1); r5:4 = combine(#0x1,#0x0); p0 = cmp.gtu(r1,r0) }
{ r6 = sub(r3,r2); r1:0 = combine(r0,r4); r4 = r1; if (p0) jumpr r31 }
{ loop0(0x20e64,r6); r3:2 = vlslw(r5:4,r6) }
{ r3:2 = vlsrw(r3:2,#0x1); p0 = cmp.gtu(r2,r1)
  if (!p0.new) r1 = sub(r1,r2); if (!p0.new) r0 = add(r0,r3) } :endloop0
{ p0 = cmp.gtu(r2,r1); jumpr r31; if (!p0.new) r0 = add(r0,r3) }
```
{: .asm}

Going through it with the method. In: `r0 = n` (dividend), `r1 = d` (divisor). Out:
`r0` = quotient.

**Packet 1.** `cl0` is count leading zeros (PRM §11.10.2), the `clz` you may know from
C's `__builtin_clz`. So `r2 = clz(n)`,
`r3 = clz(d)`. `r5:4 = combine(#1,#0)` means `r5 = 1`, `r4 = 0`
(`combine` is in §11.1.2). `p0 = d > n`.

**Packet 2.** This is the one that needs the old-values rule.

- `r6 = clz(d) - clz(n)`, the number of bits to shift `d` left to line it up under `n`.
- `r1:0 = combine(r0,r4)` makes `r1 = old r0 = n` and `r0 = old r4 = 0`.
- `r4 = r1` makes `r4 = old r1 = d`.
- `if (p0) jumpr r31` returns early if `d > n`, and since `r0` was just set to 0, that
  returns 0.

So in one packet: `r1` becomes the running remainder, `r0` the quotient, `r4` the
divisor, and the trivial case is gone. Read it line by line and you'd think `r4 = r1`
copies `n` into `r4`. It doesn't.

**Packet 3.** `vlslw` shifts both words of a pair left (§11.10.8). `r5:4` is `1:d`, so
`r3 = 1 << shift` (the quotient bit) and `r2 = d << shift`. `loop0` runs the next packet
`shift` times.

**Packet 4, the loop.** Shift both right by one. If `r2 <= r1`, subtract it from the
remainder and add the bit to the quotient.

**Packet 5.** One more compare for the last bit, return.

Now the trap. Read packet 4 top to bottom, the way it's printed, and you get this:

```c
unsigned udiv(unsigned n, unsigned d)
{
	if (d > n)
		return 0;
	int shift = clz(d) - clz(n);
	unsigned rem = n, q = 0;
	unsigned bit = 1u << shift, div = d << shift;
	do {                        /* loop0 runs at least once */
		bit >>= 1; div >>= 1;
		if (div <= rem) { rem -= div; q += bit; }
	} while (--shift > 0);
	if (div <= rem)
		q += bit;
	return q;
}
```

That's wrong. It shifts *before* comparing, so the first compare would be with
`d << (shift - 1)` and the bit `1 << shift` would never be tested. It even gets
100 / 7 right, which is how this kind of mistake survives. Try 15 / 1 and it says 8.

The `vlsrw` result isn't visible to the `cmp.gtu` in the same packet. `cmp.gtu(r2,r1)` reads the *old*
`r2`, and so do the `sub` and the `add`. The compare uses the value from before the
shift, and the shift is for the next trip. The loop really is:

```c
	do {
		if (div <= rem) { rem -= div; q += bit; }
		bit >>= 1; div >>= 1;
	} while (--shift > 0);
```

Same old-values rule as packet 2, just easier to miss because nothing in the packet
looks like a swap. Here it is running on 100 / 7, from a QEMU trace:

{% include widget.html name="timeline" data="udivsi3" fallback="udivsi3 stepper" caption="Linux `__hexagon_udivsi3` computing 100 / 7, one stop per packet. Values from `qemu-hexagon` 11.1.4 `-d cpu`, built with clang 22.1.8." %}

The trick is that `clz(d) - clz(n)` lines up the top bits but can guess one too high
(112 > 100 on the first trip). The loop just eats that trip.

### Checking it

My pseudo-C is a guess until it's tested. I linked the routine into a small program
that compares it with C's `/` and ran it under `qemu-hexagon` 11.1.4 user mode:

- 1,000,000 random pairs: all match
- edge cases: 100/7 = 14, 5/5 = 1, 4/5 = 0, 0xffffffff/1 = 0xffffffff,
  0xffffffff/0xffffffff = 1, 0x80000000/3 = 715827882, 7/0x80000000 = 0. All match

And the case nobody tests: divide by zero. There's no check in the code. 100/0 returns
**255** and 0/0 returns **1**. Both fall straight out of the pseudo-C:

- **100/0.** `clz(0) = 32` and `clz(100) = 25`, so the shift is 7. Every compare
  against 0 passes, so the loop adds 128, 64, 32, 16, 8, 4, 2 and the tail adds 1.
  That's 255.
- **0/0.** `d > n` is false and the shift is 0. `loop0` with a count of 0 still runs
  once, so the loop adds 1 (and `bit` becomes 0), then the tail adds 0. That's 1.

When you can predict the weird outputs from your reading, you've actually understood
it.

## Real code with context: Zephyr's context switch

Next, the original
[`arch/hexagon/core/switch.S`](https://github.com/zephyrproject-rtos/zephyr/blob/5761d7d7077a368c164d01aba959e47a88b65564/arch/hexagon/core/switch.S)
from Brian's port commit. It has comments, and the asm is easy. Trimmed:

```
SECTION_FUNC(TEXT, z_hexagon_arch_switch)
	{ r29 = add(r29, #-SWITCH_FRAME_SIZE) }
	{ memd(r29+#SWITCH_R1716) = r17:16
	  memd(r29+#SWITCH_R1918) = r19:18 }
	...                                     /* r21:20 .. r27:26 the same */
	{ memd(r29+#SWITCH_FP_LR) = r31:30 }
	{ memw(r1) = r29 }
	{ r29 = r0 }
	{ r17:16 = memd(r29+#SWITCH_R1716)
	  r19:18 = memd(r29+#SWITCH_R1918) }
	...
	{ r31:30 = memd(r29+#SWITCH_FP_LR) }
	{ r29 = add(r29, #SWITCH_FRAME_SIZE)
	  jumpr r31 }
```
{: .asm}

Push the callee-saved regs and `r31:30`, store `sp` through `r1`, load `sp` from `r0`,
pop, return. There's also a `ugp` save when TLS is on. You can read every line and
still not know what it does, because the questions are all outside the file:

- **What's in `r0` and `r1`?** `kernel_arch_func.h` declares
  `z_hexagon_arch_switch(void *switch_to, void **switched_from)`. Zephyr's
  [`kernel_arch_interface.h`](https://github.com/zephyrproject-rtos/zephyr/blob/e9b9464cc798b76da369a4a03328531940284f2c/kernel/include/kernel_arch_interface.h)
  explains the contract. A **switch handle** is whatever the arch wants it to be, and
  "the simplest implementation" is to push state on the stack and use the resulting `sp`
  as the handle. That's exactly what this does. `memw(r1) = r29` hands out the old
  thread's handle, `r29 = r0` takes the new one.
- **Why is the store to `r1` after all the saves?** The same header says on SMP the
  store through the second pointer is the signal that the old thread is fully saved.
  Move it up and another CPU could pick up a half-saved thread.
- **What are the offsets?**
  [`switch_frame.h`](https://github.com/zephyrproject-rtos/zephyr/blob/5761d7d7077a368c164d01aba959e47a88b65564/arch/hexagon/include/switch_frame.h):
  `r17:16` at 0x00 up to `r27:26` at 0x28, `fp:lr` at 0x30, `ugp` at 0x38. The frame is
  0x40 with TLS, 0x38 without.
- **Where does a brand new thread go?** This is the one you can't get from the `.S` at
  all. A new thread has never been switched out, so who pushed its frame? The answer is in
  [`thread.c`](https://github.com/zephyrproject-rtos/zephyr/blob/5761d7d7077a368c164d01aba959e47a88b65564/arch/hexagon/core/thread.c).
  `arch_new_thread()` builds a **fake** switch frame: `r16` = entry, `r17`–`r19` =
  the three args, `fp` = 0 and `lr` = `z_hexagon_thread_start`. So the first switch
  into a thread "returns" into a function it never called.

And `z_hexagon_thread_start` is where the HVM shows up:

```
SECTION_FUNC(TEXT, z_hexagon_thread_start)
	{ r0 = #1 }
	trap1(#HEXAGON_VM_vmsetie)
	{ r0 = r16
	  r1 = r17 }
	{ r2 = r18
	  r3 = r19 }
	{ jump ##z_thread_entry }
```
{: .asm}

`HEXAGON_VM_vmsetie` is 3 in `hexagon_vm.h`. That's `vmsetie(1)`, turn interrupts on,
a call into the hypervisor (HVM spec 80-NB419-3). The PRM lists it under §11.9.1 as
`trap1(Rx,#u8)` with `#u == 3` handled as a virtual instruction. Then the fake frame's
`r16`–`r19` become the arguments to `z_thread_entry`, and `##` is a jump with a full
32-bit target.

Why is `trap1` in its own packet and not `{ r0 = #1; trap1(#3) }`? I asked `llvm-mc`
(22.1.8, `-mcpu=hexagonv73`) instead of guessing:

```
error: register `R0' modified more than once
error: Instruction is marked `isSolo' and cannot have other instructions in the same packet
```

Two reasons. `trap1(#3)` is really `trap1(r0,#3)`, which writes `r0`. And it's `isSolo`,
it must be alone in its packet.

<!-- CHECK (Dhruv): true? -->
I later rewrote a lot of this file (from 2026-09-28 on, ending with "keep switch context
in the thread struct" on 2026-12-09, which switches to the other kind of handle the
header describes). I couldn't have done any of that without reading the original first.

### Same job, different author: Linux's __switch_to

Linux does the same thing in
[`arch/hexagon/kernel/vm_switch.S`](https://github.com/torvalds/linux/blob/v7.4/arch/hexagon/kernel/vm_switch.S),
written in 2010–2011. It's a useful comparison because it looks completely different:

```
	allocframe(#(_SWITCH_STACK_SIZE - 8));
	memd(R29+#(_SWITCH_R2726))=R27:26;
	...
	R29 = memw(R1 + #(_TASK_STRUCT_THREAD + _THREAD_STRUCT_SWITCH_SP));
	...
	{
	    /* THREADINFO_REG is currently one of the callee-saved regs
	     * above, and so be sure to re-load it last.
	     */
	    THREADINFO_REG = memw(R1 + #_TASK_THREAD_INFO);
	    R31:30 = memd(R29+#_SWITCH_FP);
	}
	{
	    R29 = add(R29,#_SWITCH_STACK_SIZE);
	    jumpr R31;
	}
```
{: .asm}

Things that look odd until you know why:

- **Uppercase registers and `;` at the end of lines.** Outside braces, each line is its
  own packet. `memd(...)=R27:26;` is one packet with one instruction. Same ISA, very
  different look.
- **`allocframe(#(SIZE - 8))`.** The comment calls it "sneaky". `allocframe` pushes `fp`
  and `lr` itself and adds 8 to the size, so passing `SIZE - 8` makes the frame exactly
  the size of the switch stack struct, with `fp:lr` already stored in the slot at the
  top. It saves a store.
- **It uses `allocframe` but not `dealloc_return`.** It reloads `R31:30` by hand and adds
  the size back. Asymmetric on purpose, because by then `R29` is the *next* thread's
  stack.
- **`THREADINFO_REG`** isn't a register name. It's a macro, and the definition isn't in
  any header. It's in
  [`arch/hexagon/Makefile`](https://github.com/torvalds/linux/blob/v7.4/arch/hexagon/Makefile):
  `TIR_NAME := r19`, passed as `-DTHREADINFO_REG=r19` and `-ffixed-r19` so the compiler
  never touches it. So `r19` gets restored with `r19:18` and then overwritten in the last
  packet. That's what the "re-load it last" comment means.

If you only read the `.S` you'd never find that last one. `git grep` the whole tree for
any name you don't recognize, including Makefiles.

## Real code, deep end: minivm's trap1

Last one. minivm is a small HVM monitor, mostly Rust, with the hot paths in asm. The
[`trap1` entry](https://github.com/qualcomm/hexagonMVM/blob/bde845d24bb241c705a9e950ff9d326dca48f552/src/entry.S)
is what catches the guest's `trap1(#3)` from Zephyr above. The fast path is Brian's,
from early December 2026.

```
.Ltrap1:
	{ crswap(r0, sgp0) }
	{ memd(r0+#CTX_r0302) = r3:2
	  memw(r0+#CTX_r0504) = r4
	  r2 = ssr }
	{ r3 = and(r2, #0xff)
	  r4 = p3:0 }
	{ r3 = add(##.Lfast_trap1_tab, asl(r3, #2))
	  p0 = tstbit(r2, #SSR_GM_BIT) }
	{ if (p0) jumpr r3 }
```
{: .asm}

This is monitor-mode code, and the public V73 PRM doesn't document half of it.
`crswap` and `sgp0` aren't in it. So the tools have to fill in:

- **`crswap(r0, sgp0)`.** `llvm-mc` assembles it fine (`[0x00,0xc0,0x00,0x65]`). For
  what it *does*, QEMU's
  [`target/hexagon/imported/system.idef`](https://github.com/qemu/qemu/blob/v11.1.4/target/hexagon/imported/system.idef)
  has the semantics: swap a GPR with system general pointer 0. Before this, `sgp0` holds
  the current vCPU's context pointer. After it, `r0` is the context and `sgp0` holds the
  guest's `r0`. The monitor gets a pointer without losing a register.
- **Spill only what you use.** `r2`–`r4` go into the context at `CTX_r0302` (184) and
  `CTX_r0504` (176). The predicates go into `r4` with `r4 = p3:0`. Nothing else is
  touched.
- **`ssr & 0xff` is the cause.** When `trap1(#u)` traps, it sets `SSR.CAUSE = #u`
  (PRM §11.9.1). So for Zephyr's `trap1(#3)`, `r3` = 3. The PRM pseudocode also lets a
  core run `#1` and `#3` itself without trapping, which is a hint about why these two
  are the ones worth a fast path.
- **A computed jump into a table.** `r3 = table + cause * 4`, and the jump only happens
  if `SSR.GM` (bit 19) is set, meaning the trap came from guest mode.

The table is built with assembler macros:

```
.Lfast_trap1_tab:
	.irp n, 0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23,24,25,26,27,28,29,30,31
	.if \n == 1
	jump .Lft1_rte
	.elseif \n == 3
	jump .Lft1_setie
	.else
	jump .Lslow_trap1
	.endif
	.endr
	.rept 224
	jump .Lslow_trap1
	.endr
```
{: .asm}

32 + 224 = 256 entries of one 4-byte `jump` each, one per possible 8-bit cause. That's
why it's `asl(r3, #2)`. Entry 1 is `vmrte`, entry 3 is `vmsetie`, everything else goes
to the slow path that saves all registers and calls into Rust. Those numbers match the
PRM's `trap1` pseudocode (`#u == 1` is VMRTE, `#u == 3` is VMSETIE) and the HVM spec.

Then the fun part. The first packet of `.Lft1_setie` has `r3 = sgp0`. Remember `crswap` put the
guest's `r0` in `sgp0`, and Zephyr set `r0 = #1` right before the trap. So `r3 = 1`,
the new interrupt state, read across two code bases and a privilege change.
<!-- CHECK (Dhruv): add how reading both sides went for you -->
Reading the guest side and the monitor side together is how the protocol makes sense.

On the way out, `.Lfast_exit` sets `SSR.UM` back, restores the spilled registers and
ends with:

```
	{ crswap(r0, sgp0)
	  rte }
```
{: .asm}

`crswap` swaps back, so the guest gets its `r0` and `sgp0` gets the context pointer
again, in the same packet as the return from exception.

## Tools

Everything above used these. All LLVM tools are 22.1.8.

**`llvm-objdump`**, the flags I actually use:

| flag | why |
|---|---|
| `-d` | disassemble |
| `-r` | show relocations inline. Without it, unlinked calls point at themselves |
| `--no-show-raw-insn` | drop the hex, easier to read |
| `--print-imm-hex` | immediates in hex, matches addresses and offsets |
| `--disassemble-symbols=twice` | just one function |
| `-S` | interleave C source, needs `-g` |

`--symbolize-operands`, which turns branch targets into labels on other targets, does
nothing on Hexagon right now.

**`llvm-mc`** is a packet checker. If you're not sure two things can share a packet, or
what `trap1(#3)` really expands to, assemble it. The error messages are clear and they
come from the same rules the hardware follows. `-show-encoding` gives you the bytes.

**`clang -S`.** When you think you know what some asm does, write the C and compile it.
If clang's output looks like what you're reading, you're probably right. The `-S`
output has comments like `8-byte Folded Spill` that the disassembler doesn't.

**Compiler Explorer.** [godbolt.org](https://godbolt.org)'s clang builds take
`--target=hexagon`. clang 20.1 with `-O2` turns `int f(int a, int b) { return a + b; }`
into `{ r0 = add(r1,r0); jumpr r31 }`. You only get the compiler, not a libc or headers,
so keep it to small pure functions.

**QEMU.** This is the one that turns a guess into a fact. `qemu-hexagon` 11.1.4 user
mode runs a static Linux binary, and its logging prints the state before every packet:

```sh
qemu-hexagon -d cpu,nochain -one-insn-per-tb \
    -dfilter 0x20e40+0x40 -D trace.log ./test
```

- `-d cpu` dumps registers, `-d in_asm` the disassembly
- `-one-insn-per-tb` and `nochain` give you one dump per packet instead of per block
- `-dfilter` keeps it to the address range you care about, otherwise the log is huge
- `-D` sends it to a file

The udivsi3 widget above is that log, cleaned up.

**lldb.** For poking at a running program, `qemu-hexagon -g <port>` opens a gdb stub
and the `lldb` from the LLVM tarball connects to it. (Mine wanted `libpython3.11.so.1.0`,
a [python-build-standalone](https://github.com/astral-sh/python-build-standalone/releases/tag/20261215)
3.11 plus `LD_LIBRARY_PATH` and `PYTHONHOME` sorted that.) A typical session on the
udivsi3 test:

```text
$ qemu-hexagon -g 1234 ./one &
$ lldb one
(lldb) gdb-remote 1234
(lldb) breakpoint set -n linux_udivsi3
(lldb) continue
(lldb) stepi
(lldb) register read r2 r3 r4 r5 p0
     r02 = 0x00000019
     r03 = 0x0000001d
     r04 = 0x00000000
     r05 = 0x00000001
      p0 = 0x00
(lldb) register read lc0 sa0
```

`stepi` steps one whole packet, and the Hexagon registers (`lc0`, `sa0`, `p3_0`, `usr`)
are there by name. lldb's own `disassemble` doesn't understand packets and shows most
words as `<unknown>`, so keep the llvm-objdump listing open next to it.

**git.** `git log` and `git blame` on a `.S` file tell you who wrote it and why.
`git grep` across the tree finds where the macros and offsets live. For the code above
that meant headers, a C file and a Makefile.

**The PRM.** I keep a `pdftotext` copy of the V73 PRM (80-N2040-53) and grep it. Search
for the instruction syntax, like `cl0(` or `vlslw`, and you land on its page with the
pseudocode. For monitor-mode instructions it isn't there, and QEMU's `.idef` files are
the next best thing.

## Stuff I noticed

- **Packets are the whole game.** Every trap in this post (`r2 = r0` in `sum`,
  `r4 = r1` and the compare-before-shift in udivsi3) comes from reading a packet as a
  sequence. When something looks wrong, check which instructions
  share a packet.
- **Compiled code and hand-written code look different.** Compilers use duplexes and
  pack everything. People write one instruction per packet more often than needed and
  name things. The hand-written stuff is easier to read but harder to verify, since
  there's no C to compare against.
- **Comments can be stale, the code can't.** I read the code first and the comments
  second. In udivsi3 there were none, and that was fine.
- **The disassembler and the source don't match.** `.S` files have macros, `##`, named
  offsets. The disassembly has numbers. Keep both open.

## Takeaways

- Learn the ABI and the packet rule on tiny compiler output first, with the C right
  there.
- For real code, write pseudo-C one packet at a time, from the old values.
- Most of the meaning is outside the `.S`. Go find the offsets, the callers, the build
  flags.
- Check your reading by running it. `llvm-mc` for legality, `-r` for calls, QEMU
  `-d cpu` for values.

## References

- Qualcomm Hexagon V73 Programmer's Reference Manual, 80-N2040-53 Rev. AB: §3.5
  (compound instructions), §7.5 (stack instructions), §11.1.2 (ALU32 PERM, `combine`),
  §11.9.1 (SYSTEM USER, `trap1`), §11.10.2 (XTYPE BIT, `cl0`), §11.10.8 (XTYPE SHIFT,
  `vlslw`/`vlsrw`)
- [Hexagon Virtual Machine Specification](https://docs.qualcomm.com/bundle/publicresource/80-NB419-3_REV_A_Hexagin_Virtual_Machine_Specification.pdf),
  80-NB419-3
- LLVM calling convention:
  [`HexagonCallingConv.td`](https://github.com/llvm/llvm-project/blob/release/22.x/llvm/lib/Target/Hexagon/HexagonCallingConv.td)
- Linux v7.4:
  [`arch/hexagon/lib/udivsi3.S`](https://github.com/torvalds/linux/blob/v7.4/arch/hexagon/lib/udivsi3.S),
  [`arch/hexagon/kernel/vm_switch.S`](https://github.com/torvalds/linux/blob/v7.4/arch/hexagon/kernel/vm_switch.S),
  [`arch/hexagon/Makefile`](https://github.com/torvalds/linux/blob/v7.4/arch/hexagon/Makefile)
- Zephyr port commit
  [`5761d7d7077a`](https://github.com/zephyrproject-rtos/zephyr/commit/5761d7d7077a368c164d01aba959e47a88b65564):
  [`arch/hexagon/core/switch.S`](https://github.com/zephyrproject-rtos/zephyr/blob/5761d7d7077a368c164d01aba959e47a88b65564/arch/hexagon/core/switch.S),
  [`arch/hexagon/core/thread.c`](https://github.com/zephyrproject-rtos/zephyr/blob/5761d7d7077a368c164d01aba959e47a88b65564/arch/hexagon/core/thread.c),
  [`arch/hexagon/include/switch_frame.h`](https://github.com/zephyrproject-rtos/zephyr/blob/5761d7d7077a368c164d01aba959e47a88b65564/arch/hexagon/include/switch_frame.h)
- Zephyr's arch interface (at `e9b9464c`):
  [`kernel/include/kernel_arch_interface.h`](https://github.com/zephyrproject-rtos/zephyr/blob/e9b9464cc798b76da369a4a03328531940284f2c/kernel/include/kernel_arch_interface.h)
- minivm at `bde845d`:
  [`src/entry.S`](https://github.com/qualcomm/hexagonMVM/blob/bde845d24bb241c705a9e950ff9d326dca48f552/src/entry.S)
- QEMU 11.1.4:
  [`target/hexagon/imported/system.idef`](https://github.com/qemu/qemu/blob/v11.1.4/target/hexagon/imported/system.idef)

The listings are from clang/`llvm-mc`/`llvm-objdump` 22.1.8 with `-mcpu=hexagonv73`, and
the runs are `qemu-hexagon` 11.1.4 user mode with a static musl build, unless the text
says otherwise.
