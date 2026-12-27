---
# Kitchen-sink page for the shared widget kit. Lives in _drafts so it never publishes.
# Preview with `jekyll s --drafts`. If a component looks off here it looks off everywhere.
title: "Widget gallery"
date: 2026-12-27 00:00:00 +0530
categories: [Meta]
tags: [meta]
description: Every shared widget, diagram block and highlight in one place.
widgets: [hexagon]
---

Everything here comes from `assets/css/widgets.css` and `assets/js/widgets/core.js`.
Topic modules (here `hexagon`) are listed in front matter.

## Timeline from inline JSON

{% capture demo %}
{ "lanes": [ { "id": "app", "label": "App" }, { "id": "drv", "label": "Driver" }, { "id": "hw", "label": "Hardware" } ],
  "steps": [
    { "lane": "app", "tag": "write()", "text": "App asks the driver to send a byte.", "state": { "TXFIFO": "0", "IRQ": "off" } },
    { "lane": "drv", "tag": "fifo push", "text": "Driver pushes it to the FIFO and enables the TX interrupt.", "state": { "TXFIFO": "1", "IRQ": "on" }, "changed": ["TXFIFO", "IRQ"] },
    { "lane": "hw", "tag": "shift out", "text": "UART shifts it out, FIFO drains, IRQ fires.", "state": { "TXFIFO": "0", "IRQ": "pending" }, "changed": ["TXFIFO", "IRQ"] }
  ] }
{% endcapture %}
{% include widget.html name="timeline" json=demo caption="`timeline` with config inline via a Liquid capture" %}

## Timeline from `_data/widgets/hvm-syscall.yml`

{% include widget.html name="timeline" data="hvm-syscall" caption="Same widget, config from a data file" %}

## Topic widgets

{% include widget.html name="hexagon-packet" caption="`hexagon-packet`" %}

{% include widget.html name="hexagon-slots" caption="`hexagon-slots`" %}

## Static blocks (no JS needed)

<div class="w-widget">
  <div class="w-bar"><button class="w-btn is-on" type="button">is-on</button><button class="w-btn" type="button">w-btn</button><button class="w-btn" type="button" disabled>disabled</button></div>
  <div class="w-title">w-title: { r0 = add(r1,r2) }</div>
  <div class="w-phases"><span class="w-phase is-done">is-done</span><span class="w-phase is-on">is-on</span><span class="w-phase">w-phase</span></div>
  <div class="w-split" style="--split: 3fr 2fr">
    <div class="w-stack">
      <div class="w-card"><div class="w-card-h">w-card-h</div><div class="w-card-body"><div class="w-muted">w-muted</div><div class="w-text-ok">w-text-ok</div><div class="w-text-warn w-strike">w-text-warn w-strike</div></div></div>
    </div>
    <div class="w-kv">
      <div class="w-kv-row"><span>r0</span><span>1</span></div>
      <div class="w-kv-row is-src"><span>is-src</span><span>2</span></div>
      <div class="w-kv-row is-dst"><span>is-dst</span><span>3</span></div>
      <div class="w-kv-row is-changed"><span>is-changed</span><span>4</span></div>
    </div>
  </div>
  <div class="w-grid" style="--cols: 3">
    <div class="w-box"><div class="w-box-h">w-box</div><div class="w-box-sub">w-box-sub</div><div class="w-placeholder">free</div></div>
    <div class="w-box is-full"><div class="w-box-h">is-full</div><div class="w-chip"><span class="w-chip-h">w-chip</span><span class="w-chip-sub">w-chip-sub</span></div></div>
    <div class="w-box"><div class="w-chip is-bad"><span class="w-chip-h">is-bad</span></div></div>
  </div>
  <p class="w-note">w-note: the one-line explanation under a diagram.</p>
  <p class="w-aside">w-aside: a side remark.</p>
  <pre class="w-out">w-out: $ some command</pre>
  <pre class="w-out is-ok">w-out is-ok</pre>
  <pre class="w-out is-bad">w-out is-bad</pre>
</div>

## Highlights, tables, legends

<div class="w-table-wrap"><table class="w-compact">
<thead><tr><th>field</th><th>bits</th></tr></thead><tbody>
<tr><td>parse</td><td class="w-nowrap"><code>0000 <span class="w-hl w-hl-blue">01</span> <span class="w-hl w-hl-green">11</span> <span class="w-hl w-hl-amber">00</span> <span class="w-hl w-hl-purple">10</span> <span class="w-hl w-hl-red">bad</span></code></td></tr>
</tbody></table></div>
<p class="w-legend"><span class="w-hl w-hl-blue">blue</span> accent, <span class="w-hl w-hl-green">green</span> ok, <span class="w-hl w-hl-amber">amber</span> warn/changed, <span class="w-hl w-hl-purple">purple</span> extra, <span class="w-hl w-hl-red">red</span> bad.</p>

## Mermaid, for anything static and boxy

Set `mermaid: true` and use a fenced `mermaid` block. Prefer it over hand-drawn HTML for
flowcharts and sequence diagrams.
