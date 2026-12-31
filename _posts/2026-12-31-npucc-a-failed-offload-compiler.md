---
title: "npucc: a week spent building an offload compiler for Hexagon that lost every race"
date: 2026-12-31 19:00:00 +0530
categories: [Hexagon, Toolchain]
tags: [hexagon, fastrpc, clang, llvm, offload, hvx, benchmark]
description: >-
  I spent a week building a gpucc-style single-source compiler that splits one C file into an Arm host binary and a Hexagon DSP library, glue included. It works on real hardware. It's also slower than one A78C core on every kernel I threw at it.
mermaid: true
---

## TL;DR

I wanted CUDA-style offload for the Hexagon DSP: write one C file, mark a function
`__npu__`, run `npucc app.c -o app`, and that function runs on the CDSP. No IDL, no qaic,
no hand-written stub or skel. After a week I had exactly that, a ~2.6k line clang
LibTooling driver plus a small runtime, and it passes every check on an IQ-9075 board.

Then I benchmarked it and it lost. Every kernel, every config. One Cortex-A78C core at
`-O3` beats a single DSP thread running the same plain C, usually by 2–10×. SQLite
(unmodified, the whole library on the DSP) runs 9× slower. So as a "make my C go faster
for free" tool, it's a failed experiment. This post is the week, day by day, and why it
lost.

## The idea

