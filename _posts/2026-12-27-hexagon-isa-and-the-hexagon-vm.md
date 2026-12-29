---
title: "Hexagon ISA and the Hexagon Virtual Machine"
date: 2026-12-27 12:00:00 +0530
categories: [Hexagon, Architecture]
tags: [hexagon, isa, vliw, hvm, virtualization, qemu, linux]
description: >-
  The Qualcomm Hexagon ISA from the packet up (slots, .new forwarding, parse bits, hardware loops) and the Hexagon Virtual Machine guest interface.
mermaid: true
widgets: [hexagon]
image:
  path: /assets/img/posts/hexagon-isa-and-the-hexagon-vm/og.png
  alt: "Encoding table for a few Hexagon packets from llvm-mc, parse bits highlighted"
---

## TL;DR

Hexagon is the DSP sitting inside Snapdragon chips. It's **VLIW**, so the compiler
(not the hardware) bundles up to four instructions into a **packet**, and a packet
reads all of its inputs before it writes any outputs.

On top of that sits the **Hexagon Virtual Machine (HVM)**. It's a small, written-down
contract between an OS kernel and a monitor. The kernel never pokes the TLB, the
interrupt controller or the real exception regs. It just does `trap1(#n)` "virtual
instructions" and lets the monitor deal with it. That's how Linux runs on Hexagon, and
tbh it's the thing I keep coming back to whenever I'm on the OS side of this core.

So: first the bits of the ISA you need before the HVM makes sense, then the HVM
itself, then a pile of stuff I only noticed after staring at real encodings and real
monitor code for way too long.

## Part 1: the ISA

### Registers

Small and pretty regular:

| What | Registers | Notes |
|---|---|---|
| General | `R0`–`R31`, 32-bit | `R29` = SP, `R30` = FP, `R31` = LR |
| Pairs | `R1:0`, `R3:2`, … `R31:30` | 64-bit operands, the pair is always odd:even |
| Predicates | `P0`–`P3`, 8-bit | results of compares, also usable as byte masks |
| Control | `C0`–`C31` | `SA0/LC0`, `SA1/LC1` (hardware loops), `M0/M1`, `USR`, `PC`, `UGP`, `GP`, `CS0/CS1`, `UPCYCLE`, `FRAMELIMIT`, `FRAMEKEY`, `PKTCOUNT`, `UTIMER` |

A few of those control regs show up in places you wouldn't guess. `UGP` is the
user-mode thread pointer, i.e. where TLS lives. `FRAMELIMIT` + `FRAMEKEY` give you
hardware stack-limit checks and return-address scrambling for free. `UTIMER` is a
user-readable view of the QTimer.

The system side adds the supervisor regs (`SSR`, `ELR`, `EVB`, `BADVA`, …) and, on
cores w/ guest mode, four **guest registers** `G0`–`G3`. Remember those four. The
whole HVM is basically built around them.

### Packets: four instructions, one read phase, one write phase

A packet goes in braces:

```text
{ r0 = add(r1, r2)
  r3 = memw(r4 + #8)
  p0 = cmp.eq(r5, #0)
  if (p0.new) jump:t done }
```

The V73 Programmer's Reference Manual (PRM) nails the semantics down in three steps
(§3.3.1): every instruction reads its sources in parallel, then they all execute, then
they all write back in parallel. The fun consequence: `{ r2 = r3; r3 = r2 }` is a swap.
No temp reg needed. Step through it below, then flip to the two cases where a packet
breaks the parallel rule *on purpose*.

{% include widget.html name="hexagon-packet" fallback="Interactive packet stepper" %}

`.new` is the big exception. A **dot-new predicate** (`if (p0.new)`) uses a predicate
made *in the same packet*, and a **new-value store** (`memw(r6) = r7.new`) stores a
reg produced in the same packet. That's how a compare-and-branch or a
compute-and-store fits in one packet instead of two. The manual calls it out
explicitly: dual jumps, new-value stores, new-value compare-jumps and dot-new
predicates all have non-parallel semantics.

#### Ok but what if you cram in more than four?

