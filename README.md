# malto101.github.io

Source for my blog at **<https://malto101.github.io>**: notes on Zephyr RTOS,
Qualcomm Hexagon, toolchains and embedded bring-up.

Built with [Jekyll](https://jekyllrb.com/) and the
[Chirpy](https://github.com/cotes2020/jekyll-theme-chirpy) theme, deployed by
GitHub Actions (`.github/workflows/pages-deploy.yml`) on every push to `main`.

## Writing a post

1. Copy `_drafts/post-template.md` to `_posts/YYYY-MM-DD-slug.md`.
2. Fill in the front matter (`title`, `date`, `categories`, `tags`, `description`).
3. Put images under `assets/img/posts/<slug>/` and reference them as
   `/assets/img/posts/<slug>/file.png`.
4. For link previews, add a 1200x630 card as `assets/img/posts/<slug>/og.png` and set
   `image: {path: ..., alt: ...}`. It only shows up in og:image and twitter:image,
   `assets/css/site.css` hides it on the site itself. Posts without one fall back to
   `social_preview_image` (the GitHub avatar).
5. Push to `main` and the site rebuilds in a minute or two.

Unfinished posts can live in `_drafts/` (not published).
Post ideas are tracked in `TODO.md` (excluded from the build).
Check text with `tools/voice-lint.py` and enable the commit-msg hook with
`git config core.hooksPath .githooks`.

## Widgets and diagrams

One shared kit so every animation, diagram and annotated table looks the same.

| Piece | Where |
|---|---|
| Design tokens + components (`w-*` classes, `is-*` states) | `assets/css/widgets.css` |
| Helpers, `stepper`, `tabs`, `kv`, `listing`, registry, generic `timeline` widget | `assets/js/widgets/core.js` |
| Topic widgets (code-heavy, one file per topic) | `assets/js/widgets/<topic>.js` (+ optional `assets/css/widgets/<topic>.css`) |
| Data-driven widget configs | `_data/widgets/<name>.yml` |
| Loader (reads front matter) | `_includes/metadata-hook.html` |
| Frame + no-JS fallback + caption | `_includes/widget.html` |
| Live reference of every component | `_drafts/widget-gallery.md` (preview with `--drafts`) |

In a post:

```liquid
---
widgets: true            # core only; or [hexagon] to also load assets/js/widgets/hexagon.js
---
{% include widget.html name="timeline" data="hvm-syscall" caption="A syscall under HVM" %}
{% include widget.html name="hexagon-packet" fallback="Interactive packet stepper" %}
```

- **Sequence / "what happens step by step"** diagrams need no JS: write a
  `_data/widgets/<name>.yml` with `lanes` and `steps` (see `hvm-syscall.yml`) and use
  `name="timeline"`. For a one-off, `{% capture cfg %}{...json...}{% endcapture %}` and
  pass `json=cfg`.
- **New interactive widget:** in `assets/js/widgets/<topic>.js`,
  `Widgets.register('<topic>-<thing>', function (root, cfg, W) { ... })`. Build it from
  `W.h`, `W.tabs`, `W.stepper({ last, render, back, reset })`, `W.kv` and `W.listing`
  (code rows with `is-now`/`is-next`), write
  `render(i)` as a pure function of the step index, and use only `w-*` classes. Add it
  to the gallery.
- **Static diagrams:** prefer Mermaid (`mermaid: true`). For bit fields and legends use
  `w-hl w-hl-{blue,green,amber,purple,red}` inside a `w-table-wrap` / `table.w-compact` (add `w-tight` for wide cycle grids).
- Colours: blue = active/source, green = ok/written, amber = changed/warning,
  red = error, purple = extra category. Use the `--w-*` variables, not raw hex.

## Hover glossary

Every post gets a hover glossary (`assets/js/glossary.js` + `assets/css/glossary.css`,
wired up in `_includes/metadata-hook.html`). Terms live in `_data/glossary.yml`:

```yaml
vliw:
  term: VLIW
  expand: very long instruction word        # optional, shown greyed out
  match: [VLIW]                             # optional, exact case-sensitive spellings
  short: "One or two sentences, in the blog's voice."
  link: https://en.wikipedia.org/wiki/Very_long_instruction_word   # optional
```

- Only the first occurrence of each entry on a page is marked. Prose matches, and so
  does an inline `code` span whose whole text is one of the spellings (`` `LC0` ``).
- Headings, links, fenced code and widgets are skipped.
- Internal links (`/posts/...#anchor`) are fine, and they're dropped on their own page.
- Quote `short:` values, since YAML chokes on `: ` inside them.
- Opt a post out with `glossary: false`.
- Instructions: add `asm: [cl0]` (mnemonic spellings) to an entry. Those match a whole
  inline code span, and inside a fenced block tagged with `{: .asm}` on the line after the
  closing fence, the first use of each one per block is marked (comments are skipped).
  Use `match: false` for mnemonics that are English words (`add`, `call`) so prose
  doesn't get marked.

## Local preview

With Ruby + Bundler:

```sh
bundle install
bundle exec jekyll s --drafts -l    # http://127.0.0.1:4000
```

Or with Docker, no local Ruby needed:

```sh
docker run --rm -it -v "$PWD":/srv -w /srv -p 4000:4000 ruby:3.4 \
  sh -c 'bundle install && bundle exec jekyll s -H 0.0.0.0 --drafts'
```

## License

Posts are © Dhruv Menon. The site scaffolding comes from
[chirpy-starter](https://github.com/cotes2020/chirpy-starter) (MIT, see `LICENSE`).