gpucc (Google's CUDA compiler in clang) and later clang's own CUDA/HIP support do
single-source offload: one TU, the compiler splits it into host and device halves and
generates the launch glue. On a Snapdragon the "device" is a Hexagon DSP, and the normal
way to call into it is FastRPC: you write an `.idl`, run Qualcomm's `qaic` on it to get a
stub (Arm side) and a skel (DSP side), build the skel w/ the Hexagon SDK into a shared
object, and load it into a QuRT user PD at run time.

That's a lot of ceremony for "run this function over there". My bet was that a compiler
could do all of it from the C source alone, and that HVX would make plain C loops fast
enough to be worth it. The first half worked. The second half is where it fell apart.

This is what I wanted to be able to write:

```c
#include <npucc.h>

static float sq(float v) { return v * v; }

__npu__ int energy(__npu_in(n) const float *x, size_t n, __npu_out(1) float *e) {
  float s = 0;
  for (size_t i = 0; i < n; i++)
    s += sq(x[i]);
  *e = s;
  return 0;
}

int main(void) {
  float x[256], e = -1;
  for (int i = 0; i < 256; i++)
    x[i] = (float)(i % 4);
  int rc = energy(x, 256, &e);    /* runs on CDSP0 */
  ...
}
```

`energy()` and everything it calls (`sq` here) goes to the DSP. `main` stays on the Arm
side. Pointer params need a direction (`in`/`out`/`inout`) and a length, b/c the
compiler has to know what to copy or map.

## Day 1: decide what not to build

Most of day 1 was writing two ADRs and a vocab file, which sounds like procrastination but
saved me later.

**Split the source, don't fork clang.** The "proper" design is a native offload mode in
clang (`-fnpu-is-device`, offload bundler, the works), like CUDA/HIP. That means
maintaining an LLVM fork. Instead `npucc` is a driver: it parses the TU with LibTooling,
writes a generated `host.c` and `device.c`, and builds them with stock compilers. Every
intermediate is a plain C file you can open, which turned out to be the single most useful
property all week.

**Don't depend on qaic.** qaic only ships with the proprietary Hexagon SDK. The subset of
signatures I care about (scalars, POD structs, buffers with a direction and length) is
small, so generating the marshalling myself is a few hundred lines. But I keep it
byte-compatible with what qaic would emit, so qaic can act as a cross-check.

**Markers are macros over `annotate`.** `__npu__` expands to
`__attribute__((annotate("npu")))` when `npucc` compiles, and to nothing otherwise. So the
same file still builds as plain host C with stock gcc or clang. That's what made the
benchmarks easy later: same source, two builds.

The pin is upstream LLVM 22.1.x (I used 22.1.8), and the same clang can double as the
Hexagon device compiler. That's the "open" device toolchain. The other one is the
Hexagon SDK.

```mermaid
flowchart LR
  A["app.c"] --> S["npucc<br/>(LibTooling split)"]
  S --> H["host.c<br/>+ generated stub"]
  S --> D["device.c<br/>+ generated skel"]
  S --> I["module.idl<br/>(debug only)"]
  H --> HC["host clang/gcc"] --> E["app<br/>(aarch64)"]
  D --> DC["clang --target=hexagon<br/>or SDK hexagon-clang"] --> L["lib&lt;module&gt;_skel.so<br/>(v73, HVX 128B)"]
  E -. "FastRPC at run time" .-> L
```

## Day 2: the splitter

The splitter walks the AST, finds functions with the `npu` annotation, and computes what I
called the **device closure**: every same-TU function transitively called from an NPU
function. Those get copied into `device.c` and made `static`. Anything that can't go to the
DSP is a compile error at the call site, not a link error three tools later.

The diagnostics were the fun part, tbh. They point at your source, not at generated code:

```text
unannotated-pointer.c:5:28: error: pointer parameter 'x' of NPU function 'f' needs a Direction and Length: __npu_in(n), __npu_out(n) or __npu_inout(n)
```

Other rules that fell out of this day: an NPU function must return `int` (an AEE-style
status code, results only come back through `out` buffers), and touching a global that the
host writes gets a warning, b/c the device gets its own private copy that is never synced.

## Day 3: glue, and a fake DSP

The glue generator writes a stub into `host.c` that packs args into FastRPC's
`remote_arg` layout, and a skel into `device.c` that unpacks them and calls your function.
Here's the stub `npucc` generated for `energy()` (trimmed a little):

```c
int energy(const float *x, size_t n, float *e) {
  unsigned char __npucc_pin[24] = {0};
  npucc_prim_rout __npucc_pout;
  npucc_remote_arg __npucc_pra[4];
  ...
  if (__npucc_n_x > 0xffffffffu / 4u) return npucc_rt_marshal_error("energy", "buffer 'x' is larger than 4 GiB");
  if (!x && __npucc_n_x) return npucc_rt_marshal_error("energy", "buffer 'x' is NULL");
  { uint32_t __l = (uint32_t)__npucc_n_x; memcpy(__npucc_pin + 0, &__l, 4); }
  { uint64_t __v = (uint64_t)n; memcpy(__npucc_pin + 8, &__v, 8); }
  ...
  __npucc_pra[1].buf.pv = (void *)x; __npucc_pra[1].buf.nLen = (size_t)(__npucc_n_x * 4u);
  __npucc_pra[3].buf.pv = (void *)e; __npucc_pra[3].buf.nLen = (size_t)(__npucc_n_e * 4u);
  return npucc_rt_call(&__npucc_module, "energy", NPUCC_SC(2, 2, 2), __npucc_pra);
}
```

The `size_t n` goes over as a `uint64`, b/c Hexagon is ILP32 and the host isn't. The skel
narrows it back and fails the call if it doesn't fit. Every type in the signature also
gets a `_Static_assert(sizeof(T) == host_size)` in the skel, so an ABI mismatch is a build
error instead of corrupted data. The debug `.idl` it writes next to it looks like this:

```text
interface energy_26980da1 : remote_handle64 {
  AEEResult energy(in sequence<float> x, in uint64 n, rout sequence<float> e, rout int32 status, rout int32 raw_status, rout uint64 dev_cycles);
};
```

The other half of day 3 was a `loopback` target: the device side gets built as a host
`.so` and loaded in-process, but it goes through the exact same stub, skel and runtime
code. No hardware needed, so the whole thing is testable with lit/FileCheck in CI. On my
x86 box:

```console
$ npucc --npu-target=loopback -O2 energy.c -o energy && ./energy
energy = 896.0
$ NPUCC_PROFILE=1 ./energy
npucc: profile energy() on loopback: round-trip 0.4 us, device 230 ns
energy = 896.0
```

I also reserved an error range (`0x4E500000`–`0x4E50FFFF`) for transport failures (DSP
missing, PD crashed, bad marshalling), so you can always tell "your function returned an
error" from "the call never happened". `-fnpu-fallback=host` uses that to run the host copy
when the DSP isn't there.

## Day 4: building a real Hexagon library

Two device toolchains: the Hexagon SDK, and the open one (upstream clang 22.1.8 + lld,
freestanding, plus qualcomm/fastrpc on the host side). With the open toolchain the device
compile is just clang:

```console
$ npucc --npu-toolchain=open -O2 -fnpu-module=vs vscale.c -o app -v
 clang --target=hexagon-unknown-none-elf -mv73 -G0 -fpic -mhvx -mhvx-length=128B -fvisibility=hidden -fvectorize -mllvm -hexagon-autohvx -mhvx-ieee-fp -ffp-contract=off -ffreestanding ... -c .../device.c
 clang --target=hexagon-unknown-none-elf -mv73 -G0 -fpic -shared -nostdlib -fuse-ld=lld -Wl,-Bsymbolic ... -Wl,-soname,libvs_skel.so .../device.o -o .../libvs_skel.so
 ...
```

The result is a 5.8 KB skel that exports one symbol and imports a handful:

```console
$ llvm-readelf -h -d --dyn-syms libvs_skel.so
  Class:                             ELF32
  Machine:                           Qualcomm Hexagon
  Flags:                             0x73
  0x0000000e (SONAME)   Library soname: [libvs_skel.so]
     1: 00000260  1180 FUNC    GLOBAL DEFAULT     7 vs_skel_handle_invoke
     2: 00000000     0 NOTYPE  GLOBAL DEFAULT   UND memcpy
     3: 00000000     0 NOTYPE  GLOBAL DEFAULT   UND HAP_perf_get_pcycles
     ...
     6: 00000000     0 NOTYPE  GLOBAL DEFAULT   UND HAP_power_set
```

And the vscale loop (`y[i] = a * x[i]`) did get HVX'd, one 128 B vector per iteration in
a hardware loop:

```text
     800: { 	r5 = add(r5,#0x80)
     804:   	v1 = vmemu(r5+#0x0) }
     808: { 	v1.sf = vmpy(v0.sf,v1.sf) }
     80c: { 	r6 = add(r6,#0x80)
     810:   	vmemu(r6+#0x0) = v1 }  :endloop0
```
{: .asm}

The one real gotcha of the day: see that `-ffp-contract=off` in the command line? Without
it, clang contracts `a*x + y` into `llvm.fmuladd`, and the Hexagon backend won't
HVX-vectorize a loop that has one, b/c HVX has no float FMA. You get scalar `sfmpy`
instead. Easy to check w/ a plain axpy loop on clang 22.1.8:

```console
$ clang --target=hexagon-unknown-none-elf -mv73 -mhvx -mhvx-length=128B \
    -mllvm -hexagon-autohvx -mhvx-ieee-fp -O2 -S axpy.c -ffp-contract=on -o - | grep sfmpy
		r7 += sfmpy(r2,r8)
		...
$ ... -ffp-contract=off ...
		v2.sf = vmpy(v1.sf,v2.sf)
		v3.sf = vadd(v2.sf,v0.sf)
```

So the driver forces `-ffp-contract=off` for the open toolchain. Not the kind of thing
you'd guess from the C source, ngl.

I also ran the generated `.idl` through the SDK's qaic and compared its stub against
mine. Same `sc` word, same bytes on the wire.

## Day 5: on the board

Board: an IQ-9075 EVK (QCS9100, CDSP is a v73), Qualcomm Linux 2.1, kernel 6.18,
fastrpc 1.0.9. Cross-build the host side for aarch64, `adb push` the binary and the skel,
run. Both examples gave the right answers on CDSP0 and CDSP1, with both device
toolchains. The loopback days paid off here: the same skel code just ran.

The stuff I actually cared about checking on hardware:

- **NPU buffers are zero-copy.** `npu_alloc()` gives you rpcmem/dmabuf memory that FastRPC
  maps instead of copying. For an 8 MiB `inout` buffer, ~0.9 ms per call vs ~8.3 ms with
  plain `malloc`.
- **A DSP crash is recoverable.** I wrote an NPU function that stores to address 0. That
  kills the user PD, the call comes back with a transport error, and the next call opens a
  fresh session with device globals back at their initial values.
- **The perf vote works.** `NPUCC_PERF=turbo` makes the skel vote via `HAP_power_set` and
  the CDSP runs at 1459 MHz, vs 1171–1324 MHz when DCVS is in charge. A 2M-iteration
  dependent integer loop drops from ~5.2–5.8 ms to ~4.3–4.6 ms.
- `NPUCC_PROFILE=1` prints host round-trip time and DSP pcycles per call.

So by day 5 the compiler did everything I'd planned. Feeling good. Then I measured.

## Day 6: the benchmark

`bench/bench.c` is one file built two ways: as a plain host program with no `npucc` at all
(clang and gcc, `-O3 -mcpu=cortex-a78c`, one core), and through `npucc` with NPU buffers on
CDSP0. Median µs per call over 20 reps:

| kernel | host clang | host gcc | open balanced | open turbo | sdk balanced | sdk turbo | sdk turbo, copied |
|---|---|---|---|---|---|---|---|
| nop (round trip) | 0.1 | 0.1 | 142 | 134 | 142 | 116 | 119 |
| vscale 4096 f32 | 0.4 | 0.7 | 204 | 201 | 197 | 173 | 165 |
| vscale 4M f32 | 1175 | 1175 | 7218 | 8712 | 6828 | 6262 | 25761 |
| vscale_pf 4M f32 | 1168 | 1172 | 2438 | 2443 | 2244 | 2178 | 20008 |
| fir 64 taps × 1M f32 | 9775 | 7067 | 16335 | 16657 | 10098 | 11261 | 16761 |
| matmul 128 f32 | 273 | 219 | 1025 | 1026 | 946 | 947 | 1058 |
| matmul 256 f32 | 2624 | 2388 | 4900 | 4876 | 3844 | 3782 | 4355 |
| gauss3 1080p u8 | 687 | 754 | 5618 | 8050 | 9018 | 6969 | 11864 |
| gauss3_pf 1080p u8 | 687 | 754 | 3748 | 3876 | 4649 | 4308 | 7922 |
| gauss3 4K u8 | 2752 | 3012 | 23487 | 23650 | 25716 | 26143 | 38584 |
| gauss3_pf 4K u8 | 2749 | 3017 | 9649 | 9634 | 11355 | 11336 | 23741 |

Yeah. Not a single win for the DSP. A few things jump out:

**The call itself costs ~115–150 µs.** That's the `nop` row: a FastRPC round trip with no
work in it. Anything that takes under ~1 ms on the A78C can't win, period. `vscale 4096`
is 0.4 µs on the host and 173 µs offloaded, which is basically all call overhead.

**Plain C on the CDSP is memory-latency bound.** The core is in-order (see the
[barrel threads post](/posts/hexagon-barrel-threads/)), and in my runs HVX loads didn't
get any help from a hardware stream prefetcher, so the vectorized loops just sit there
waiting on DDR. Adding one `l2fetch` per row (the `_pf` rows) gives 1.5–3.6× in this
table. Tiling `fir` into 2048-output blocks was another big jump. That's real, but it's
also hand-tuning, which is exactly what npucc was supposed to save you from.

**Even tuned, the A78C still wins.** The closest is `fir`: 10.1 ms on sdk balanced vs
7.1 ms with host gcc. `matmul 256` is 3.8 ms vs 2.4 ms. Everything else is worse.

**turbo barely matters here.** On the compute-bound spin loop from day 5 it was clearly
visible. On these memory-bound kernels it's mostly noise, sometimes turbo is even slower
(gauss3 1080p open: 5618 vs 8050). Haven't dug into why.

**The SDK compiler beats upstream clang by 0–40%.** It vectorizes more of `fir` and
`matmul`.

**NPU buffers matter a lot.** The copied column is 1.5–9× slower than zero-copy on the big
kernels. If you offload, you have to own the allocation.

Checksums match across all of them, except `fir` on the DSP, which differs by float
rounding.

## Day 7: SQLite, b/c why not

At this point I knew it had lost on speed, so I wanted to at least see how far the "just
compile it for the DSP" part goes. `sqlbench.c` `#include`s the unmodified SQLite 3.50.4
amalgamation, marks the workload functions `__npu__`, and lets the device closure pull in
the whole library. That's a 1.1 MB skel, and the device side imports nothing but libc
string/malloc functions and compiler builtins. In-memory DB, no threads, a stub VFS
(`SQLITE_OS_OTHER`) that only supplies time and randomness.

It just worked, honestly the most satisfying moment of the week. And then the numbers,
50k rows, median of 5, ms:

| workload | host clang | host gcc | open turbo | sdk default | sdk turbo | sdk turbo / host gcc |
|---|---|---|---|---|---|---|
| insert (1 txn) | 25.3 | 24.2 | 203.4 | 178.7 | 175.4 | 7.3× |
| select by pk ×50k | 35.4 | 33.6 | 277.5 | 267.8 | 263.7 | 7.8× |
| create index | 24.0 | 23.8 | 256.7 | 260.6 | 258.1 | 10.8× |
| index range ×5k | 21.0 | 18.3 | 142.5 | 128.8 | 129.9 | 7.1× |
| group by | 30.5 | 29.7 | 361.5 | 349.7 | 348.3 | 11.7× |
| like/glob scan | 29.3 | 29.7 | 272.0 | 269.2 | 269.3 | 9.1× |
| order by text | 47.6 | 48.2 | 418.6 | 420.4 | 415.9 | 8.6× |
| update | 22.0 | 21.2 | 182.8 | 182.1 | 180.4 | 8.5× |
| join | 5.2 | 4.7 | 39.6 | 36.8 | 37.5 | 8.0× |
| printf | 51.7 | 52.0 | 571.2 | 456.4 | 455.8 | 8.8× |
| json | 44.4 | 45.8 | 490.6 | 473.7 | 473.9 | 10.3× |
| delete | 11.2 | 10.6 | 85.8 | 84.2 | 84.1 | 7.9× |
| **total** | **347.7** | **342.1** | **3304** | **3110** | **3095** | **9.0×** |

Checksums identical across all 8 configs, so it's correct. Just 9× slower.

`NPUCC_PROFILE=1` says device pcycles divided by round-trip time is 1.44 GHz for every
workload, and `default` and `turbo` land at the same wall time: under sustained load DCVS
climbs to the turbo clock on its own. The call overhead is noise at this scale. So the
DSP is running at maybe 0.6× the A78C's clock (if that core is near 2.4 GHz, I didn't pin
it), and getting 4–5× less work done per clock on top. Which is what you'd expect from
branchy, pointer-chasing scalar code on an in-order VLIW core with one thread. That's the
worst possible workload for this machine, and I picked it on purpose.