Four is a hard ceiling, but it's not the only one. Every instruction also needs a free
**slot** its class is allowed to use (table's in the next section), so you can blow up
a packet with *fewer* than four instructions too. Here's the assembler's POV:

{% include widget.html name="hexagon-slots" fallback="Interactive slot packer" %}

All the errors in there are real `llvm-mc` output, not me making stuff up. Five ALU ops
gets you `out of slots`. Three loads gets you `slot error`, b/c there are only two
load/store units (slots 0 and 1). The PRM doesn't sugarcoat it either (§3.3.3): a packet
that oversubscribes the hardware "is invalid. The behavior of such a packet is
undefined", and the assembler just refuses to build one.

Naturally I tried to sneak past the assembler by writing the words by hand. Packets
are delimited *only* by the parse bits, so here's five ALU words where the end bit
(`11`) doesn't show up until word five:

```text
.word 0xf3014200   // r0  = add(r1,r2)    PP=01
.word 0xf3044503   // r3  = add(r4,r5)    PP=01
.word 0xf3074806   // r6  = add(r7,r8)    PP=01
.word 0xf30a4b09   // r9  = add(r10,r11)  PP=01  <- fourth word, still no end
.word 0xf30dce0c   // r12 = add(r13,r14)  PP=11
```

Nope. The decoder never looks past four words, and if none of them ends the packet
that's an **invalid packet**, cause `0x15` in the PRM's event table. QEMU models it the
same way: `PACKET_WORDS_MAX` is 4, and no end bit inside that window raises
`HEX_CAUSE_INVALID_PACKET`. Under `qemu-hexagon` the process just dies with `SIGILL`,
and `llvm-objdump` won't even disassemble the first word (`<unknown>`). Fair enough.

### Slots

The core has four execution pipes, called **slots**, and each instruction class only
fits in some of them (PRM Fig. 3-2):

| Slot 0 | Slot 1 | Slot 2 | Slot 3 |
|---|---|---|---|
| LD, ST, ALU32 | LD, ST, ALU32 | XTYPE, ALU32 | XTYPE, ALU32 |
| MEMOP, NV, SYSTEM | some J | J, JR | J, CR |
| some J | | | |

Short version: max two loads/stores per packet (slots 0 and 1), new-value stores and
cache maintenance only in slot 0, control-reg stuff only in slot 3, plain 32-bit ALU
ops anywhere. You can write a packet's instructions in whatever order you like. The
assembler picks the slots and encodes **slot 3 first, slot 0 last**, which is why a
lone load or store always ends up as the last word of its packet.

### What a packet actually looks like in memory

There's no "packet header" anywhere. Every 32-bit word just burns bits 15:14 on the
**parse bits**, which say whether the packet keeps going:

- `01` / `10`: not the end of the packet
- `11`: end of the packet
- `00`: a **duplex**, two 13-bit sub-instructions squeezed into one word, which also ends the packet

I assembled a handful of packets with upstream LLVM
(`llvm-mc -triple=hexagon -mcpu=hexagonv73`) and decoded the parse bits of every word:

```text
	{ r0 = add(r1, r2); r3 = memw(r4 + #8)
	  p0 = cmp.eq(r5, #0); if (p0.new) jump:t done }
	{ r1 = r0 ; r0 = r1 }
	{ memw(r6) = r7.new; r7 = add(r1, #1) }
	{ r2 = ##0x12345678 }
	loop0(body, #10)
body:
	{ r1 = add(r1, #4); r0 = memw(r2++#4) }:endloop0
	{ r0 = #1; r1 = #2 }
done:
	{ trap0(#0) }
	{ trap1(#1) }
```

{% include hexagon/encoding-table.html %}

Ngl, there's way more going on in that table than I expected the first time:

- **Four instructions, three words.** `p0 = cmp.eq(...)` and `if (p0.new) jump` got
  fused into a single *compound* compare-and-jump.
- **The swap is one word.** `{ r1 = r0; r0 = r1 }` turned into a duplex (parse bits
  `00`). Same deal for `{ r0 = #1; r1 = #2 }`.
- **Big immediates cost you a word.** `r2 = ##0x12345678` needs a *constant extender*:
  `immext` carries the upper 26 bits (`0x12345640`) and the instruction keeps the
  low six. The `##` in the source is how you ask for one.
- **The loop end isn't even an instruction.** `:endloop0` is just parse bits `10` in
  the first word of the loop's last packet. Zero slots, which is why one packet can do
  four instructions *plus* `endloop0` *plus* `endloop1`. Kinda wild.

### Hardware loops

`loop0(start, #count)` sets `SA0`/`LC0`, and the packet tagged `:endloop0` decrements
the count and jumps back. No branch instruction, no penalty. You get two of them
(`loop0` inner, `loop1` outer), and they can both end on the same packet
(`:endloop0:endloop1`). For DSP inner loops this + software pipelining is a big chunk
of where the perf comes from.
More in [Hexagon hardware loops]({% post_url 2026-12-28-hexagon-hardware-loops %}):
the zero-count trap, the padding `nop`s, `sp2loop0`, and who has to save `LC0`.

### Threads, and why the OS cares

A Hexagon core runs several **hardware threads**, each with its own reg file, and the
PMU in the V73 manual counts cycles w/ up to six of them running. To software each one
looks like a CPU. Keep that in mind for part 2, b/c the HVM uses those threads as the
place to run *virtual* CPUs.

## Part 2: the Hexagon Virtual Machine

### What it is

The [HVM spec](https://docs.qualcomm.com/bundle/publicresource/80-NB419-3_REV_A_Hexagin_Virtual_Machine_Specification.pdf)
describes a VM made of **virtual processors**, a **virtual interrupt controller** and
**logical memory**, all provided by a software **Virtual Machine Monitor (VMM)** that
owns the real hardware. Inside a VM you only get two privilege levels, User and Guest,
and **neither one gets to touch the hardware directly**.

```mermaid
flowchart TB
  subgraph VM["One virtual machine"]
    U["User mode<br/>applications"]
    G["Guest mode<br/>OS kernel: Linux, an RTOS, ..."]
  end
  M["Virtual Machine Monitor<br/>owns TLB, L2VIC, timers,<br/>real EVB / ELR / SSR"]
  HW["Hexagon hardware<br/>threads, TLB, caches, interrupt controller"]
  U -- "trap0 (system call)" --> G
  G -- "vmrte" --> U
  G -- "trap1(#n): virtual instructions" --> M
  M -- "events at GEVB + 4 x n" --> G
  M --- HW
```

It's a paravirt interface, and a deliberately tiny one. The spec's goals are: expose as
little privileged hardware as possible, be cheap to implement in software, and leave
room for later cores to do bits of it in hardware. IRL that means you write a guest
kernel once against the HVM and it keeps working while the TLB format, interrupt
controller and cache controls change between core versions underneath it. Pretty
nice deal imo.

Upstream Linux is written exactly like that: `arch/hexagon` is an HVM guest. And if you
want to look at an actual VMM, [qualcomm/hexagonMVM](https://github.com/qualcomm/hexagonMVM)
has **minivm**, a Rust implementation of the spec that boots SMP Linux on QEMU's Hexagon
system emulation. I lean on both a lot below.

### The virtual instructions

Everything a guest kernel needs from the monitor is a `trap1` with a number. Here they
are as Linux defines them in
[`arch/hexagon/include/asm/hexagon_vm.h`](https://github.com/torvalds/linux/blob/master/arch/hexagon/include/asm/hexagon_vm.h):

| `trap1(#n)` | Name | What it does |
|---|---|---|
| 0 | `vmversion` | Which HVM version the monitor implements |
| 1 | `vmrte` | Return from an event |
| 2 | `vmsetvec` | Register the guest's event vector base (GEVB) |
| 3 / 4 | `vmsetie` / `vmgetie` | Set / get the *virtual* interrupt enable |
| 5 | `vmintop` | Virtual interrupt controller operations |
| 10 | `vmclrmap` | Drop stale translations for a range |
| 11 | `vmnewmap` | Switch address space (page table or list) |
| 13 | `vmcache` | Cache maintenance |
| 14 / 15 | `vmgettime` / `vmsettime` | Virtual time |
| 16 / 17 | `vmwait` / `vmyield` | Idle until an interrupt / give up the CPU |
| 18 / 19 | `vmstart` / `vmstop` | Start another virtual CPU / stop this one |
| 20 | `vmvpid` | Which virtual CPU am I |
| 21 / 22 | `vmsetregs` / `vmgetregs` | Write / read G0–G3 (only needed before V4) |
| 24 | `vmtimerop` | Program the virtual timer |

(12 used to be `vmwire`, retired now.) `vmintop` is a multiplexer for the interrupt
controller: global and per-CPU enable/disable, affinity, get, peek, post and clear.
`vmcache` covers the icache/dcache/L2 kills, clean-invalidate by range, and `idsync`
for self-modifying code.

### Events: how control gets *into* the guest

The other direction is **events**. The guest registers a vector table w/ `vmsetvec`,
and the VMM jumps in at `GEVB + 4 × event_number`:

| Event | Name |
|---|---|
| 1 | Machine check |
| 2 | General exception (page faults, protection, misalignment, bad packets, …) |
| 5 | Trap0, i.e. a system call |
| 7 | Interrupt |

Right before jumping, the VMM fills in the four guest regs, aka the **event record**.
`GSR.UM` tells you the event came from user mode, `GSR.IE` tells you interrupts were on:

| Register | Alias | Holds |
|---|---|---|
| `GELR` | G0 | where to resume (for trap0, the packet *after* the trap) |
| `GSR` | G1 | `UM` (bit 31), `IE` (bit 30), cause (bits 15:0) |
| `GOSP` | G2 | the "other" stack pointer |
| `GBADVA` | G3 | faulting virtual address, for memory events |

`GOSP` is the neat trick here. While user code runs, `GOSP` holds the kernel's SP. On
an event from user mode the VMM **swaps `R29` and `GOSP`**, so the handler starts on the
kernel stack with the user SP parked safely in `GOSP`, and `vmrte` swaps them back.
Here's a syscall, step by step:

{% include widget.html name="timeline" data="hvm-syscall" fallback="Interactive event stepper" %}

Linux's vector table in `arch/hexagon/kernel/vm_vectors.S` is literally that table,
4 bytes per entry:

```text
_K_VM_event_vector:
1:
	jump 1b;  /*  Reset  */
	jump _K_enter_machcheck;
	jump _K_enter_genex;
	jump _K_enter_debug;
	jump 1b;  /*  4 Rsvd  */
	jump _K_enter_trap0;
	jump 1b;  /*  6 Rsvd  */
	jump _K_enter_interrupt;
```

Interrupts are just events too: event 7, with the interrupt number in `GSR.Cause`.
Taking *any* event turns virtual interrupts off, and `vmrte` brings them back from
`GSR.IE`. One gotcha straight from the spec: there's one event record per virtual CPU,
so if a handler faults before it's saved G0–G3, the record is gone.

Also, how a handler *reads* that record has changed since the spec was written. Rev A
says the ISA has no instructions for G0–G3, so you have to go through
`vmgetregs`/`vmsetregs`, with a little note that future cores might allow direct
access. Spoiler: they do. Linux only keeps the trap under
`CONFIG_HEXAGON_ARCH_VERSION < 4`. On V4+ its entry code is just
`R1:0 = G1:0; R3:2 = G3:2`, and `G1:0 = R1:0` on the way out. Zephyr's Hexagon port
does the same thing w/ `r0 = gelr` and `gsr = r0`.

### Memory: the guest owns the page tables, the VMM owns the TLB

Hexagon's TLB is **software-managed**. No hardware page-table walker, a miss is just an
exception. Under the HVM that exception goes to the VMM, not the guest. The guest hands
the VMM its page tables once via `vmnewmap`, and the VMM fills the TLB from them on
demand:

```mermaid
sequenceDiagram
  participant G as Guest vCPU
  participant HW as Hexagon core
  participant M as VMM
  participant PT as Guest page tables
  Note over G,M: at boot / context switch: vmnewmap(page directory, TABLE)
  G->>HW: r0 = memw(r1)
  HW-->>M: TLB miss (cause 0x70 read, 0x71 write)
  M->>PT: walk the tables vmnewmap registered
  alt valid entry, logical address allowed
    M->>HW: tlbw(entry, index)
    M-->>G: re-run the packet, guest never notices
  else no translation or no permission
    M-->>G: General exception event, GBADVA = faulting address
  end
```

The format comes from the spec, not the core. There's a two-level table where the first
level chops the address space into **1020 4 MB segments** (a 4 MB or 16 MB page sits
right in the first level, smaller pages point to a second-level table), page sizes from
4 KB to 16 MB, and `U`/`R`/`W`/`X` permission bits. For small embedded guests there's
also a plain **linear list** of translations. When the guest edits a mapping it calls
`vmclrmap` so the VMM can toss stale TLB entries.

Why 1020 and not 1024? The HVM maps guest VAs `0x00000000`–`0xfeffffff`. The top
16 MB belongs to the monitor, and fwiw minivm is linked at exactly `0xff000000`.

Linux's early boot in `arch/hexagon/kernel/head.S` shows the whole model in a handful
of lines. Fill a segment table with 4 MB entries, hand it over, jump into your own
virtual address range:

```text
	r1 = #VM_TRANS_TYPE_TABLE
	call	__vmnewmap;

	/*  Jump into virtual address range.  */

	r31.h = #hi(__head_s_vaddr_target)
	r31.l = #lo(__head_s_vaddr_target)
	jumpr r31
```

### Virtual CPUs

`vmstart(pc, sp)` spins up another virtual CPU in the same VM (same address space,
same event vector), and `vmstop` ends the caller. That's how Linux brings up secondary
CPUs under the HVM. minivm keeps it dead simple: each vCPU is pinned to one hardware
thread for life, no scheduler, so you can't have more vCPUs than threads.

## Stuff I noticed along the way

The things that only showed up once I lined the spec, the Linux port, minivm and the
simulators up against each other.

**1. The spec and the core disagree on a cause code.** The spec's general-exception
table lists `0x14` for "fetch in user mode from a page without user permission" and
marks `0x12`–`0x13` reserved. Linux follows the spec (`HVM_GE_C_XUSER 0x14`). The core
actually raises **`0x12`** (`HEX_CAUSE_FETCH_NO_UPAGE` in QEMU's Hexagon target), and
minivm forwards the hardware cause as-is, so `0x12` is what a guest really sees. If
you're writing a guest, match both.

**2. Instruction-fetch faults don't use BADVA.** For a data access the faulting address
is in `BADVA`. For an instruction-fetch TLB miss (cause `0x60`) it's the packet address
in `ELR`. hexagon-sim leaves `BADVA` alone while QEMU happens to set it, so code that
works on QEMU can fall over on the simulator. Cause `0x61` is sneakier: the *packet*
runs off the end of a page. Packets are at most 16 bytes, so minivm resolves
`ELR + 16`, which is guaranteed to land in the next page. Execute-permission faults
don't set `BADVA` either. Same story, use the packet's address.

**3. Linux's event constants don't match its own vector table.** `hexagon_vm.h` defines
`HVM_EV_TRAP 8` and `HVM_EV_INTR 15`, with a comment saying they "should be nuked" lol.
The vector table above puts trap0 at slot 5 and interrupts at slot 7, which is what the
spec says. Trust the spec + the table, not the constants.

**4. The assembler reorders your packet, and that's fine.** I wrote add / load /
compare / jump. The encoding came out ALU, compound compare-jump, load: slot 3 first,
slot 0 last, two source instructions fused into one. When you're reading disassembly,
don't expect source order.

**5. Packet semantics make some "obvious" code wrong.** Writing
`{ p0 = cmp.eq(r5,#0); if (p0) r0 = #1 }`, without `.new`, reads the *old* `p0`. The
assembler won't save you here, b/c it's a legal (and occasionally useful) packet.

**6. Inside the VM there's no "kernel mode" bit you can just flip.** Guest mode is
privileged relative to user mode, but `GSR.UM` and `GSR.IE` only change through events
and `vmrte`. Per the spec, the *only* way into user mode the first time is: set
`GSR.UM` and `GELR`, then `vmrte`. The spec does that with `vmsetregs`, on V4+ you just
write `G1:0`.

## Takeaways

- Think in packets. Inputs are read once, outputs written once, and `.new` is the
  explicit, encoded way to break that.
- Parse bits, duplexes, compound instructions and constant extenders mean
  "instruction count" and "code size" are two different numbers on Hexagon.
- The HVM is a small contract: ~20 `trap1` calls, four guest regs and an event table.
  Learn it once and the OS side of Hexagon gets a lot less mysterious.
- When the spec, Linux and the hardware disagree, the hardware wins. So check what
  QEMU *and* the simulator do, not just one of them.

## References

- *Qualcomm Hexagon V73 Programmer's Reference Manual*, 80-N2040-53 Rev. AB:
  [PDF](https://docs.qualcomm.com/bundle/publicresource/80-N2040-53_REV_AB_Qualcomm_Hexagon_V73_Programmers_Reference_Manual.pdf).
  §3.3 packets, Fig. 3-2 slots, §8.2 hardware loops, §10 encoding and parse bits.
- *Hexagon Virtual Machine Specification*, 80-NB419-3 Rev. A:
  [PDF](https://docs.qualcomm.com/bundle/publicresource/80-NB419-3_REV_A_Hexagin_Virtual_Machine_Specification.pdf).
  Ch. 5 event model, Ch. 7 exceptions, Ch. 9 memory management.
- [qualcomm/hexagonMVM](https://github.com/qualcomm/hexagonMVM): minivm, a VMM
  implementing the spec (see `src/traps.rs`, `src/mon.rs`, `hexagon_vm.h`).
- Linux [`arch/hexagon`](https://github.com/torvalds/linux/tree/master/arch/hexagon):
  `include/asm/hexagon_vm.h`, `kernel/vm_vectors.S`, `kernel/vm_entry.S`, `kernel/head.S`.
- QEMU [`target/hexagon`](https://github.com/qemu/qemu/tree/master/target/hexagon)
  and its [README](https://github.com/qemu/qemu/blob/master/target/hexagon/README).
- LLVM [Hexagon backend](https://github.com/llvm/llvm-project/tree/main/llvm/lib/Target/Hexagon).
  The encodings above are from `llvm-mc` 22.1 (I re-checked them after first writing this with 18, nothing changed).
