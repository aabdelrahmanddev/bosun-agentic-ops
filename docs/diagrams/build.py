#!/usr/bin/env python3
"""
Builds the AWS-style architecture diagrams for docs/03-system-design.md.

    python3 docs/diagrams/build.py            # SVG only
    python3 docs/diagrams/build.py --png      # SVG + 2x PNG (needs Google Chrome or Chromium)

Every diagram is defined in diagrams_*.py as a function returning an awsdiag.Diagram.
"""
from __future__ import annotations

import os
import shutil
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

from diagrams_platform import ALL as PLATFORM  # noqa: E402
from diagrams_planes import ALL as PLANES  # noqa: E402
from diagrams_local import ALL as LOCAL  # noqa: E402

ALL = PLATFORM + PLANES + LOCAL

CHROME_CANDIDATES = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    'google-chrome', 'chromium', 'chromium-browser',
]


def chrome() -> str | None:
    for c in CHROME_CANDIDATES:
        if os.path.isabs(c) and os.path.exists(c):
            return c
        if not os.path.isabs(c) and shutil.which(c):
            return shutil.which(c)
    return None


def png(svg_path: str, w: int, h: int) -> None:
    exe = chrome()
    if not exe:
        print('  (no Chrome found: skipping PNG)')
        return
    out = svg_path[:-4] + '.png'
    subprocess.run([exe, '--headless=new', '--disable-gpu', '--hide-scrollbars', '--force-device-scale-factor=2',
                    f'--window-size={w},{h}', f'--screenshot={out}', 'file://' + svg_path],
                   check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def main() -> None:
    want_png = '--png' in sys.argv
    only = [a for a in sys.argv[1:] if not a.startswith('--')]
    for fn in ALL:
        d = fn()
        if only and not any(o in d.name for o in only):
            continue
        path = d.save(HERE)
        print('wrote', os.path.relpath(path, HERE))
        if want_png:
            png(path, d.width, d.height)


if __name__ == '__main__':
    main()