## So why did it fail?

The compiler part didn't fail. Splitting, closure, glue, two toolchains, crash recovery,
zero-copy, all of it works and is tested. What failed is the premise: that plain C,
auto-offloaded, would be fast on the DSP.

- **One thread.** A synchronous FastRPC call runs your function on one DSP thread. Hexagon
  is built to hide latency w/ several hardware threads, and a single-threaded naive loop
  uses none of that.
- **No VTCM, no DMA.** Fast Hexagon code stages tiles into VTCM and keeps HVX fed from
  there. Plain C reading DDR through the cache is the slow path.
- **Autovectorization is the floor, not the ceiling.** The serious Hexagon kernels are
  written w/ HVX intrinsics. clang autovectorizing a loop gets you started, it doesn't get
  you close.
- **The A78C is just really good.** Big out-of-order core, good prefetchers, high clock.
  Plain C is exactly what it's designed for.

All of that is fixable in principle (async calls, multi-threaded device side, VTCM tiling
helpers), but none of it is "write one C file and mark a function". At that point you're
writing Hexagon code, and the compiler is just saving you the IDL.

What's left that's actually worth something is the boring stuff: moving work *off* the
CPU, for power or to free up a core, or running things in parallel with the host. I
haven't measured power, so I can't tell you if that pays either.

## Takeaways

- A FastRPC call costs ~115–150 µs on this board. Budget for that before anything else.
- Plain C on the CDSP is memory-latency bound. `l2fetch` alone gave 1.5–3.6×.
- Upstream clang won't HVX-vectorize float `a*b+c` unless you pass `-ffp-contract=off`.
- Own your buffers. Copied vs zero-copy was up to 9× on big kernels.
- Generating FastRPC glue straight from C is very doable without qaic. It just doesn't make
  the code faster.

The repo isn't public yet. If I come back to it, the next step is a multi-threaded device
side and VTCM, and probably throwing away the "zero effort" promise.

## References

- [Compiling CUDA with clang](https://llvm.org/docs/CompileCudaWithLLVM.html) (the gpucc lineage)
- [Clang LibTooling](https://clang.llvm.org/docs/LibTooling.html)
- [qualcomm/fastrpc](https://github.com/qualcomm/fastrpc) (the open FastRPC host library)
- [SQLite amalgamation](https://sqlite.org/amalgamation.html)
