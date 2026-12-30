---
title: "Barrel threads: why I feel Hexagon doesn't need out-of-order"
date: 2026-12-30 18:00:00 +0530
categories: [Hexagon, Architecture]
tags: [hexagon, microarchitecture, multithreading, vliw, llvm, qemu]
description: >-
  How Hexagon hides latency with hardware threads instead of reordering, from the V1–V4 barrel to V5's DMT to today's clustered V75–V85 cores, and why I think that's the right call for a DSP.
widgets: [hexagon, cpu]
mermaid: true
---

## TL;DR

Big CPUs hide memory latency by reordering one thread's instructions. Hexagon hides it by
**running other threads** in the gap. The early cores (V1–V4) were a pure
[barrel processor](https://en.wikipedia.org/wiki/Barrel_processor): strict round-robin,
one packet per thread every three cycles, nothing for a thread to wait on. V5 made
it dynamic, and by V75 the PMU event list talks about clusters, SMT, a TAGE branch
predictor and up to four packets committed per cycle. But nothing in there looks like a
reorder buffer, and LLVM's models all the way up to V85 are still strictly in-order.

I think that's the right call for what Hexagon actually runs, and this post is me trying to
justify the gut feeling w/ sources and a few things I ran.

## The laptop on my desk

The board host I use is a Snapdragon X Elite laptop
(`Snapdragon(R) X Elite - X1E78100 - Qualcomm(R) Oryon(TM) CPU`, says the registry). Same
die, two very different answers to "how do I keep the ALUs busy":

- the **Oryon** CPU cores, which LLVM models as a big out-of-order machine
- a **Hexagon** NPU sitting next to them, which LLVM models as strictly in-order

You can see it in LLVM's scheduling models. `MicroOpBufferSize` is LLVM's stand-in for the
reorder window. `MCSchedule.h` says 0 means in-order and "> 1 means the processor is
out-of-order", and the default when a model doesn't set it is 0. I read these off LLVM
main as of Dec 3 2026 ([`7b8dd96`](https://github.com/llvm/llvm-project/commit/7b8dd96c075dc7a255da33f08b00be8dc006f01d)),
b/c that's where V83 and V85 show up. The 22.1.8 release stops at V81.

| model | file | `IssueWidth` | `MicroOpBufferSize` |
|---|---|---|---|
| Oryon (Snapdragon X CPU) | [`AArch64SchedOryon.td`](https://github.com/llvm/llvm-project/blob/7b8dd96c075dc7a255da33f08b00be8dc006f01d/llvm/lib/Target/AArch64/AArch64SchedOryon.td#L17-L19) | 14 | 376 |
| Neoverse V2 | [`AArch64SchedNeoverseV2.td`](https://github.com/llvm/llvm-project/blob/7b8dd96c075dc7a255da33f08b00be8dc006f01d/llvm/lib/Target/AArch64/AArch64SchedNeoverseV2.td#L16-L20) | 6 | 320 |
| Skylake client | [`X86SchedSkylakeClient.td`](https://github.com/llvm/llvm-project/blob/7b8dd96c075dc7a255da33f08b00be8dc006f01d/llvm/lib/Target/X86/X86SchedSkylakeClient.td#L14-L18) | 6 | 224 |
| Cortex-A55 | [`AArch64SchedA55.td`](https://github.com/llvm/llvm-project/blob/7b8dd96c075dc7a255da33f08b00be8dc006f01d/llvm/lib/Target/AArch64/AArch64SchedA55.td#L21-L23) | 2 | 0 |
| Hexagon V85 | [`HexagonScheduleV85.td`](https://github.com/llvm/llvm-project/blob/7b8dd96c075dc7a255da33f08b00be8dc006f01d/llvm/lib/Target/Hexagon/HexagonScheduleV85.td#L26-L32) | 4 | not set, so 0 |

So the CPU next door keeps up to 376 micro-ops in flight to find something useful to do
while a load misses. The Hexagon gets four slots and no window at all, and the V79, V81
and V83 models are word for word the same as V85 there. Looks like a terrible
deal tbh. But Hexagon gets its parallel work from other threads instead.

(Those are compiler cost models, not datasheets. LLVM's numbers are whatever someone found
useful for scheduling, so read them as "what kind of machine is this" and not as exact ROB
sizes.)

## What out-of-order is really for

Strip away the branch predictor and the wide decode and an out-of-order core is mostly a
latency-hiding machine. A load misses, and instead of sitting there, the core digs through
the next couple hundred instructions of *the same thread* for ones that don't depend on it.
To do that it needs register renaming, a reorder buffer to retire things in order, wakeup
and select logic, and a lot of speculation. All that area and power goes into one thread.
Great for a browser or a compiler, i.e. one big branchy thread you can't split up.

Rough sketch of the three ways to keep the ALUs busy (no real core looks exactly like this):

```mermaid
flowchart TB
  subgraph IO["In-order"]
    direction LR
    A1["Fetch"] --> A2["Decode"] --> A3["Issue<br/>in program order"] --> A4["Execute"] --> A5["Write back"]
  end
  subgraph OOO["Out-of-order"]
    direction LR
    B1["Fetch"] --> B2["Decode"] --> B3["Rename"] --> B4["Issue queue<br/>any ready op"] --> B5["Execute"] --> B6["Reorder buffer<br/>retire in order"]
  end
  subgraph BAR["Barrel (V1–V4 Hexagon)"]
    direction LR
    C0["PC + regs<br/>x3 threads"] --> C1["Round-robin<br/>1 thread/cycle"] --> C2["Decode"] --> C3["Execute"] --> C4["Write back<br/>to its thread"]
  end
  IO ~~~ OOO ~~~ BAR
```

In-order just stalls if an input isn't ready. Rename, the issue queue and the reorder buffer are what
OoO adds, and that's where the area and power go. And the barrel? Nothing extra in the
pipe, just a PC and reg file per thread, and the independent work comes from the other
threads.

To see the first two side by side I ran the same 8 AArch64 instructions through
`llvm-mca` 22.1.8 on two of LLVM's models: Cortex-A55 (in-order, the little core in a lot of
phones) and Oryon (the big OoO core in my laptop). A load feeds an `sdiv`, which feeds an
`add`. That's the slow chain. Then four `mul`s and an `add` that don't depend on it at all.
llvm-mca assumes every load hits the cache, so the `sdiv` stands in for a miss here.

```text
ldr  x1, [x0, x16]
sdiv x2, x1, x3
add  x4, x2, #1
mul  x5, x5, x6
mul  x5, x5, x6
mul  x5, x5, x6
mul  x5, x5, x6
add  x7, x8, #1
```

```console
$ llvm-mca -mtriple=aarch64 -mcpu=cortex-a55 -iterations=1 -timeline k.s
$ llvm-mca -mtriple=aarch64 -mcpu=oryon-1 -iterations=1 -timeline k.s
```

{% include widget.html name="cpu-mca" data="mca-ooo" fallback="llvm-mca timeline, Cortex-A55 vs Oryon" caption="Replay of the `llvm-mca` 22.1.8 `-timeline` output, letters exactly as it prints them. Cortex-A55 takes 24 cycles, Oryon 17." %}

On the A55 the first `mul` can't go until cycle 10, b/c the `add x4` in front of it is
waiting on the divide and nothing is allowed to pass it. On Oryon the `mul` chain starts
right away (cycle 1) and runs underneath the divide. Look at the `-` cells too: those
instructions are done but sit in the reorder buffer until everything older has retired, so
the `mul`s and the last `add` wait for `add x4` and all retire with it at cycle 16. (llvm-mca's in-order pipeline doesn't print an `R` column, so
the A55 tab has none.)

The third column of the diagram, threads, is the barrel widget further down. I couldn't
give Hexagon its own tab here:

```console
$ llvm-mca -mtriple=hexagon -mcpu=hexagonv81 h.s
error: unable to find instruction-level scheduling information for target triple 'hexagon' and cpu 'hexagonv81'.
note: cpu 'hexagonv81' provides itineraries. However, instruction itineraries are currently unsupported.
```

A DSP's day looks different. There's a fixed real-time target (fps, Mbit/s), extremely
aggressive power and area targets, a mix of signal processing and control code, and a lot
of L2 cache misses (multimedia is data heavy, modem is code heavy). That list isn't mine btw.
While digging around I found the Hot Chips 2013 slide deck on Hexagon
([Codrescu, slide 5](https://pages.cs.wisc.edu/~danav/pubs/qcom/hexagon_hotchips2013.pdf)), and
that's pretty much the whole design brief on one slide. Lots of misses, but also lots of
independent work: audio, voice, sensors, the modem stack, camera. So when one of those
stalls, something else is usually ready to run.

## The barrel trick

The early cores went all in on that. Same deck, slide 12, "Hexagon DSP V1-V4: Interleaved
multi-threading":

- simple round-robin thread scheduling
- number of threads matches execution pipe depth (three threads, three execute stages)
- all instructions complete before the next packet dispatch
- the compiler schedules for zero latency

The core rotates to the next thread every cycle, so "each instruction has three clock
cycles to complete before the next instruction in its thread is issued", and most
instructions don't produce a result until the second or third execute cycle anyway. That
quote is from Microprocessor Report's write-up of the same talk, which I also found
([Gwennap, Aug 2013](https://pages.cs.wisc.edu/~danav/pubs/qcom/hexagon_microreport2013_v5.pdf), p. 2).
It explains the slides better than the slides do tbh.

If a thread only issues every third cycle and every instruction finishes in three, then
the next packet from that thread can never see a result that isn't ready. So there are no
interlocks or hazard checks between a thread's packets, and there's one bypass (MPR's
Figure 2 draws it, from the last execute stage straight into that
thread's next packet). From the thread's POV every instruction has latency 1, and the
compiler can pack dependent work into back-to-back packets without leaving gaps. Qualcomm
pitched that as a feature too, slide 6 says multithreading "increases instructions/VLIW
packet because compiler doesn't need to schedule latency".

LLVM still has a leftover from this btw. Its oldest Hexagon model, V5, has no
operand latencies at all. I counted the `InstrItinData` entries in
[`HexagonDepIICScalar.td`](https://github.com/llvm/llvm-project/blob/7b8dd96c075dc7a255da33f08b00be8dc006f01d/llvm/lib/Target/Hexagon/HexagonDepIICScalar.td#L238-L241)
that carry an operand-cycle list: 0 of 221 for V5, and 215 of 226 for every model from V55
all the way to V85. In the V85 model a load's result is ready in cycle 4 (a `tc_ld` class
like `tc_L2_loadbsw2_io`, `[4, 1, 2]`) and an `add`'s in cycle 3 (`tc_A2_add`,
`[3, 2, 2]`). The V5 entries just say "this goes in any slot" and stop there.

Here's a toy version of the round-robin. Three threads, T1's second packet misses in the
cache. Flip between IMT and DMT (next section) and between 3 threads and 1.

{% include widget.html name="hexagon-barrel" fallback="Cycle-by-cycle IMT vs DMT stepper" caption="Toy model of the scheme on the Hot Chips 2013 slides: 3-cycle packets, some 2-cycle ones, one cache miss. Not measured on anything." %}

With three busy threads IMT is great. Every slot gets used, except the ones belonging to the
thread that's stuck on a miss. Those just go empty, b/c in a strict barrel the slot belongs
to T1 whether T1 can use it or not.

## Where a pure barrel hurts

Click "IMT, 1 thread" in the widget. One packet every three cycles, forever. With one
runnable thread a 600 MHz, three-thread barrel is a 200 MHz in-order core. MPR's version: under IMT
"the execution time of a single thread is essentially the same as that of three threads".

And Hexagon used to have even more threads. Before V4 it was **six**, and V4 cut it to
three. MPR gives two reasons: programmers "had a hard time filling all six threads with useful
work", and instruction latency improved enough that the extra threads weren't needed. Each
thread needs its own reg file too, so fewer threads also means a smaller one.

V5 fixed the rest with **dynamic multithreading** (DMT). The core skips any thread that's
waiting on an L2 miss, waiting for an interrupt, or turned off. The deck covers it on slide
13, and MPR p. 2 has the details. Two I find interesting:

- DMT doesn't make one thread 3x faster. A thread still can't issue its next packet until
  the previous one finishes, so most of the time it runs at the same pace. The win comes
  from packets made only of simple instructions, which finish in **two** cycles. That needed
  "additional forwarding to support 2-cycle packets", so V5 is where the forwarding network
  starts coming back.
- the gains were small: CoreMark +12%, other single-threaded programs 10% to
  20%, multithreaded apps up to 6%, for "just a tweak to the issue logic and some extra
  bypass logic" (MPR's words).

That's the "DMT, 3 threads" tab. While T1 waits on memory, T0 and T2 trade the free cycles
whenever their 2-cycle packets let them, so they finish a few cycles earlier. T1 doesn't get
any faster, it was waiting on memory either way.

## It's not a barrel anymore

Fast forward to the Hexagon 680 (Snapdragon 820). Four scalar threads, each a 4-wide VLIW,
plus **two** HVX vector contexts that any two of the scalar threads can grab. The other two
keep doing scalar work. While digging more I found the 2015 Hot Chips deck on the 680
([Codrescu, slide 8](https://old.hotchips.org/wp-content/uploads/hc_archives/hc27/HC27.24-Monday-Epub/HC27.24.20-Multimedia-Epub/HC27.24.211-Hexagon680-Codrescu-Qualcomm.pdf)),
which draws exactly that.

For the new cores there's no public block diagram that I know of. For V81 and V85 only the
HMX (matrix unit) manuals are public, and those don't talk about threads at all. The newest
core manual I could find is the V75
[PRM](https://docs.qualcomm.com/bundle/publicresource/80-N2040-57_REV_AB_Qualcomm_Hexagon_V75_Programmers_Reference_Manual.pdf)
(Rev. AB, Jan 2024). No diagram in there either, but going through it I found something
almost as good: Table 9-1, the full list of PMU events. You can read a lot of
microarchitecture out of what a chip bothers to count:

| event | what it tells you |
|---|---|
| `COMMITTED_PKT_T0` … `COMMITTED_PKT_T7`, `CYCLES_8_THREAD_RUNNING` | counters for up to eight hardware threads |
| `COMMITTED_PKT_B2B` | "committed one cycle after the earlier packet in the same thread". One thread can issue every cycle now |
| `SMT_CLUSTER0`, `SMT_CLUSTER1`, `SMT_INTERCLUSTER` | threads are split across **two clusters**, and more than one packet can commit per cluster per cycle |
| `CYCLES_4_PACKET_COMMITTED` | up to four packets committed in one cycle |
| `COMMITTED_PKT_6_THREAD_RUNNING_4T_PLUS_2T` (and friends) | how running threads are spread over the clusters |
| `SIMPLE_PACKET`, `SMT_PKT_NOT_SIMPLE_PVIEW_CYCLES` | only "simple" packets can go on the in-cluster SMT thread |
| `CU_BUSY_PVIEW_CYCLES` | "register interlock, register port conflict", so there are interlocks |
| `SMT_CONFLICT_FOR_REG_READ_OR_CU_FWD` | and a forwarding network |
| `REDIRECT_PVIEW_CYCLES` | "redirects such as branch mispredicts", so there's a predictor |
| `TAGE_TABLE_HIT`, `TAGE_BRANCH_OVERRIDE` | and it's a TAGE one, which can override "the bimodal prediction". New in V75, the V73 list doesn't have these |
| `ANY_DU_REPLAY`, `DU_BANK_CONFLICT_REPLAY`, … | conflicts get handled by **replaying** the packet |

V75 looks like an in-order, multi-issue SMT design: a
thread can go back to back when it has the core to itself, and when it doesn't, up to four
packets from different threads can retire in the same cycle. The architecture side changed
to match. §1.2.3 of the PRM is one line long: "Hardware resolves pipeline hazards: pipeline
restrictions do not constrain instruction scheduling". And that's why the LLVM models from
V55 on have real latencies again. (Same section numbers in the V73 PRM btw, none of this
is new in V75 except the TAGE bits.)

What I *didn't* find in that list is anything that smells like out-of-order: no reorder
buffer, no rename, no "instructions retired out of program order" counter. Stalls show up as
replays. And §3.3.2 still says that "architecturally", packets "execute to completion"
before the next packet begins. I read "architecturally" as a promise to software. The
pipeline can do what it likes underneath. So this doesn't prove there's zero OoO in there,
and a PMU list is a weird place to look anyway. Everything I found points at threads
though.

## Hardware threads are just CPUs

To software none of this scheduling is visible. Every hardware thread has its own regs and
shows up as its own CPU. The
[reset-to-main post]({% post_url 2026-12-29-hexagon-reset-to-main %}) left the other threads
asleep, so here they are. Thread 0 comes out of reset, prints its thread ID from `htid`, and
starts threads 1 to 3 with `start(#0xe)`. They come in at the same reset address and run
the exact same code:

```text
	.text
	.globl _start
_start:
	r0 = htid			/* hardware thread ID, 0..7 */
	r1 = add(r0, #'0')
	r2 = ##0x10000000		/* PL011 UARTDR */
	memw(r2) = r1
	r3 = #'\n'
	memw(r2) = r3
	{ p0 = cmp.eq(r0, #0); if (!p0.new) jump:nt 1f }
	r4 = #0xe			/* threads 1, 2, 3 */
	start(r4)
1:	r2 = #0
	stop(r0)
```
{: .asm}

Built for V85 and run on QEMU master. 22.1.8 doesn't know `hexagonv85`, so the `clang`
here is my build of LLVM main at the same `7b8dd96` (plus two stack-protector patches of
mine that don't touch the assembler), linked w/ `ld.lld` 22.1.8. QEMU is master at
[`1774f22`](https://github.com/qemu/qemu/commit/1774f2209b91274da1b83294a08ae1ab08995cd6) (Dec 4 2026, reports itself as
11.1.93). The 11.1.4 release only goes up to `-cpu v73`, master has `v75` to `v85`.

```console
$ clang --target=hexagon -mcpu=hexagonv85 -nostdlib --ld-path=ld.lld -T t.ld t.S -o t.elf
$ qemu-system-hexagon -M virt -cpu v85 -smp 4 -nographic -kernel t.elf
0
3
2
1
$ echo $?
0
```

`t.ld` is one line, `SECTIONS { . = 0; .text : { *(.text*) } }`. Four threads, one copy of
the code, four different `r0`s. That's also why the secondary threads need some way to tell
they're not the boot thread, here it's just `htid != 0`.

Notice the order though. 0, 3, 2, 1. I ran it 20 times and got six different orders:

```console
$ for i in $(seq 20); do qemu-system-hexagon -M virt -cpu v85 -smp 4 -nographic \
    -kernel t.elf | tr -d '\n'; echo; done | sort | uniq -c
      1 0123
      1 0132
      4 0213
      5 0231
      6 0312
      3 0321
```

That's new. Since Oct 2026 QEMU
[runs each Hexagon hardware thread on its own host thread](https://github.com/qemu/qemu/commit/7b23a09d9384)
(that's MTTCG, [`mttcg_supported = true`](https://github.com/qemu/qemu/blob/1774f2209b91274da1b83294a08ae1ab08995cd6/target/hexagon/cpu.c#L927)),
so threads 1 to 3 really do race for the UART. 11.1.4 had it off, and there every run printed
0123. You can still get the old behaviour w/ `-accel tcg,thread=single`, which runs all
four on one host thread, round-robin in chunks of translated code (20 out of 20 runs gave
0123). And `start` itself is just
[`hexagon_start_threads`](https://github.com/qemu/qemu/blob/1774f2209b91274da1b83294a08ae1ab08995cd6/target/hexagon/cpu_helper.c#L402-L419)
kicking every CPU whose bit is set in the mask.

Don't read anything about timing into any of this though. Neither mode is one packet per
cycle, and the host's cores aren't Hexagon's clusters. QEMU is fine for what the threads
do. For timing it's useless.

## So why I feel it doesn't need OoO

Opinion time. Six reasons, in no real order:

**1. The parallelism is already there, at the thread level.** A phone or laptop DSP runs
the modem stack, audio, voice, sensors and a couple of FastRPC offload sessions at once. The
2015 deck sells it as a feature: a "Multi-Threaded DSP can be servicing multiple offload
sessions (concurrent apps for Audio, Camera, Computer Vision (CV), etc.)". An OoO
core spends a lot of silicon finding independent work *inside* one thread. A threaded core
just takes the next thread, and that's basically free in comparison.

**2. The compiler finds the rest.** Within a thread, VLIW packets, compound instructions
and `.new` forwarding pack a lot into each packet already. The 2013 deck has a control-code
example that goes from 1.4 to 3.5 instructions per packet with dot-new predication and
new-value stores. And the code that matters most (FIR, FFT, conv kernels) is loops. Those get
[hardware loops]({% post_url 2026-12-28-hexagon-hardware-loops %}) and software pipelining,
which is OoO done once at compile time instead of every cycle at run time.

**3. Software tells the memory system what's coming.** `dcfetch` and `l2fetch` are
non-blocking. The PRM (§5.10.6) says the thread "does not stall, but rather continues
executing" while the fill happens, and `l2fetch` takes a width, height and stride so it can
prefetch a whole 2D tile. Add TCM and VTCM (memory with no misses at all) and a lot of the
misses an OoO core would hide just never happen.

**4. Predictable is a feature.** Real-time code wants the same timing every run. An
in-order core with fixed latencies is way easier to reason about than one whose speed
depends on what happened to be in a 300-entry window. (Fair enough, shared caches and the
cluster stuff above make modern Hexagon less predictable than a V4 barrel too.)

**5. Power.** Threads that go idle cost almost nothing. The 2013 deck has a slide on this
too (slide 19): near-linear power scaling as threads go idle, which it puts down to clock tree design and
clock gating. The expensive OoO structures burn power whether the speculation pays off or
not.

**6. The OoO cores are right there.** Honestly this one matters most to me. On a Snapdragon
the branchy single-thread stuff runs on the Oryon or Kryo cores, b/c that's what they're
for. The DSP gets the work that's wide, loopy and threaded. Bolting OoO onto the DSP means
paying area and power for a job the Oryon cores already handle.

## Where it bites

The downsides:

- **Single-threaded code is slow.** One thread can't use the whole core. If your offload is
  one big serial loop, a lot of the machine sits idle. You have to split the work across
  threads to get it back.
- **The threads share stuff.** Caches, the L2, and on HVX parts the vector contexts. The
  Hexagon 680 had four scalar threads and two HVX contexts, so thread number three that wants
  vectors waits. MPR also points out that the three threads share the cache, so the hit rate
  drops when they're all running.
- **The compiler matters a lot more.** No hardware fixes a badly scheduled loop, so empty
  slots in clang's packets just stay empty.
- **You're the OoO engine now.** Prefetching, TCM placement, splitting work across threads,
  keeping HVX contexts busy. An out-of-order core does a chunk of that on its own, here
  it's on you.

## What I didn't check

- No timing on silicon. Everything about cycles here comes from the 2013/2015 Hot Chips
  talks, the MPR article and the V75 PMU table. The barrel widget is a toy model of the
  published scheme, not a measurement. The A55 vs Oryon one is real `llvm-mca` output, but
  that's LLVM's cost model of those cores, not the cores themselves.
- The Oryon model in 22.1.8 has no scheduling info for plain `ldr x1, [x0]` (llvm-mca
  stops with "found an unsupported instruction"), so the demo uses the register-offset
  form `ldr x1, [x0, x16]`, which it does know.
- V79 to V85 microarchitecture. Their core PRMs aren't public, so the PMU reading above is
  V75's and I'm assuming the newer cores didn't throw the threads out. LLVM and QEMU treat
  V85 the same way they treat V75, for whatever that's worth.
- I don't know which Hexagon version is in my X Elite, or how many hardware threads and
  clusters it has. The V75 table has counters for up to eight threads and cluster-split
  events up to six, but that's what the architecture can count, not what a given chip
  ships with.
- Whether any of these cores really has no reordering anywhere. I'm going off what's
  public, and the PMU list doesn't show any.

## Takeaways

- Early Hexagon (V1–V4) was a barrel: N threads for N pipeline stages, so a thread never
  waits on its own results and the compiler schedules as if every latency is 1.
- V5 added DMT to skip stalled threads. V75 is a clustered, in-order SMT core with
  forwarding, interlocks, a TAGE branch predictor and up to four packets committed per
  cycle.
- LLVM main models V85 the same way it models V73: four slots, in-order, no reorder
  window.
- What stayed the same: latency still gets hidden by threads, VLIW and software prefetch.
  Still no reorder buffer.
- For a DSP that runs lots of independent, loopy, real-time work next to big OoO CPU cores,
  I think that's the right trade.

## References

- L. Codrescu, *Qualcomm Hexagon DSP: An architecture optimized for mobile multimedia and
  communications*, Hot Chips 25, 2013:
  [PDF](https://pages.cs.wisc.edu/~danav/pubs/qcom/hexagon_hotchips2013.pdf). Slides 5–6
  (requirements), 12 (IMT), 13 (DMT), 19 (power vs threads).
- L. Gwennap, *Qualcomm Extends Hexagon DSP*, Microprocessor Report, Aug 2013:
  [PDF](https://pages.cs.wisc.edu/~danav/pubs/qcom/hexagon_microreport2013_v5.pdf). Six to
  three threads, IMT timing, DMT gains.
- L. Codrescu, *Architecture of the Hexagon 680 DSP for Mobile Imaging and Computer
  Vision*, Hot Chips 27, 2015:
  [PDF](https://old.hotchips.org/wp-content/uploads/hc_archives/hc27/HC27.24-Monday-Epub/HC27.24.20-Multimedia-Epub/HC27.24.211-Hexagon680-Codrescu-Qualcomm.pdf).
  Slide 8 (threads and HVX contexts).
- *Qualcomm Hexagon V75 Programmer's Reference Manual*, 80-N2040-57 Rev. AB, Jan 2024:
  [PDF](https://docs.qualcomm.com/bundle/publicresource/80-N2040-57_REV_AB_Qualcomm_Hexagon_V75_Programmers_Reference_Manual.pdf).
  §1.2.3 pipeline, §3.3.2 sequencing, §5.10.6 prefetch, Table 9-1 PMU events. The
  [V73 one](https://docs.qualcomm.com/bundle/publicresource/80-N2040-53_REV_AB_Qualcomm_Hexagon_V73_Programmers_Reference_Manual.pdf)
  (80-N2040-53) has the same sections, minus the TAGE events.
- *Qualcomm Hexagon V85 HMX Programmer's Reference Manual*, 80-N2040-73 Rev. AB, Dec 2026:
  [PDF](https://docs.qualcomm.com/bundle/publicresource/80-N2040-73_REV_AB_Qualcomm_Hexagon_V85_HMX_Programmers_Reference_Manual.pdf).
  The newest public Hexagon manual, but it's only the matrix unit.
- LLVM main at [`7b8dd96`](https://github.com/llvm/llvm-project/commit/7b8dd96c075dc7a255da33f08b00be8dc006f01d) (Dec 3 2026):
  [`HexagonScheduleV85.td`](https://github.com/llvm/llvm-project/blob/7b8dd96c075dc7a255da33f08b00be8dc006f01d/llvm/lib/Target/Hexagon/HexagonScheduleV85.td),
  [`HexagonDepIICScalar.td`](https://github.com/llvm/llvm-project/blob/7b8dd96c075dc7a255da33f08b00be8dc006f01d/llvm/lib/Target/Hexagon/HexagonDepIICScalar.td),
  [`MCSchedule.h`](https://github.com/llvm/llvm-project/blob/7b8dd96c075dc7a255da33f08b00be8dc006f01d/llvm/include/llvm/MC/MCSchedule.h#L283-L298).
- QEMU master at [`1774f22`](https://github.com/qemu/qemu/commit/1774f2209b91274da1b83294a08ae1ab08995cd6),
  [`target/hexagon`](https://github.com/qemu/qemu/tree/1774f2209b91274da1b83294a08ae1ab08995cd6/target/hexagon): `cpu.c`,
  `cpu_helper.c`, and the
  [MTTCG commit](https://github.com/qemu/qemu/commit/7b23a09d9384).
- [Barrel processor](https://en.wikipedia.org/wiki/Barrel_processor) on Wikipedia, for the
  CDC 6600 and Tera MTA side of the family tree.
