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
4. Push to `main` and the site rebuilds in a minute or two.

Unfinished posts can live in `_drafts/` (not published).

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
