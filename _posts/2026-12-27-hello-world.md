---
title: "Hello, world (from lower in the stack)"
date: 2026-12-27 17:00:00 +0530
categories: [Meta]
tags: [meta, zephyr, hexagon]
description: >-
  What this blog is for: hands-on notes on Zephyr, Qualcomm Hexagon, LLVM toolchains and board bring-up, and what to expect from the posts.
pin: true
---

I spend most of my time somewhere between a reset vector and a `main()`:
porting [Zephyr](https://zephyrproject.org/) to new architectures, poking at
the Qualcomm Hexagon DSP, and fighting toolchains until they agree with me.

A lot of what I learn doing that ends up in commit messages, review threads
and scratch notes, which is to say nowhere useful. This blog is my attempt to
fix that.

## What to expect

Each post will roughly follow the same shape:

1. **The concept**: what the thing is and why it exists.
2. **What I noticed while implementing it**: the surprises, the debugging
   trail, the bits the docs gloss over.
3. **Takeaways**: what I'd tell myself before starting.

Topics I expect to cover:

- Zephyr kernel and arch-port internals
- Hexagon architecture and getting an RTOS running on it
- LLVM/Clang and linker details that matter for embedded targets
- QEMU, board bring-up and the test tooling around it

## A taste

Here is the kind of thing that makes it onto the list: a compile-time check
that a struct layout matches what the assembly side expects.

```c
#include <zephyr/toolchain.h>
#include <stddef.h>

struct ctx {
	uint32_t r0;
	uint32_t sp;
};

/* the context-switch asm hardcodes this offset */
BUILD_ASSERT(offsetof(struct ctx, sp) == 4, "asm offset out of sync");
```

More soon.
