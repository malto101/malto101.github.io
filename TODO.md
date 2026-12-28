# Post ideas / TODO

Not published: `TODO.md` is in `exclude:` in `_config.yml`. Move an idea to `_drafts/`
(copy `_drafts/post-template.md`) when you start writing it.

- [x] **Hexagon hardware loops**: `loop0`/`loop1`, `SA`/`LC`, parse-bit loop ends,
  `spNloop0` + `P3`, who saves `LC0` (`_posts/2026-12-28-hexagon-hardware-loops.md`).
- [ ] **A Zephyr context switch on Hexagon, packet by packet**: walk the real entry/exit
  assembly with the `timeline` and `listing` widgets. Follows on from the HVM and
  hardware-loop posts (what's saved where, why `arch_switch` skips `LC0`).
- [ ] **Porting Zephyr to a new architecture, the minimum set**: what `arch/` must
  provide (`arch_switch`, IRQ entry, timer, TLS, fatal) and the order to bring them
  up. Possible series.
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
