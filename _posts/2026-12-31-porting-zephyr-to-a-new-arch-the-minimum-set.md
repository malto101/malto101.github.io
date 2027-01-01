---
title: "Porting Zephyr to a new architecture: the minimum set"
date: 2026-12-31 20:30:00 +0530
categories: [Hexagon, Zephyr]
tags: [zephyr, hexagon, rtos, porting, hvm, h2, qemu, context-switch, tls]
description: >-
  What arch/ actually has to give the Zephyr kernel before hello_world and the scheduler tests pass, in the order I'd bring it up, using the upstream Hexagon port as the worked example.
mermaid: true
---

## TL;DR

Zephyr's [porting guide](https://github.com/zephyrproject-rtos/zephyr/blob/04051cce2661b8130100a666a69fdd0374d7a4b9/doc/hardware/porting/arch.rst)
gives you a list of what an arch must provide. It's a good list, but it doesn't tell you
how *small* the thing is. So I asked the linker instead. For `hello_world` on
`qemu_hexagon`, the kernel library references exactly **nine** out-of-line symbols that
the arch and timer code provide:

```text
arch_coprocessors_disable  arch_cpu_idle  arch_new_thread  arch_tls_stack_setup
sys_clock_cycle_get_32  sys_clock_elapsed  sys_clock_set_timeout
z_hexagon_arch_switch  z_hexagon_fatal_error
```

Build it with `CONFIG_MULTITHREADING=n` and the thread half of that disappears. Add the
entry points the kernel never calls (reset, the event vectors, the IRQ dispatcher), a
handful of inline functions in headers, a linker script and some Kconfig `select`s, and
that's the minimum. The order I'd bring it up in:

1. toolchain and cmake glue
2. board, SoC, devicetree, linker script
3. reset to `z_prep_c()`, then a console
4. event entry/exit and a fatal handler that prints something
5. IRQ dispatch and the interrupt controller
6. the system timer
7. `arch_new_thread()` + `arch_switch()`
8. TLS, idle, done

