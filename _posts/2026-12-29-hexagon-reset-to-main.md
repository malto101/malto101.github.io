---
title: "Hexagon from reset to main: a minimal crt0"
date: 2026-12-29 12:00:00 +0530
categories: [Hexagon, Bring-up]
tags: [hexagon, bare-metal, crt0, linker-script, llvm, lld, qemu, boot]
description: >-
  Bare-metal Hexagon on QEMU virt, from the reset vector to C main(): what crt0 has to do, a linker script, and what quietly breaks when you skip a step.
widgets: true
image:
  path: /assets/img/posts/hexagon-reset-to-main/og.png
  alt: "Reset-to-main timeline on QEMU virt, stopped at call main with PC 0x100 and SP 0x4338"
---

## TL;DR

On QEMU's Hexagon `virt` machine you can get from reset to a C `main()` in **18
packets**. The whole `crt0.S` fits on one screen:

1. a vector table at `EVB`, one `jump` per event
2. clear `SSR`, b/c the core comes out of reset **already in exception mode**
3. point `EVB` at the table
4. set `SP` (and zero `FP`)
5. zero `.bss`, then `call main` and `stop`

Skip any of these and the fun part is that nothing crashes. Without a stack, `main`
"returns" to address 0 and runs again forever. Without the `SSR` write, your first
fault turns into a double exception. Without a vector table, a misaligned load
re-runs `_start`. Without `.bss` zeroing you get `0xdeadbeef + 1`. I tried each of
them, outputs are below.

Everything here was built with clang/lld 22.1.8 and run on `qemu-system-hexagon`
11.1.4 (`-M virt -cpu v73`). I haven't run any of it on silicon.

## The machine

QEMU's [`hw/hexagon/virt.c`](https://github.com/qemu/qemu/blob/v11.1.4/hw/hexagon/virt.c)
is about as simple as a board gets:

| what | where |
|---|---|
| RAM ("ddr.ram") | physical `0x0`, 4 GiB by default (`-m` to change it) |
| PL011 UART | `0x10000000`, data reg at offset 0, control reg at `0x30` |
| `-kernel foo.elf` | ELF loaded at its addresses, thread 0 starts at the ELF entry |
| `-bios foo.bin` | raw image copied to `0x0`, max 64 KiB, starts at 0 |
| threads | 8 by default, only thread 0 is powered on. I use `-smp 1` |

