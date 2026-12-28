#!/usr/bin/env python3
"""Flag writing tells in prose and comments: semicolons used as punctuation, em dashes,
and stock AI phrases. Code blocks, inline code and <code> are ignored.

  tools/voice-lint.py                 # every tracked text file
  tools/voice-lint.py FILE...         # just these
  tools/voice-lint.py --msg FILE      # a commit message (used by .githooks/commit-msg)

Exits 1 if anything was found.
"""
import re
import subprocess
import sys

PHRASES = [
    'delve', 'it\'s worth noting', 'it is worth noting', 'in conclusion', 'let\'s dive',
    'dive into', 'seamless', 'robust', 'leverage', 'in today\'s', 'a testament to',
    'game-changer', 'unlock', 'navigate the', 'tapestry', 'crucial',
]
ATTRIB = re.compile(r'co-authored-by|generated (with|by) .*(claude|ai\b)|noreply@anthropic|\U0001f916', re.I)
TEXT = re.compile(r'\.(md|ya?ml|html|js|css|scss|txt)$')


def strip(line, kind):
    if kind in ('md', 'yml', 'msg'):
        line = re.sub(r'`[^`]*`', '', line)
    line = re.sub(r'<code>.*?</code>', '', line)
    line = re.sub(r'\{[^}]*\}', '', line)          # asm packets like { r0 = #0; r1 = #0 }
    line = re.sub(r'"[^"]* = [^"]*"', '', line)      # quoted asm, e.g. tag: "R1:0 = G1:0; ..."
    if kind in ('js', 'css'):
        m = re.search(r'(//|/\*|^\s*\*)(.*)', line)
        line = re.sub(r"'[^']*'", '', m.group(2)) if m else ''
    return line


def check(path, text, kind):
    bad = 0
    fence = False
    for n, raw in enumerate(text.split('\n'), 1):
        if kind == 'md' and raw.lstrip().startswith('```'):
            fence = not fence
            continue
        if fence:
            continue
        line = strip(raw, kind)
        why = []
        if '; ' in line or (line.rstrip().endswith(';') and kind not in ('css', 'js')):
            why.append('semicolon')
        if '\u2014' in line:
            why.append('em dash')
        low = line.lower()
        why += ['"%s"' % p for p in PHRASES if p in low]
        if kind == 'msg' and ATTRIB.search(line):
            why.append('AI attribution')
        if why:
            bad += 1
            print('%s:%d: %s: %s' % (path, n, ', '.join(why), raw.strip()[:120]))
    return bad


def main(argv):
    if argv[:1] == ['--msg']:
        text = open(argv[1]).read()
        text = '\n'.join(l for l in text.split('\n') if not l.startswith('#'))
        return 1 if check('commit message', text, 'msg') else 0
    files = argv or subprocess.check_output(['git', 'ls-files']).decode().split('\n')
    bad = 0
    for f in files:
        if not TEXT.search(f) or f.startswith(('LICENSE', 'CLAUDE.md', 'tools/', '_includes/hexagon/encoding-table')):
            continue
        kind = f.rsplit('.', 1)[1].replace('yaml', 'yml').replace('scss', 'css')
        try:
            bad += check(f, open(f, encoding='utf-8').read(), kind)
        except OSError:
            pass
    return 1 if bad else 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