The worked example is the upstream Hexagon port, which runs as a guest under the
H2 hypervisor on QEMU. Everything below was built with clang 23.1.6 (Hexagon cross
toolchain) and run on `qemu-system-hexagon` 11.0.50 + H2, against Zephyr `main` at
[`04051cc`](https://github.com/zephyrproject-rtos/zephyr/tree/04051cce2661b8130100a666a69fdd0374d7a4b9).
Haven't run any of it on silicon.

## What "an arch" is to Zephyr

Zephyr splits hardware support into three layers and they're easy to mix up at first:

| layer | lives in | Hexagon example | what goes there |
|---|---|---|---|
| arch | `arch/<arch>/`, `include/zephyr/arch/<arch>/` | `arch/hexagon/` | the CPU: boot, exceptions, IRQs, context switch, TLS |
| SoC | `soc/<vendor>/<soc>/` | `soc/qemu/hexagon/` | which linker script, SoC Kconfig defaults |
| board | `boards/<vendor>/<board>/` | `boards/qemu/hexagon/` | devicetree, defconfig, how to run/flash it |

Plus two bits outside all three: a compiler target file in `cmake/compiler/clang/` and
an entry in `arch/Kconfig` + `arch/archs.yml`.

The porting guide's list, roughly: early boot, interrupt and exception handling, thread
context switching, thread creation, an interrupt controller driver, a system clock
driver, toolchain/linker support. CPU idle and fault handling are "partly optional".
MMU, user mode, stack objects and the GDB stub are optional. That matches what I found,
but the list doesn't give you sizes, so here's the linker's version.

## Ask the linker

I built `hello_world` for `qemu_hexagon/qemu_hexagon_virt` and asked `llvm-nm` which
undefined symbols in `libkernel.a` get resolved by the arch library or the timer driver:

```text
== hello_world (default config)
arch_coprocessors_disable arch_cpu_idle arch_new_thread arch_tls_stack_setup
sys_clock_cycle_get_32 sys_clock_elapsed sys_clock_set_timeout
z_hexagon_arch_switch z_hexagon_fatal_error

== hello_world, CONFIG_MULTITHREADING=n
arch_cpu_atomic_idle arch_cpu_idle
sys_clock_cycle_get_32 sys_clock_elapsed sys_clock_set_timeout
z_hexagon_switch_to_main_no_multithreading
```

(`z_hexagon_arch_switch` and `z_hexagon_fatal_error` show up b/c the generic names
`arch_switch()` and `ARCH_EXCEPT()` are inline wrappers in arch headers.)

That's the part the kernel *calls*. The rest of the arch is stuff that calls the kernel
or gets jumped to by the hardware. Every global function from the arch and timer libs
that ended up in `zephyr.elf` for the default `hello_world`, by file:

| file | symbols |
|---|---|
| `hvm_event_vectors.S` | `__start`, `__reset_handler`, `_machine_check_handler`, `_general_exception_handler`, `_debug_handler`, `_trap0_handler`, `_interrupt_handler` |
| `event_handlers.S` | `z_hexagon_enhanced_{machine_check,exception,debug,trap0,interrupt}` |
| `prep_c.c` | `z_prep_c` |
| `irq_manage.c` | `z_hexagon_event_handler`, `arch_irq_enable`, `z_irq_spurious`, `z_hexagon_stack_limit_handler` |
| `intc.c` | `hexagon_intc_ack`, `hexagon_intc_enable` |
| `hexagon_timer.c` | `sys_clock_elapsed`, `sys_clock_set_timeout` |
| `switch.S` | `z_hexagon_arch_switch`, `z_hexagon_thread_start` |
| `thread.c` | `arch_new_thread`, `arch_coprocessors_disable` |
| `tls.c` | `arch_tls_stack_setup`, `z_hexagon_boot_tls_init` |
| `cpu_idle.c` | `arch_cpu_idle` |
| `fatal.c` | `z_hexagon_fatal_error`, `z_hexagon_fatal_error_ctx`, `arch_system_halt`, + 2 helpers |
| `stack_protect.c`, `stacktrace.c` | `z_arch_stack_protection_setup`, `arch_stack_walk` (the board turns on `HW_STACK_PROTECTION` and exception debug, not strictly needed) |

Plus two generic stubs from the timer library itself (`sys_clock_init.c`,
`sys_lpm_hooks_stubs.c`). `sys_clock_cycle_get_32` is missing from the table b/c
`--gc-sections` threw away the kernel functions that call it (in `init.c` and
`busy_wait.c`), so it isn't in the ELF even though `libkernel.a` references it. With `CONFIG_MULTITHREADING=n` the diff is exactly the thread
stuff going away:

```diff
- hexagon_timer.c.obj sys_clock_elapsed
- stack_protect.c.obj z_arch_stack_protection_setup
- switch.S.obj z_hexagon_arch_switch
- switch.S.obj z_hexagon_thread_start
- thread.c.obj arch_coprocessors_disable
- thread.c.obj arch_new_thread
- tls.c.obj arch_tls_stack_setup
+ thread.c.obj z_hexagon_switch_to_main_no_multithreading
```

And then there's the inline layer, which `nm` can't see. These are `static inline` in
arch headers and every one of them has to exist:

| header | functions |
|---|---|
| `include/zephyr/arch/hexagon/arch.h` | `arch_kernel_init`, `arch_k_cycle_get_32/64`, `arch_nop` |
| `include/zephyr/arch/hexagon/arch_inlines.h` | `arch_curr_cpu`, `arch_proc_id`, `arch_num_cpus` |
| `include/zephyr/arch/hexagon/syscall.h` | `arch_syscall_invoke0..6`, `arch_is_user_context` |
| `arch/hexagon/include/irq.h` | `arch_irq_lock`, `arch_irq_unlock`, `arch_irq_unlocked`, `arch_cpu_irqs_are_enabled` |
| `arch/hexagon/include/kernel_arch_func.h` | `arch_is_in_isr`, `arch_switch` |

`syscall.h` is only really needed for userspace, but the kernel headers include it
anyway, so you at least need stubs.

So that's the shape. A dozen C/asm files, a few headers, ~2.2k lines for the files in
the first table on current `main`. The original
[port commit](https://github.com/zephyrproject-rtos/zephyr/commit/5761d7d7077a368c164d01aba959e47a88b65564)
from May was 55 files and +3139 lines including the headers, the linker script and
the cmake glue, and the board came in a separate commit. Since then 62 more commits
have touched `arch/hexagon` (MMU, userspace, SMP, HVX, coredump, LLEXT, PM...) and the
arch dir is ~7.8k lines now. None of that is needed to boot.

## The target, quickly

The [HVM post]({% post_url 2026-12-27-hexagon-isa-and-the-hexagon-vm %}) has the
details. The short version is that Zephyr on `qemu_hexagon` is not bare metal:

```text
qemu-system-hexagon -machine virt   (CPU, PL011 UART)
  └─ H2 (loadlinux)                  (supervisor mode: TLB, IRQs, timer)
       └─ Zephyr, an HVM guest        (guest mode, user threads in user mode)
```

Every privileged thing is a `trap1(#N)` hypercall. Zephyr never writes `SSR` or `EVB`
or a timer register. Events come in through a guest vector table, and the state the
hardware would put in `ELR`/`SSR`/`BADVA` lands in G0–G3 instead. This makes the port
*smaller* than a bare-metal one in a few places (no TLB code, no L2VIC driver) and
weirder in others (you can't just read a cause register, you ask the hypervisor).

## The order

```mermaid
flowchart TD
  T["0. toolchain + cmake<br/>(empty main links)"] --> B["1. board / SoC / DTS / linker.ld"]
  B --> R["2. reset → z_prep_c → z_cstart"]
  R --> C["3. console: printk works"]
  C --> E["4. event entry/exit + fatal"]
  E --> I["5. IRQ dispatch + intc"]
  I --> K["6. system timer"]
  K --> S["7. arch_new_thread + arch_switch"]
  S --> L["8. TLS + idle"]
  L --> X["tests: context, sched, fatal, tls"]
  K -. "MULTITHREADING=n<br/>first milestone" .-> X
```

The rule is that each step has to give you a way to *see* the next one fail. A fatal
handler that prints registers before you write the IRQ code. A console before the fatal
handler. You can wire the timer up before you have threads, since
`CONFIG_MULTITHREADING=n` runs `main()` on a single stack and still needs a working
clock for `k_busy_wait()` and timeouts.

### 0. Toolchain and cmake

Zephyr needs to know the target triple and any odd flags. For Hexagon that's
[`cmake/compiler/clang/target_hexagon.cmake`](https://github.com/zephyrproject-rtos/zephyr/blob/04051cce2661b8130100a666a69fdd0374d7a4b9/cmake/compiler/clang/target_hexagon.cmake),
and the interesting line is the first one:

```cmake
list(APPEND TOOLCHAIN_C_FLAGS -G0)
list(APPEND TOOLCHAIN_CXX_FLAGS -G0)
list(APPEND TOOLCHAIN_LD_FLAGS -G0)
```

`-G0` turns off GP-relative small data, same reason as in the
[reset-to-main post]({% post_url 2026-12-29-hexagon-reset-to-main %}): lld can't link it.
The Zephyr docs also say to use LLVM 23+, b/c older clang miscompiles `~BIT(n)` on
Hexagon ([llvm#205489](https://github.com/llvm/llvm-project/pull/205489)). I used
23.1.6.

On the arch side you need `arch/Kconfig` to have a `config HEXAGON` block, plus
`arch/archs.yml`, `arch/hexagon/CMakeLists.txt` and `Kconfig`. The `select`s in that
block are where a lot of "features" come for free:

```kconfig
config HEXAGON
	bool
	select ARCH_IS_SET
	select ATOMIC_OPERATIONS_BUILTIN
	select BARRIER_OPERATIONS_BUILTIN
	select ARCH_HAS_THREAD_LOCAL_STORAGE
	select USE_SWITCH
	select USE_SWITCH_SUPPORTED
	...
```

(trimmed, the real block on `main` is ~35 lines and most of it is post-minimum stuff.)
`ATOMIC_OPERATIONS_BUILTIN` means "the compiler's `__atomic` builtins work, use them",
so there's no `atomic.c` to write. Clang turns those into `memw_locked` LL/SC loops.
`USE_SWITCH` picks the `arch_switch()` model over the older `arch_swap()`. The porting
guide says prefer it, and SMP requires it, so just start there.

### 1. Board, SoC, devicetree, linker script

The board dir is mostly data. The devicetree gives the kernel its RAM and console:

```dts
chosen {
	zephyr,sram = &sram0;
	zephyr,flash = &sram0;
	zephyr,console = &uart0;
	...
};

sram0: memory@a0000000 {
	compatible = "mmio-sram";
	reg = <0xa0000000 DT_SIZE_M(16)>;
};
```

`board.cmake` is where the "how do I run this" lives. For Hexagon that's `-machine virt
-cpu v73`, H2's `loadlinux` passed as `-bios`, and the Zephyr ELF loaded with
`-device loader`. That last bit is the H2-specific trick: QEMU boots the hypervisor, and
the hypervisor boots whatever ELF is sitting at the guest load address.

The SoC dir for `qemu/hexagon` is basically one line of CMake pointing at the linker
script. The script itself ([`include/zephyr/arch/hexagon/linker.ld`](https://github.com/zephyrproject-rtos/zephyr/blob/04051cce2661b8130100a666a69fdd0374d7a4b9/include/zephyr/arch/hexagon/linker.ld),
297 lines) is mostly Zephyr's common section includes. The arch-specific parts are
small: the `reset` section (the vector table) goes first, and the interrupt stack, which is
also the boot stack, gets its own `NOLOAD` section near the end of RAM.

### 2. Reset to `z_prep_c()`

This is crt0 again, and the vector table is the first thing in the image. Under H2
there are 8 event slots, and each one is a single `jump`
([`hvm_event_vectors.S`](https://github.com/zephyrproject-rtos/zephyr/blob/04051cce2661b8130100a666a69fdd0374d7a4b9/arch/hexagon/core/hvm_event_vectors.S)):

```asm
SECTION_FUNC(reset, __start)
	.p2align 8
	jump #__reset_handler            /* 0: reset */
	jump #_machine_check_handler     /* 1 */
	jump #_general_exception_handler /* 2 */
	jump #_debug_handler             /* 3 */
	jump #_unhandled_event           /* 4: reserved */
	jump #_trap0_handler             /* 5: trap0 (syscalls) */
	jump #_unhandled_event           /* 6: reserved */
	jump #_interrupt_handler         /* 7: interrupt */
```

The reset handler then does what every crt0 does, just with a hypercall where you'd
normally write `EVB`:

```asm
	r0 = ##__start
	trap1(#HEXAGON_VM_vmsetvec)     /* GEVB = our table */
	r29 = ##_interrupt_stack_end    /* boot runs on the ISR stack */
	r30 = #0                        /* end of the FP chain */
	...                             /* zero .bss with a loop0 */
	call ##z_prep_c
```

Booting on the interrupt stack is the normal Zephyr thing. The kernel switches to the
main thread's stack later, inside `z_cstart()`. `z_prep_c()` itself is tiny, it sets up
TLS for the boot context (step 8) and calls `z_cstart()`, which never returns.

### 3. A console

This is the cheapest step on QEMU. The `virt` machine has a PL011 and Zephyr already
has a PL011 driver, so it's `CONFIG_SERIAL=y`, `CONFIG_UART_CONSOLE=y` in the board
defconfig and a `uart0` node in the DTS. `CONFIG_EARLY_CONSOLE=y` gets `printk` working
before the driver's normal init level, which you want while you're still debugging
`z_cstart()`.

On real hardware this is the step that eats a day. On QEMU it's free.

### 4. Events in and out, and a fatal handler

Every event goes through one pair of asm macros in
[`event_handlers.S`](https://github.com/zephyrproject-rtos/zephyr/blob/04051cce2661b8130100a666a69fdd0374d7a4b9/arch/hexagon/core/event_handlers.S).
`EVENT_ENTRY` saves the caller-saved regs (r0–r15, predicates, LR, loop regs, `USR`) plus
GELR/GSR into a frame on the current stack and calls the C dispatcher
`z_hexagon_event_handler(event_num, ctx)`. Callee-saved r16–r27 don't need saving, the
C code preserves them anyway.

`EVENT_EXIT` is where the arch meets the scheduler, and it's the part the porting guide
is strict about. With `USE_SWITCH`, interrupt exit **must** call
`z_get_next_switch_handle()`:

```asm
	r0 = #0
	ISR_STACK_CALL z_get_next_switch_handle
	{
		p0 = cmp.eq(r0, #0)
		if (p0.new) jump:t ##_event_no_switch_\event_id
	}
	r5 = memw(r29+#EVENT_CTX_SCRATCH)            /* old thread */
	{
		r1 = add(r5, #___thread_t_switch_handle_OFFSET)
		call ##z_hexagon_arch_switch
	}
_event_no_switch_\event_id:
	...                                           /* restore the frame */
	trap1(#HEXAGON_VM_vmrte)
```

I like this a lot. Preempting from an interrupt is just a call to the same
`arch_switch()` that a thread uses when it blocks. The interrupted thread's volatile
regs are already in the event frame on its stack, `arch_switch()` saves the callee-saved
half, and when that thread gets switched back in later, the call "returns" right here and
the rest of `EVENT_EXIT` pops the frame and `vmrte`s back to where it was interrupted. No
separate "return from interrupt into a different thread" path.

For the fatal handler, the dispatcher sends events 1, 2 and 3 to
`z_hexagon_fatal_error_ctx()`, which dumps regs and calls the kernel's
`z_fatal_error()`. Write this before you write IRQs, it's how you debug everything
after. From `tests/kernel/fatal/exception`, which deliberately runs a bad packet:

```text
E: exception: cause=0x1d pc=0xa000981c
E:  r0: 0xa0008148 r1: 0xa000981c r2: 0x00000000 r3: 0x00000000
...
E:  pc: 0xa000981c gsr: 0x4000001d gosp: 0x00000000 gbadva: 0xa0fffffc
E: call trace:
E:      0: pc: 0xa000981c
E:      1: pc: 0xa0000f64
E:
E: >>> ZEPHYR FATAL ERROR 0: CPU exception on CPU 0
```

The cause comes out of GSR's low byte (`0x1d` here), which is the guest's version of
`SSR.CAUSE`.

### 5. IRQs and the interrupt controller

Event 7 is "an interrupt happened", and GSR's low byte is the IRQ number. Zephyr's
generic ISR table (`CONFIG_GEN_ISR_TABLES`) does the rest, so dispatch is a table
lookup
([`irq_manage.c`](https://github.com/zephyrproject-rtos/zephyr/blob/04051cce2661b8130100a666a69fdd0374d7a4b9/arch/hexagon/core/irq_manage.c)):

```c
	irq_num = ctx->gsr & GSR_CAUSE_MASK;
	...
	(*nested)++;
	const struct _isr_table_entry *entry = &_sw_isr_table[irq_num];
	entry->isr(entry->arg);
	(*nested)--;

	/* Re-enable the interrupt (H2 disables it on delivery) */
	hexagon_intc_ack(irq_num);
```

`GEN_IRQ_VECTOR_TABLE` is off. Hexagon only has one interrupt event, so there's no
per-IRQ hardware vector to generate. The `nested` count is what `arch_is_in_isr()`
reads, and the kernel checks that all over the place (e.g. to refuse a blocking call from
an ISR).

The "interrupt controller driver" is
[`intc.c`](https://github.com/zephyrproject-rtos/zephyr/blob/04051cce2661b8130100a666a69fdd0374d7a4b9/arch/hexagon/core/intc.c),
107 lines, and it's all `vmintop` hypercalls. The one thing that isn't obvious is that
H2 **masks an IRQ when it delivers it**, so the ack is a re-enable
(`vmintop globen`). I wanted to see what forgetting it looks like, so I commented out
the `hexagon_intc_ack()` call, put a `printk` in the timer ISR, and ran
`samples/synchronization`:

```text
*** Booting Zephyr OS build 4.5.99 ***
thread_a: Hello World from cpu 0 on qemu_hexagon!
timer isr
qemu-system-hexagon: terminating on signal 15 from pid 609313 (timeout)
```

The timer ISR runs once and never again, so no more ticks and `thread_a`'s
`k_msleep(500)` never ends. No fault, no message, it just sits there until `timeout`
kills QEMU. With the ack back in, the two threads ping-pong forever as expected.

`arch_irq_lock()` and `arch_irq_unlock()` are one hypercall each, `vmsetie`, which
returns the old enable state, so that's the key:

```c
static ALWAYS_INLINE unsigned int arch_irq_lock(void)
{
	return hexagon_vm_setie(VM_INT_DISABLE);
}

static ALWAYS_INLINE void arch_irq_unlock(unsigned int key)
{
	hexagon_vm_setie(key);
}
```

One detail in `hexagon_vm_setie()`: the inline asm clobbers r1–r15, r28, r31, the loop
regs, `m0`/`m1`, `USR` and all four predicates. Everything caller-saved, b/c
`trap1` goes to the hypervisor and the hypervisor doesn't promise to keep any of it.
That makes every `irq_lock()` a bit more expensive than you'd hope, register-pressure
wise.

### 6. The system timer

Zephyr wants three things from a timer driver: `sys_clock_set_timeout()` (program the
next interrupt), `sys_clock_elapsed()` (ticks since the last announce) and
`sys_clock_cycle_get_32()`, and the ISR calls `sys_clock_announce()`. On current
`main` there's a generic helper, `system_timer_generic.h`, that implements all of that
on top of two hooks. So
[`hexagon_timer.c`](https://github.com/zephyrproject-rtos/zephyr/blob/04051cce2661b8130100a666a69fdd0374d7a4b9/drivers/timer/hexagon_timer.c)
is 99 lines and the actual hardware part is this:

```c
#define TIMER_CORE_BACKEND_COMPARE_EXACT
#define TIMER_CORE_COUNTER_WIDTH 64

static inline uint64_t timer_driver_cycle_get(void)
{
	uint64_t count;
	__asm__ volatile("%0 = utimer" : "=r"(count));
	return count;
}

static inline void timer_driver_set_compare(uint64_t deadline)
{
	hexagon_vm_timerop(hvmt_settimeout, 0, deadline * hvm_timer_scale);
}

#include "system_timer_generic.h"
```

Read the counter from `UTIMER` directly (no hypercall needed, it's a user-readable
reg), program the deadline with `vmtimerop`. Init asks H2 for the frequency and
resolution, connects the IRQ, and that's it. `COMPARE_EXACT` is there b/c H2's timer
matches on the deadline and a deadline that's already in the past doesn't fire, so the
generic code has to re-check after arming.

At this point `CONFIG_MULTITHREADING=n` works, and that's a good place to stop and run
something:

```text
*** Booting Zephyr OS build 4.5.99 ***
Hello World! qemu_hexagon/qemu_hexagon_virt
```

The single-thread path needs one arch hook, `ARCH_SWITCH_TO_MAIN_NO_MULTITHREADING`,
which on Hexagon just moves `SP` to the main stack, zeroes `FP` and jumps to `main`.
RAM use for that build was 20248 B, vs 26696 B for the normal one.

### 7. Threads: `arch_new_thread()` and `arch_switch()`

This is the core of the port, and honestly the smallest part. `arch_switch(switch_to,
switched_from)` has one contract: save the current thread so that a later switch back
resumes right after this call, store its handle into `*switched_from`, then resume
`switch_to`. It's a [cooperative switch]({% post_url 2026-12-30-hexagon-barrel-threads %}),
so only callee-saved regs matter.

On Hexagon the switch handle is just the `struct k_thread *`, and the regs go into
`thread->callee_saved`, so nothing gets pushed on the stack
([`switch.S`](https://github.com/zephyrproject-rtos/zephyr/blob/04051cce2661b8130100a666a69fdd0374d7a4b9/arch/hexagon/core/switch.S),
config-specific bits trimmed):

```asm
SECTION_FUNC(TEXT, z_hexagon_arch_switch)
	r3 = add(r1, #-___thread_t_switch_handle_OFFSET)   /* old thread */
	r2 = add(r3, #_thread_offset_to_callee_saved)
	{
		memd(r2+#_callee_saved_offset_to_r16) = r17:16
		memd(r2+#_callee_saved_offset_to_r18) = r19:18
	}
	...                                                 /* r20..r27 the same way */
	{
		memd(r2+#_callee_saved_offset_to_r30) = r31:30
		memw(r2+#_callee_saved_offset_to_sp) = r29
	}
	r4 = ugp                                            /* TLS pointer */
	memw(r2+#_callee_saved_offset_to_ugp) = r4
	memw(r1) = r3                                       /* *switched_from = old */

	r2 = add(r0, #_thread_offset_to_callee_saved)       /* new thread */
	...                                                 /* load it all back */
	jumpr r31
```

One packet per four regs, b/c Hexagon can do two `memd` stores per packet. I'll do the
full packet-by-packet version, including why `LC0`/`SA0` aren't in there, in a later
post.

The `_offset_to_*` names come from `offsets.c`, which is the other file every arch
needs. It's a C file full of `GEN_OFFSET_SYM(_callee_saved_t, r16)` lines that the build
compiles and turns into a header of absolute symbols, so asm can use struct offsets
without hand-maintaining them.

`arch_new_thread()` then has to make a brand new thread look like it was switched out.
That's just filling `callee_saved` so the first `arch_switch()` into it lands in a
trampoline
([`thread.c`](https://github.com/zephyrproject-rtos/zephyr/blob/04051cce2661b8130100a666a69fdd0374d7a4b9/arch/hexagon/core/thread.c)):

```c
	memset(&thread->callee_saved, 0, sizeof(thread->callee_saved));
	thread->callee_saved.r16 = (uint32_t)thread_entry;
	thread->callee_saved.r17 = (uint32_t)p1;
	thread->callee_saved.r18 = (uint32_t)p2;
	thread->callee_saved.r19 = (uint32_t)p3;
	thread->callee_saved.r29_sp = (uint32_t)stack_end;
	thread->callee_saved.r31_lr = (uint32_t)z_hexagon_thread_start;
	thread->callee_saved.ugp = (uint32_t)thread->tls;
	thread->switch_handle = thread;
```

`z_hexagon_thread_start` moves r16–r19 into r0–r3, turns interrupts on (`vmsetie`) and
tail-calls the kernel's `z_thread_entry()`. `r30 = 0` from the `memset` ends
backtraces. Setting `switch_handle` last matters for SMP, the kernel spins on it being
non-NULL before it switches to a thread.

With this and step 5 you get preemption for free, b/c the interrupt exit path already
calls `arch_switch()`. `samples/synchronization`:

```text
*** Booting Zephyr OS build 4.5.99 ***
thread_a: Hello World from cpu 0 on qemu_hexagon!
thread_b: Hello World from cpu 0 on qemu_hexagon!
thread_a: Hello World from cpu 0 on qemu_hexagon!
thread_b: Hello World from cpu 0 on qemu_hexagon!
```

### 8. TLS and idle

TLS is optional in principle (`select ARCH_HAS_THREAD_LOCAL_STORAGE`), but C/C++
`thread_local` needs it, Zephyr can keep `errno` in it (`CONFIG_ERRNO_IN_TLS`), and it's
cheap. The arch does two
things: carve the TLS block off the top of each new thread's stack
(`arch_tls_stack_setup()`), and point the thread register at it. On Hexagon the thread
register is `UGP`, and clang 23 emits local-exec TLS like this:

```text
00000000 <get_b>:
       0:	6a0a4000 { 	r0 = ugp
       4:	a09dc000   	allocframe(#0x0) }
       8:	00004000 { 	immext(#0x0)
			00000008:  R_HEX_TPREL_32_6_X	b
       c:	91804000   	r0 = memw(r0+##0x0)
			0000000c:  R_HEX_TPREL_11_X	b
      10:	961ec01e   	dealloc_return }
```

The `TPREL` offsets are **negative**: Hexagon puts the thread pointer at the *end* of
the TLS block. The comment in
[`tls.c`](https://github.com/zephyrproject-rtos/zephyr/blob/04051cce2661b8130100a666a69fdd0374d7a4b9/arch/hexagon/core/tls.c)
spells it out, `UGP` has to point one past the block, rounded up to its alignment. I
changed `new_thread->tls = block + block_size` to `new_thread->tls = block` to see
what that looks like, and ran `tests/kernel/threads/tls`:

```text
START - test_tls_vars_are_per_thread
thread 0: result 1 (expecting 0)
thread 1: result 1 (expecting 0)
thread 2: result 1 (expecting 0)

    Assertion failed at CMAKE_SOURCE_DIR/src/main.c:190: start_tls_test: (passed is false)
Test failed
 FAIL - test_tls_vars_are_per_thread in 0.511 seconds
```

Nothing crashes. Every thread-local just lives one block lower than it should, i.e. on
the thread's own stack right under the TLS block, and `hello_world` would never notice.
So run the TLS test, the porting guide says so too.

Idle is the last one. `arch_cpu_idle()` is called with interrupts locked and has to
return with them enabled, without missing a wakeup in between. H2's `vmwait` returns on
a pending interrupt even while the guest has IE=0, so the order is easy:

```c
void arch_cpu_idle(void)
{
	hexagon_vm_wait();
	hexagon_vm_setie(VM_INT_ENABLE);
}
```

The pending interrupt then fires on the `setie`. `arch_cpu_atomic_idle(key)` is the same
with `setie(key)` at the end. (Trace hooks trimmed from both.)

## Testing it

hello_world and the sync sample prove very little. I ran a few kernel suites that hit
exactly the minimal set, with twister on `qemu_hexagon/qemu_hexagon_virt`:

| scenario | cases passed | what it pokes |
|---|---|---|
| `kernel.threads.tls` | 2/2 | step 8 |
| `kernel.context` | 11/12 (1 skipped) | IRQ lock, idle, busy wait, `arch_is_in_isr`, timer |
| `kernel.context.minimallibc` | 11/12 (1 skipped) | same with minimal libc |
| `kernel.common.stack_protection` | 10/10 | `tests/kernel/fatal/exception`: fatal path |
| `kernel.common.stack_sentinel` | 9/9 | same, sentinel variant |
| `kernel.scheduler` + 6 variants | 21–26 of 33 each (rest skipped) | preemption, time slicing, priorities |

Twister's summary: 12 of 12 configurations passed, 207 of 207 executed test cases
passed, 69 skipped. `kernel.threads.tls.userspace` got filtered out, b/c it needs
`ARCH_HAS_USERSPACE` and Hexagon only selects that with `HEXAGON_MMU`, which is off on
this board.

One thing I noticed and didn't dig into: the time-slicing scheduler variants took about
4 minutes each (246–263 s) while the `no_timeslicing` ones took ~3 s. They pass, it's
just slow on this setup.

If I were bringing up a new arch from scratch I'd add `tests/kernel/threads/thread_apis`
and `tests/kernel/interrupt` to that list. I didn't run them for this post.

## What's not in the minimum

All of these are real and upstream for Hexagon, and none of them is needed to pass the
tests above:

- **MMU and memory domains.** Without them every thread sees all memory, and address
  0 is writable (which hides NULL derefs).
- **Userspace.** Needs the MMU first, plus `trap0` syscall entry and per-thread privileged
  stacks.
- **SMP.** Per-CPU state through `GP`, IPIs, `arch_curr_cpu()` that actually looks
  things up.
- **`HW_STACK_PROTECTION`** via `FRAMELIMIT`. The board turns it on, but it's optional.
- **HVX context switching**, coredump, the GDB stub, LLEXT, PM, `irq_offload`.

`irq_offload` is the one I'd add early anyway, b/c a lot of kernel tests use it to run
code in ISR context.

## Takeaways

- The kernel library references nine out-of-line arch functions. The rest is entry points, inline
  headers and Kconfig.
- Use `USE_SWITCH`. Interrupt exit calls `z_get_next_switch_handle()` and then plain
  `arch_switch()`, so preemption is the same code path as blocking.
- `CONFIG_MULTITHREADING=n` is a real milestone: no switch, no new threads, no TLS.
- Write the fatal handler before IRQs. You'll need it for everything after.
- Under H2 an IRQ is masked on delivery. Forget the re-enable and the timer fires once,
  with no error.
- On Hexagon `UGP` points past the TLS block. Get it wrong and only the TLS test notices.

## References

- Zephyr arch porting guide:
  [`doc/hardware/porting/arch.rst`](https://github.com/zephyrproject-rtos/zephyr/blob/04051cce2661b8130100a666a69fdd0374d7a4b9/doc/hardware/porting/arch.rst)
- Hexagon port, base commit:
  [`5761d7d`](https://github.com/zephyrproject-rtos/zephyr/commit/5761d7d7077a368c164d01aba959e47a88b65564)
  "hexagon: add architecture port", and the board in
  [`5ad3094`](https://github.com/zephyrproject-rtos/zephyr/commit/5ad3094a54898b44d31184c93469213705580092)
- The arch code on `main`:
  [`arch/hexagon/`](https://github.com/zephyrproject-rtos/zephyr/tree/04051cce2661b8130100a666a69fdd0374d7a4b9/arch/hexagon),
  [`include/zephyr/arch/hexagon/`](https://github.com/zephyrproject-rtos/zephyr/tree/04051cce2661b8130100a666a69fdd0374d7a4b9/include/zephyr/arch/hexagon),
  [`drivers/timer/hexagon_timer.c`](https://github.com/zephyrproject-rtos/zephyr/blob/04051cce2661b8130100a666a69fdd0374d7a4b9/drivers/timer/hexagon_timer.c)
- Board doc with the toolchain, QEMU and H2 setup:
  [`boards/qemu/hexagon/doc/index.rst`](https://github.com/zephyrproject-rtos/zephyr/blob/04051cce2661b8130100a666a69fdd0374d7a4b9/boards/qemu/hexagon/doc/index.rst)
- Hexagon toolchain releases: [quic/toolchain_for_hexagon](https://github.com/quic/toolchain_for_hexagon/releases)
- H2: [qualcomm/hexagon-hypervisor](https://github.com/qualcomm/hexagon-hypervisor)
- Hexagon V73 Programmer's Reference Manual (80-N2040-53) and the HVM spec (80-NB419-3)

Builds were clang 23.1.6 (`clang+llvm-23.1.6-cross-hexagon-unknown-linux-musl`), runs
were `qemu-system-hexagon` 11.0.50 (`v11.0.0-1513-gb65a0a079a`) `-machine virt -cpu v73`
with H2's `loadlinux` as BIOS, Zephyr `main` at `04051cc`. The two broken-on-purpose
experiments were local edits, reverted afterwards.