No semihosting in the system emulator (the `trap0` path in
[`hexswi.c`](https://github.com/qemu/qemu/blob/v11.1.4/target/hexagon/hexswi.c#L95-L100)
just logs "no semihosting available"), so output goes through the UART. And there's no
"exit" device, but you don't need one: when the last running thread executes `stop`,
QEMU shuts down and uses **thread 0's `r2` as the exit status**
([`hexagon_stop_thread`](https://github.com/qemu/qemu/blob/v11.1.4/target/hexagon/cpu_helper.c#L340-L355)).
That's super handy for tests.

One more QEMU detail: the PL011 model prints your bytes even if the UART was never
enabled, but `-d guest_errors` complains "PL011 data written to disabled UART". So the
final version has a `uart_init()` that writes `0x301` (`UARTEN | TXE | RXE`) to the
control reg. A real PL011 would also want its baud rate set.

## Step 0: no C at all

The most minimal thing that does something visible. Three stores and a stop:

```text
	.text
	.globl _start
_start:
	r0 = ##0x10000000	/* PL011 UARTDR */
	r1 = #'H'
	memw(r0) = r1
	r1 = #'i'
	memw(r0) = r1
	r1 = #'\n'
	memw(r0) = r1
	r2 = #0
	stop(r0)
```

First try, `-Wl,-Ttext=0`, and lld says no:

```text
ld.lld: error: section '.text' address (0x0) is smaller than image base (0x10000); specify --image-base
```

lld's default image base is `0x10000`. Fair enough, a linker script is the right
answer anyway (more on that below). With a three-line one:

```console
$ clang --target=hexagon -mcpu=hexagonv73 -nostdlib -fuse-ld=lld -T s0.ld s0.S -o s0.elf
$ qemu-system-hexagon -M virt -cpu v73 -smp 1 -nographic -kernel s0.elf
Hi
$ echo $?
0
```

40 bytes of code. Change `r2 = #0` to `r2 = #42` and `$?` is 42.

So the core can run code at 0 with nothing set up. That's b/c of what it looks like
at reset.

## What the core looks like at reset

From [`hexagon_cpu_reset_hold`](https://github.com/qemu/qemu/blob/v11.1.4/target/hexagon/cpu.c#L403-L436)
and [`hexagon_cpu_soft_reset`](https://github.com/qemu/qemu/blob/v11.1.4/target/hexagon/cpu.c#L383-L400):

- every GPR is 0. That includes `r29` (SP), `r31` (LR) and `GP`
- every system reg is 0, then `SSR` gets "cause = reset" written into it
- `PC` = the ELF entry, `EVB` = 0 (the global-regs device's `boot-evb` default)
- `SYSCFG` = 0, so MMU off, caches off, interrupts globally off. Addresses are physical
- you're in [monitor mode](https://github.com/qemu/qemu/blob/v11.1.4/target/hexagon/cpu_helper.c#L357-L365),
  the most privileged one

The sneaky one is `SSR`. Writing a cause code goes through
[`hexagon_ssr_set_cause`](https://github.com/qemu/qemu/blob/v11.1.4/target/hexagon/cpu_helper.c#L200-L212),
which also sets **`SSR.EX = 1`**. Reset is an event like any other, so you start out
"inside an exception handler". I read `SSR` from `main` to make sure:

```text
hello from main, magic=0x00001234 counter=0x00000001 ssr=0x00020000
```

`0x00020000` is bit 17, `EX`, with cause 0. This isn't a QEMU quirk either. minivm's
reset code has a comment saying `hexagon-sim` enters with `SSR.EX` set too
([`entry.S`](https://github.com/qualcomm/hexagonMVM/blob/bde845d24bb241c705a9e950ff9d326dca48f552/src/entry.S#L480-L485)),
and llvm-libc's brand-new bare-metal Hexagon startup does an `rte` dance for exactly
this reason
([`start.cpp`](https://github.com/llvm/llvm-project/blob/main/libc/startup/baremetal/hexagon/start.cpp)).
Why it matters is in step 3.

## Step 1: calling C means you need a stack

Here's a tiny `main` (the UART helpers live in their own file so clang can't fold the
strings into stores, which at `-O2` it happily does otherwise):

```c
int magic = 0x1234;	/* .data */
int counter;		/* .bss */

int main(void)
{
	counter++;
	uart_puts("hello from main, magic=");
	uart_hex(magic);
	uart_puts(" counter=");
	uart_hex(counter);
	uart_puts("\n");
	return 7;
}
```

clang 22 at `-O2` gives it a frame b/c it makes calls:

```text
00000010 <main>:
      10: { 	immext(#0x140)
      14:   	r1 = ##0x160; 	allocframe(#0x0) }
      ...
      58: { 	r0 = #0x7; 	dealloc_return }
```

`allocframe` pushes `FP:LR` at `SP - 8` and `dealloc_return` pops them and jumps to
the saved LR. So what happens if crt0 just does `call main` with `SP` still 0?

With QEMU's default 4 GiB of RAM: **nothing**, it works. `0 - 8` wraps to
`0xfffffff8`, and that's RAM. Pure luck. Give the machine a more realistic `-m 256M`
and you get this:

```text
hello from main, magic=0x00001234 counter=0x00000001
hello from main, magic=0x00001234 counter=0x00000002
hello from main, magic=0x00001234 counter=0x00000003
hello from main, magic=0x00001234 counter=0x00000004
...
```

forever, until `timeout` kills it. Now `0xfffffff8` is nothing. The store is dropped,
the load reads back 0, so `dealloc_return` "returns" to address 0, which is
`_start`, which calls `main` again. I confirmed it with `-d exec`: the TB right after
`0x58` is `0x00000000`. No fault, no log line, nothing. On a real chip I'd expect an
unmapped access to blow up as a bus error, but I haven't tried it, so ¯\\\_(ツ)\_/¯.

Also notice `counter` keeps going up. Nobody zeroes `.bss` on the way back through
`_start`. Hold that thought.

## Step 2: flags, and why not small data

The "obvious" flags are `-ffreestanding -nostdlib`. Two more turned out to matter.

**clang defaults to PIE here.** For `--target=hexagon`, `clang -###` shows
`-mrelocation-model pic -pic-level 2 -pic-is-pie`, and globals come out PC-relative:

```text
	r16 = add(pc,##counter@PCREL)
```

That actually works on bare metal as long as nothing needs runtime relocation. But a
table of pointers would want `R_HEX_RELATIVE` fixups that nobody applies. I'd rather
have plain absolute addresses, so `-fno-pie`. Which gets you this:

```text
	r0 = memw(gp+#magic)
```

**GP-relative small data.** With PIC off, clang puts small globals in `.sdata`/`.sbss`
and addresses them off `GP`, the Hexagon version of a small-data pointer. Cute, saves
an `immext`. Then lld 22 refuses to link it:

```text
ld.lld: error: /tmp/main-892568.o:(function main: .text+0x1c): unknown relocation (11) against symbol magic
```

Relocation 11 is `R_HEX_GPREL16_2`. lld's Hexagon backend just doesn't have the GPREL
family at all, not in
[`release/22.x`](https://github.com/llvm/llvm-project/blob/release/22.x/lld/ELF/Arch/Hexagon.cpp#L100-L170)
and not on `main` as of today. It doesn't define `_SDA_BASE_` for Hexagon either
(that's [PPC only](https://github.com/llvm/llvm-project/blob/release/22.x/lld/ELF/Writer.cpp#L191-L194)).
So with lld: **`-G0`**, which turns small data off and gives you `memw(##magic)`.
Problem gone, and you don't have to set up `GP` in crt0 either. If you use the
Hexagon SDK's linker you'd set `GP = _SDA_BASE_` instead.

The final command line:

```console
$ clang --target=hexagon -mcpu=hexagonv73 -O2 -ffreestanding -nostdlib \
	-fno-pie -G0 -fuse-ld=lld -T boot.ld \
	crt0.S main.c uart.c fault.c -o boot.elf
```

No libgcc/compiler-rt needed for this one, there's no division or 64-bit multiply in
it. The day you write `a / b` lld says `undefined symbol: __hexagon_divsi3` (I checked) and
you need compiler-rt's builtins.

## Step 3: the linker script

Nothing clever. Vectors first at 0, then code, rodata, data, `.bss`, and the stacks
carved out after it:

```text
ENTRY(_start)

SECTIONS
{
	. = 0;
	.text : {
		KEEP(*(.text.vectors))
		*(.text .text.*)
	}
	.rodata : { *(.rodata .rodata.*) }
	.data : { *(.data .data.*) }
	.bss (NOLOAD) : ALIGN(8) {
		__bss_start = .;
		*(.bss .bss.*) *(COMMON)
		. = ALIGN(8);
		__bss_end = .;
	}
	.stack (NOLOAD) : ALIGN(8) {
		__stack_limit = .;
		. += 16K;
		__stack_top = .;
		. += 1K;
		__fault_stack_top = .;
	}
}
```

`.bss` is 8-aligned at both ends so crt0 can clear it with `memd`. The `KEEP` is there
b/c nothing references the vector table by name except `ENTRY`, and I don't want
`--gc-sections` to ever get ideas.

There's no `.data` copy b/c `-kernel` puts `.data` straight into RAM at its link
address. If your image sits in flash or ROM, you'd give `.data` an `AT>` load address
and memcpy it over in crt0. llvm-libc's startup does exactly that (`__data_source` to
`__data_start`).

## Step 4: crt0.S

Here it is, the whole thing:

```text
	.section .text.vectors, "ax", @progbits
	.globl _start
	.p2align 12
_start:				/* EVB + 4 * event number */
	jump reset		/* 0: reset */
	.rept 31
	jump fault		/* 1..31: anything else */
	.endr

	.text
reset:
	r0 = #0
	ssr = r0		/* reset leaves SSR.EX = 1, clear it */
	isync
	r0 = ##_start
	evb = r0		/* vectors live here */
	r29 = ##__stack_top	/* SP */
	r30 = #0		/* FP, ends the frame chain */

	r0 = ##__bss_start	/* zero .bss, 8 bytes a go */
	r1 = ##__bss_end
	r1 = sub(r1, r0)
	r1 = lsr(r1, #3)
	r3:2 = combine(#0, #0)
	p0 = cmp.eq(r1, #0)
	if (p0) jump 1f		/* loop0 with a count of 0 still runs once */
	loop0(2f, r1)
2:	{ memd(r0++#8) = r3:2 }:endloop0
1:
	call main
	r2 = r0			/* QEMU exits with thread 0's r2 */
	stop(r0)

fault:
	r0 = ssr
	r1 = elr
	r2 = badva
	r29 = ##__fault_stack_top
	call fault_report	/* doesn't return */
```

And it runs:

```console
$ qemu-system-hexagon -M virt -cpu v73 -smp 1 -m 256M -nographic -kernel boot.elf
hello from main, magic=0x00001234 counter=0x00000001
$ echo $?
7
```

Line by line, and what I saw when I took each bit out.

**The vector table.** When an event happens the core saves the PC in `ELR` and jumps
to `EVB | (event << 2)`
([`set_addresses`](https://github.com/qemu/qemu/blob/v11.1.4/target/hexagon/hexswi.c#L27-L38)).
So the table is 32 words, one `jump` each: 0 is reset, 2 is precise exceptions
(misaligned access, privilege stuff), 8 is `trap0`, 16 to 31 are interrupts. Reset
is just entry 0, which is why `_start` *is* the table. Every other entry goes to one
handler that reads the cause out of `SSR` anyway.

The `.p2align 12` is copied from minivm. QEMU just ORs the offset in, so 128-byte
alignment would do, but I haven't found what the hardware wants for `EVB` in a public
doc and 4K is the safe bet.

What if there's no table and `_start` is just code, like step 1? Then a misaligned
load (event 2) jumps to `0x8`, the middle of `_start`, which happened to be the
`ssr = r0` and then `call main`:

```text
hello from main, magic=0x00001234 counter=0x00000001 ssr=0x00000000
hello from main, magic=0x00001234 counter=0x00000002 ssr=0x00000000
hello from main, magic=0x00001234 counter=0x00000003 ssr=0x00000000
...
```

Same symptom as the missing stack, totally different bug. Fun.

**`ssr = r0`.** Clearing `SSR` gets you out of the exception state reset left you in
(`EX = 0`, still monitor mode b/c `UM = 0`, interrupts still off b/c `IE = 0`). Skip
it and the first fault looks like this:

```text
hello from main, magic=0x00001234 counter=0x00000001 ssr=0x00020000
fault: cause=0x00000003 elr=0x0000015c badva=0x00001002 ssr=0x00120003
```

That was a misaligned load, but the cause says `0x03`, double exception (PRM V73
§8.10, Table 8-15). QEMU saw `EX` already set, filed the real cause in `DIAG` and
reported `0x03`
([`hexagon_cpu_do_interrupt`](https://github.com/qemu/qemu/blob/v11.1.4/target/hexagon/hexswi.c#L84-L94)).
`trap0` does the same. Everything still "works" till something traps, then all your
causes are 3. minivm does exactly this write, llvm-libc does `elr = 1f; rte` which
clears `EX` on the way out. Either works.

**`evb = r0`.** On QEMU `EVB` already resets to 0, so taking this out changes nothing
here. I keep it so the code says where the vectors are instead of trusting a default.

**`r29` and `r30`.** The stack is `__stack_top`, and it grows down toward `.bss`. `FP
= 0` gives debuggers and backtrace code a place to stop. You saw what happens without
SP in step 1.

**The `.bss` loop.** QEMU hands you zeroed RAM, so skipping this looks harmless.
That's the trap. To see it I pre-filled `counter` with QEMU's generic loader
(`-device loader,addr=0x2f0,data=0xdeadbeef,data-len=4`) on a build without the loop:

```text
hello from main, magic=0x00001234 counter=0xdeadbef0 ssr=0x00000000
```

On a real board RAM is whatever it was, and a warm reset keeps the old values. The
loop itself is a hardware loop, and the `p0` guard is there b/c `loop0` with a count
of 0 runs the body once (that whole story is in the
[hardware loops post]({% post_url 2026-12-28-hexagon-hardware-loops %})).
`llvm-mc` padded the one-instruction body to `{ nop; memd(r0++#0x8) = r3:2 }`, same
reason as in that post.

**`call main`, `r2 = r0`, `stop(r0)`.** Return value to `r2`, stop the thread, QEMU
exits with it. `stop` wants a register operand, and QEMU's
[`HELPER(stop)`](https://github.com/qemu/qemu/blob/v11.1.4/target/hexagon/op_helper.c#L1669-L1672)
doesn't look at it. On a board there's nobody to exit to, so you'd park the thread with
`wait` or just spin.

Here's the whole thing as a stepper. PC and SP are from `-d cpu` with
`-accel tcg,one-insn-per-tb=on`, `SSR` is what `main` reads:

{% include widget.html name="timeline" data="reset-to-main" fallback="Reset-to-main stepper" caption="crt0.S on QEMU virt, one stop per interesting packet. Addresses from `llvm-objdump` 22 on the final `boot.elf`." %}

## Step 5: a fault handler that tells you something

The `fault` stub grabs `SSR`, `ELR` and `BADVA`, switches to its own little stack (in
case the stack is what broke) and calls C:

```c
void fault_report(unsigned ssr, unsigned elr, unsigned badva)
{
	unsigned cause = ssr & 0xff;

	uart_puts("fault: cause=");
	uart_hex(cause);
	uart_puts(" elr=");
	uart_hex(elr);
	uart_puts(" badva=");
	uart_hex(badva);
	uart_puts(" ssr=");
	uart_hex(ssr);
	uart_puts("\n");
	__asm__ volatile("r2 = %0\n stop(r0)" :: "r"(0x80 | cause) : "r2");
	__builtin_unreachable();
}
```

Exit status is `0x80 | cause`, so a test script can tell what went wrong. Two
deliberate faults:

```text
# r0 = memw(r0+#0) with r0 = 0x1002
fault: cause=0x00000020 elr=0x0000016c badva=0x00001002 ssr=0x00120020

# trap0(#1)
fault: cause=0x00000001 elr=0x00000168 badva=0x00000000 ssr=0x00020001
```

The misaligned load is cause `0x20`, `BADVA` is the bad address, and `ELR` points at
the packet that faulted (it's precise, returning would retry it). `SSR` bit 20 is
`V0`, "`BADVA` is valid, slot 0". For `trap0` the cause is the trap number and `ELR`
is the *next* packet, so a handler can just `rte` back.

Getting a misaligned load in the first place was funny. My first try was
`*(volatile unsigned *)0x1002`, and clang 22 compiled it to this:

```text
	r27:26 = memd(##0xbadc0fee)
```

The address is a constant and it's misaligned, which is UB, so clang replaced the whole
load with a trap. On Hexagon LLVM lowers `trap` (what `__builtin_trap()` becomes) to a
`PS_crash` pseudo, and that expands to a misaligned `memd` from `0xBADC0FEE`
([`HexagonInstrInfo.cpp`](https://github.com/llvm/llvm-project/blob/release/22.x/llvm/lib/Target/Hexagon/HexagonInstrInfo.cpp#L1442-L1473)).
So if you ever see `badva=0xbadc0fee`, that's a compiler-inserted trap. I had to hide
the address in a global to get a real load.

## Side quest: FRAMELIMIT does nothing in monitor mode

I was going to add a stack guard. Hexagon has one built in: put the lowest stack
address in `FRAMELIMIT` and `allocframe` raises exception `0x27` if the new SP goes
below it. So `framelimit = r0` with `__stack_limit`, then 100 levels of recursion
with a 256-byte buffer each (~26K, the stack is 16K) and...

```text
hello from main, magic=0x00001234 counter=0x00000001 ssr=0x00000000
hello from main, magic=0x00001234 counter=0x00000001qemu-system-hexagon: terminating on signal 15 from pid 1133674 (timeout)
```

No exception. 26K of frames from a stack top at `0x43a8` means the stack ran down over
`.bss`, `.data`, `.rodata` and the code (vector table included) and then wrapped past
0. Whatever printed after that is the core running the mess it left behind, and then
it hung. Turns out it's documented: PRM V73 §7.3.1 says "Stack bounds checking is
performed when the processor is in User and Guest modes but not in Monitor mode", and
QEMU's
[`raise_stack_overflow`](https://github.com/qemu/qemu/blob/v11.1.4/target/hexagon/op_helper.c#L1529-L1545)
returns early if `EX` is set or `UM` is clear.

So I tried dropping to user mode before `main`: `elr = main_entry`,
`SSR = 0x10000` (`UM = 1`), `rte`. Then:

```text
hello from main, magic=0x00001234 counter=0x00000001 ssr=0x00010000
fault: cause=0x00000027 elr=0x0000015c badva=0x00000000 ssr=0x00130027
```

There's `0x27`. But look at the first line. `main` read `SSR` *from user mode*, and
at the end of a normal run user mode executed `stop` and QEMU exited fine. Per Table
8-15 both should be cause `0x1B` (supervisor instruction in user mode). QEMU 11.1.4
only checks that in linux-user builds, the system emulator lets it slide
([`gen_tcg_funcs.py`](https://github.com/qemu/qemu/blob/v11.1.4/target/hexagon/gen_tcg_funcs.py#L52-L63)).
So a crt0 that works on QEMU in user mode might not on silicon. For a minimal bare-metal
`main` I'd stay in monitor mode and skip the guard.

## What this skips

Stuff a real boot would do that I left out on purpose:

- **caches.** `SYSCFG` has them off at reset. minivm kills and enables them
  (`ickill`/`dckill`/`l2kill`) before touching anything
- **the MMU.** Physical addressing is fine for this. Turning it on needs TLB entries
  first, and the Hexagon TLB is software-managed (another post)
- **other threads.** Only thread 0 runs. The rest get started with `start(mask)` and
  come in through the reset vector too, which is why minivm checks `SYSCFG.MMUEN` to
  tell a secondary thread from the boot thread
- **interrupts**, `IE`/`GIE`, the L2VIC, all of it
- **C++ constructors / `.init_array`**, `atexit`, libc. llvm-libc's startup has the
  init array bits if you want them

## Takeaways

- Reset on Hexagon puts you in monitor mode with `SSR.EX = 1`. Clear it before anything
  can trap, or every fault reports cause `0x03`.
- `EVB + 4 * event` is the whole vector scheme. A table of 32 `jump`s at `_start` is
  all you need.
- Missing stack, missing vectors and missing `.bss` clear all fail *quietly* on QEMU,
  usually as "main runs again". Run with `-m 256M`, not the 4 GiB default, or the
  missing stack hides.
- With lld, build with `-fno-pie -G0`. lld 22 can't link GP-relative small data.
- `stop` with the result in `r2` gives you an exit status from QEMU for free.
- `FRAMELIMIT` only checks in user and guest mode.

## References

- Qualcomm Hexagon V73 Programmer's Reference Manual, 80-N2040-53 Rev. AB: §7.3
  (stack protection), §7.5 (`allocframe`), §8.10 Table 8-15 (exception causes)
- QEMU 11.1.4 Hexagon:
  [`hw/hexagon/virt.c`](https://github.com/qemu/qemu/blob/v11.1.4/hw/hexagon/virt.c),
  [`target/hexagon/cpu.c`](https://github.com/qemu/qemu/blob/v11.1.4/target/hexagon/cpu.c),
  [`target/hexagon/hexswi.c`](https://github.com/qemu/qemu/blob/v11.1.4/target/hexagon/hexswi.c),
  [`target/hexagon/cpu_helper.c`](https://github.com/qemu/qemu/blob/v11.1.4/target/hexagon/cpu_helper.c)
- minivm's reset path:
  [`src/entry.S`](https://github.com/qualcomm/hexagonMVM/blob/bde845d24bb241c705a9e950ff9d326dca48f552/src/entry.S)
- llvm-libc bare-metal Hexagon startup:
  [`libc/startup/baremetal/hexagon/start.cpp`](https://github.com/llvm/llvm-project/blob/main/libc/startup/baremetal/hexagon/start.cpp)
  (on `main`, not in the 22 release)
- lld's Hexagon relocations:
  [`lld/ELF/Arch/Hexagon.cpp`](https://github.com/llvm/llvm-project/blob/release/22.x/lld/ELF/Arch/Hexagon.cpp)

The listings are from clang/lld/`llvm-objdump` 22.1.8 and the runs are
`qemu-system-hexagon` 11.1.4 with `-M virt -cpu v73 -smp 1 -m 256M`, unless the text
says otherwise.
