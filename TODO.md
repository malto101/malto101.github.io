# Post ideas / TODO

Not published: `TODO.md` is in `exclude:` in `_config.yml`. Move an idea to `_drafts/`
(copy `_drafts/post-template.md`) when you start writing it.

- [x] **Hexagon hardware loops**: `loop0`/`loop1`, `SA`/`LC`, parse-bit loop ends,
  `spNloop0` + `P3`, who saves `LC0` (`_posts/2026-12-28-hexagon-hardware-loops.md`).
- [ ] **A Zephyr context switch on Hexagon, packet by packet**: walk the real entry/exit
  assembly with the `timeline` and `listing` widgets. Follows on from the HVM and
  hardware-loop posts (what's saved where, why `arch_switch` skips `LC0`).
- [x] **Porting Zephyr to a new architecture, the minimum set**: what `arch/` must
  provide (`arch_switch`, IRQ entry, timer, TLS, fatal) and the order to bring them
  up. Possible series (`_posts/2026-12-31-porting-zephyr-to-a-new-arch-the-minimum-set.md`).
- [ ] **The Hexagon TLB without a page walker**: software TLB miss handling, how HVM
  turns it into "the guest owns the page tables", and what it costs.
- [ ] **Reading Hexagon encodings by hand**: parse bits, duplexes, `immext` constant
  extenders, plus an interactive bit-field decoder widget.
- [ ] **Board bring-up: EDL / Sahara / qdl primer**: 9008 mode, what the firehose
  programmer does, eMMC vs UFS. Arduino UNO Q as the concrete example.
- [ ] **The UNO Q debug bridge**: how the BugHopper STM32 drives USB_BOOT / reset over
  HID, scripting reset and EDL entry. (Leave out the report that erases its firmware,
  or mention it only as a warning.)
- [ ] **Toolchain gotchas on Hexagon**: `llvm-mc` vs GNU as, `-mcpu` versions, legal
  packets that are still wrong (the §8.2.5 cases `llvm-mc` doesn't catch are a start).
- [x] **Barrel threads**: IMT, DMT, the V75 PMU events and threads vs OoO
  (`_posts/2026-12-30-hexagon-barrel-threads.md`).

## HVX

- [ ] **HVX from scalar land: your first vector loop** (start here): what HVX is (32 vector
  regs `V0`–`V31`, pairs like `V1:0`, predicates `Q0`–`Q3`, 64B vs 128B mode). Same loop
  three ways: scalar, autovectorized with `-hexagon-autohvx`, and hand-written `Q6_*`
  intrinsics. Run all three on QEMU and walk the asm with the listing widget, following on
  from the asm-reading post. Hook: "why didn't clang vectorize this".
- [ ] **HVX lanes, widening and the vector-pair trick**: why `vmpy` on halfwords gives you a
  register pair, plus `vshuff`/`vdeal` and why lanes come out interleaved. Wants a
  lane-shuffle widget.
- [ ] **Predicates in HVX: Q regs and `vmux`**: branchless conditionals with vector
  predicates vs scalar `P0`–`P3`. Short, could fold into the lanes post.
- [ ] **Who owns the HVX context?**: ties into the Zephyr context-switch idea above.
  `SSR.XA`, why saving vector state is expensive, lazy save. Needs the HVM spec and Zephyr
  sources, not just QEMU, so it's a later one.
- [ ] **Hexagon `vmem` and alignment**: what aligned `vmem` does with a misaligned address
  vs unaligned `vmemu`, and what it costs. QEMU shows the behaviour, timing not checked on
  silicon.

## Hexagon arch

- [ ] **What a packet sees: `.new`, read-before-write and dot-new stores**: inside a packet
  everything reads old values except `.new` operands. `if (p0.new)`, `memw(r1) = r2.new`,
  and the packets the assembler rejects. All checkable with `llvm-mc` and QEMU. Natural
  follow-up to the asm-reading post.
- [ ] **Circular and bit-reversed addressing**: the old-school DSP side. `M0`/`M1`,
  `CS0`/`CS1`, `memh(r0++#2:circ(m0))`, `:brev` for FFTs. A ring buffer with no wrap code,
  using intrinsics, run on QEMU. Not many people write about this.
- [ ] **Fractional math: `:sat`, `:rnd` and Q15**: saturating and rounding multiplies,
  `mpy(r0.h, r1.l):<<1:sat`, plain C vs intrinsics in clang. Widget that shows the overflow.
- [ ] **The Hexagon calling convention, frame by frame**: `allocframe`/`deallocframe`,
  `dealloc_return`, FP/LR, `r0`–`r5` args, `r16`–`r27` callee-saved, leaf vs non-leaf in
  clang 22.
- [ ] **FRAMEKEY and FRAMELIMIT: stack protection in the ISA**: `allocframe` XORs the saved
  LR with FRAMEKEY and checks the stack against FRAMELIMIT. Short post or a section of the
  calling-convention one. Check whether QEMU linux-user ever sets FRAMEKEY to non-zero.
- [ ] **Atomics on Hexagon: `memw_locked` and LL/SC loops**: C11 `atomic_fetch_add` and CAS,
  the retry loops clang emits, `barrier`, `syncht`, and the PRM's memory-ordering section.
- [ ] **Syscalls and TLS from user mode**: `trap0(#1)` and the Linux syscall ABI, `UGP` as
  the thread pointer, how musl sets it up. The Linux user-mode version of the reset-to-main
  post.
- [ ] **Cache ops you can call from user code**: `dcfetch`, `l2fetch`, `dccleana`/`dcinva`,
  and which ones trap in user mode. QEMU only shows run vs trap, not speed.

## Comparisons

- [ ] **DSPs side by side: Hexagon vs the rest**: compare DSP and NPU-ish cores from
  different vendors (Cadence Tensilica HiFi/Vision, CEVA, TI C6x/C7x, Arm Helium on
  Cortex-M, maybe MediaTek APU and Apple's ANE if anything public exists). Axes: VLIW
  width, threads vs single-thread, vector width, how latency gets hidden (threads, DMA,
  TCM, OoO), and toolchain (upstream LLVM or vendor only). Only public docs and things I
  can actually build or run, and say which ones I couldn't.
- [ ] **Hexagon vs the CPU cores next to it**: Oryon vs Cortex-A/X vs Hexagon on the same
  kernel with `llvm-mca` where it works, extending the A55 vs Oryon widget from the barrel
  post.
