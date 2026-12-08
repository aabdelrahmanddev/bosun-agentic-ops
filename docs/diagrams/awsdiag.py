"""
awsdiag: a small, dependency-free SVG renderer for AWS-style architecture diagrams.

It follows the conventions of the AWS Architecture Icons deck (the style used in re:Invent sessions and AWS
reference architectures): white canvas, official service icons, AWS group boxes (AWS Cloud, account, Region,
Availability Zone, VPC, public/private subnets), orthogonal black connectors and numbered black step badges with a
matching step list.

Icons in ./icons are the official AWS Architecture Icons (shipped in the open-source `diagrams` package). Services
that are newer than any public icon set available to us are drawn as category-coloured tiles with a monogram and
flagged in the legend: we do not invent icons.
"""
from __future__ import annotations

import base64
import html
import math
import os

HERE = os.path.dirname(os.path.abspath(__file__))
ICON_DIR = os.path.join(HERE, 'icons')
FONT = "'Amazon Ember','Helvetica Neue',Helvetica,Arial,sans-serif"
INK = '#232F3E'
GREY = '#545B64'

# AWS Architecture Icons category colours (2023+ deck)
CAT = {
    'compute': ('#C8511B', '#FF9900'),
    'ai': ('#055F4E', '#56C0A7'),
    'security': ('#BD0816', '#FF5252'),
    'mgmt': ('#B0084D', '#FF4F8B'),
    'analytics': ('#4D27A8', '#A166FF'),
    'network': ('#4D27A8', '#A166FF'),
    'database': ('#2E27AD', '#527FFF'),
    'storage': ('#3F8624', '#7AA116'),
    'integration': ('#B0084D', '#FF4F8B'),
    'general': ('#232F3E', '#545B64'),
    'ours': ('#232F3E', '#3B4A5E'),
}

GROUPS = {
    # kind: stroke, dash, fill, icon, label colour
    'cloud': ('#232F3E', None, 'none', 'aws-logo', '#232F3E'),
    'account': ('#E7157B', None, 'none', 'org-account', '#E7157B'),
    'region': ('#00A4A6', '6 4', 'none', '@region', '#00A4A6'),
    'az': ('#00A4A6', '6 4', 'none', None, '#00A4A6'),
    'vpc': ('#8C4FFF', None, 'none', 'vpc', '#8C4FFF'),
    'public': ('#7AA116', None, '#F2F6E8', 'public-subnet', '#248814'),
    'private': ('#00A4A6', None, '#E6F6F7', 'private-subnet', '#147EBA'),
    'sg': ('#DD344C', None, 'none', None, '#DD344C'),
    'asg': ('#ED7100', '6 4', 'none', None, '#ED7100'),
    'ecs': ('#ED7100', None, 'none', 'fargate', '#ED7100'),
    'generic': ('#7D8998', '6 4', 'none', None, '#545B64'),
    'genericsolid': ('#7D8998', None, 'none', None, '#545B64'),
    'corp': ('#7D8998', None, 'none', 'office', '#545B64'),
    'tenant': ('#7D8998', '4 3', '#FAFAFA', 'users', '#232F3E'),
    'stepfn': ('#E7157B', None, 'none', 'step-functions', '#E7157B'),
}

# Planes we own: colour coding used consistently across every diagram
PLANE = {
    'control': ('#147EBA', '#EAF3FB', 'Control plane'),
    'workflow': ('#ED7100', '#FDF1E6', 'Workflow orchestration'),
    'agent': ('#01A88D', '#E6F6F3', 'Agent harness & runtime'),
    'policy': ('#DD344C', '#FCEBED', 'Policy enforcement'),
    'context': ('#8C4FFF', '#F1EBFF', 'Context & memory'),
    'model': ('#C925D1', '#F9E9FA', 'Model gateway'),
    'integration': ('#7AA116', '#F2F6E8', 'Integration & tool execution'),
    'data': ('#232F3E', '#F2F3F3', 'System of record'),
}

_icon_cache: dict[str, str] = {}


def icon_uri(name: str) -> str:
    if name not in _icon_cache:
        with open(os.path.join(ICON_DIR, name + '.png'), 'rb') as f:
            _icon_cache[name] = 'data:image/png;base64,' + base64.b64encode(f.read()).decode()
    return _icon_cache[name]


def esc(s: str) -> str:
    return html.escape(s, quote=True)


def text_width(s: str, size: float, bold: bool = False) -> float:
    # rough average glyph width for a Helvetica-like face
    w = 0.0
    for ch in s:
        if ch in 'il.,:;|!\'` ':
            w += 0.30
        elif ch in 'mwMW@':
            w += 0.86
        elif ch.isupper() or ch.isdigit():
            w += 0.64
        else:
            w += 0.53
    return w * size * (1.06 if bold else 1.0)


def wrap(s: str, size: float, width: float, bold: bool = False) -> list[str]:
    out: list[str] = []
    for para in s.split('\n'):
        line = ''
        for word in para.split(' '):
            trial = (line + ' ' + word).strip()
            if text_width(trial, size, bold) <= width or not line:
                line = trial
            else:
                out.append(line)
                line = word
        out.append(line)
    return out


class Box:
    def __init__(self, x: float, y: float, w: float, h: float):
        self.x, self.y, self.w, self.h = x, y, w, h

    def anchor(self, side: str, off: float = 0.0) -> tuple[float, float]:
        cx, cy = self.x + self.w / 2, self.y + self.h / 2
        return {
            'l': (self.x, cy + off), 'r': (self.x + self.w, cy + off),
            't': (cx + off, self.y), 'b': (cx + off, self.y + self.h),
        }[side]


class Diagram:
    def __init__(self, name: str, title: str, subtitle: str, width: int, height: int):
        self.name, self.title, self.subtitle = name, title, subtitle
        self.width, self.height = width, height
        self.layers: dict[str, list[str]] = {'groups': [], 'edges': [], 'nodes': [], 'labels': [], 'badges': []}
        self.boxes: dict[str, Box] = {}
        self.label_boxes: dict[str, Box] = {}
        self.uses_placeholder = False

    # ---------- groups ----------
    def group(self, gid: str, kind: str, x: float, y: float, w: float, h: float, label: str = '',
              sub: str = '', stroke: str | None = None, fill: str | None = None, dash: str | None = '-',
              label_color: str | None = None, icon: str | None = '-', bold: bool = False) -> Box:
        s, d, f, ic, lc = GROUPS[kind]
        s = stroke or s
        f = fill or f
        d = d if dash == '-' else dash
        lc = label_color or lc
        ic = ic if icon == '-' else icon
        L = self.layers['groups']
        dash_attr = f' stroke-dasharray="{d}"' if d else ''
        L.append(f'<rect x="{x}" y="{y}" width="{w}" height="{h}" fill="{f}" stroke="{s}" stroke-width="1.5"{dash_attr}/>')
        tx = x + 8
        if ic == 'aws-logo':
            L.append(f'<rect x="{x}" y="{y}" width="40" height="28" fill="{INK}"/>')
            L.append(f'<image href="{icon_uri("aws-logo")}" x="{x + 4}" y="{y + 3}" width="32" height="22" '
                     f'style="filter:brightness(0) invert(1)"/>')
            tx = x + 48
        elif ic == '@region':
            L.append(f'<rect x="{x}" y="{y}" width="28" height="28" fill="{s}"/>')
            L.append(f'<path d="M{x + 9} {y + 7} v15 M{x + 9} {y + 7} h11 l-3 4 l3 4 h-11" stroke="white" '
                     f'stroke-width="1.6" fill="none"/>')
            tx = x + 36
        elif ic:
            L.append(f'<image href="{icon_uri(ic)}" x="{x}" y="{y}" width="28" height="28"/>')
            tx = x + 36
        if label:
            weight = '700' if bold else '400'
            L.append(f'<text x="{tx}" y="{y + 19}" font-size="13" font-weight="{weight}" fill="{lc}">{esc(label)}</text>')
            if sub:
                lw = text_width(label, 13, bold) + 8
                L.append(f'<text x="{tx + lw}" y="{y + 19}" font-size="11" fill="{GREY}">{esc(sub)}</text>')
        b = Box(x, y, w, h)
        self.boxes[gid] = b
        return b

    def plane(self, gid: str, plane: str, x: float, y: float, w: float, h: float, label: str | None = None,
              fill: bool = True) -> Box:
        c, bg, name = PLANE[plane]
        L = self.layers['groups']
        L.append(f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="6" fill="{bg if fill else "white"}" stroke="{c}" '
                 f'stroke-width="1.6"/>')
        L.append(f'<rect x="{x}" y="{y}" width="{w}" height="24" rx="6" fill="{c}"/>')
        L.append(f'<rect x="{x}" y="{y + 12}" width="{w}" height="12" fill="{c}"/>')
        L.append(f'<text x="{x + 10}" y="{y + 16.5}" font-size="12" font-weight="700" fill="white">{esc(label or name)}</text>')
        b = Box(x, y, w, h)
        self.boxes[gid] = b
        return b

    # ---------- nodes ----------
    def node(self, nid: str, icon: str, cx: float, cy: float, label: str = '', size: int = 48, label_side: str = 'b',
             label_width: float = 150, tag: tuple[str, str] | None = None, placeholder: tuple[str, str] | None = None,
             bold_first: bool = True, label_bg: bool = False) -> Box:
        x, y = cx - size / 2, cy - size / 2
        N = self.layers['nodes']
        if placeholder:  # (category, monogram) for services with no public icon
            self.uses_placeholder = True
            cat, mono = placeholder
            a, b = CAT[cat]
            gid = f'g_{nid}'
            N.append(f'<defs><linearGradient id="{gid}" x1="0" y1="1" x2="1" y2="0"><stop offset="0" stop-color="{a}"/>'
                     f'<stop offset="1" stop-color="{b}"/></linearGradient></defs>')
            N.append(f'<rect x="{x}" y="{y}" width="{size}" height="{size}" rx="{size * 0.08}" fill="url(#{gid})"/>')
            fs = size * (0.34 if len(mono) <= 2 else 0.26)
            N.append(f'<text x="{cx}" y="{cy + fs * 0.36}" font-size="{fs}" font-weight="700" fill="white" '
                     f'text-anchor="middle">{esc(mono)}</text>')
            N.append(f'<path d="M{x + size - 11} {y + 3} l8 0 l0 8 z" fill="white" opacity="0.9"/>')
        else:
            N.append(f'<image href="{icon_uri(icon)}" x="{x}" y="{y}" width="{size}" height="{size}"/>')
        box = Box(x, y, size, size)
        self.boxes[nid] = box
        lb = Box(x, y, size, size)
        if label:
            lines = []
            for i, part in enumerate(label.split('\n')):
                for ln in wrap(part, 11.5, label_width, bold=(i == 0 and bold_first)):
                    lines.append((ln, i == 0 and bold_first))
            lh = 14
            if label_side == 'b':
                ty = y + size + 15
                if label_bg:
                    bw = max(text_width(ln, 11.5, b) for ln, b in lines) + 8
                    self.layers['labels'].append(
                        f'<rect x="{cx - bw / 2}" y="{y + size + 3}" width="{bw}" height="{lh * len(lines) + 2}" fill="white"/>')
                for ln, bold in lines:
                    w = '700' if bold else '400'
                    self.layers['labels'].append(
                        f'<text x="{cx}" y="{ty}" font-size="11.5" font-weight="{w}" fill="{INK}" text-anchor="middle">{esc(ln)}</text>')
                    ty += lh
                lb = Box(x, y, size, size + 6 + lh * len(lines))
            elif label_side == 'r':
                ty = cy - (len(lines) - 1) * lh / 2 + 4
                if label_bg:
                    bw = max(text_width(ln, 11.5, b) for ln, b in lines) + 6
                    self.layers['labels'].append(
                        f'<rect x="{x + size + 5}" y="{ty - 12}" width="{bw}" height="{lh * len(lines) + 2}" fill="white"/>')
                for ln, bold in lines:
                    w = '700' if bold else '400'
                    self.layers['labels'].append(
                        f'<text x="{x + size + 8}" y="{ty}" font-size="11.5" font-weight="{w}" fill="{INK}">{esc(ln)}</text>')
                    ty += lh
            elif label_side == 'l':
                ty = cy - (len(lines) - 1) * lh / 2 + 4
                if label_bg:
                    bw = max(text_width(ln, 11.5, b) for ln, b in lines) + 6
                    self.layers['labels'].append(
                        f'<rect x="{x - 11 - bw}" y="{ty - 12}" width="{bw}" height="{lh * len(lines) + 2}" fill="white"/>')
                for ln, bold in lines:
                    w = '700' if bold else '400'
                    self.layers['labels'].append(
                        f'<text x="{x - 8}" y="{ty}" font-size="11.5" font-weight="{w}" fill="{INK}" text-anchor="end">{esc(ln)}</text>')
                    ty += lh
            elif label_side == 't':
                ty = y - 8 - (len(lines) - 1) * lh
                if label_bg:
                    bw = max(text_width(ln, 11.5, b) for ln, b in lines) + 8
                    self.layers['labels'].append(
                        f'<rect x="{cx - bw / 2}" y="{ty - 12}" width="{bw}" height="{lh * len(lines) + 2}" fill="white"/>')
                for ln, bold in lines:
                    w = '700' if bold else '400'
                    self.layers['labels'].append(
                        f'<text x="{cx}" y="{ty}" font-size="11.5" font-weight="{w}" fill="{INK}" text-anchor="middle">{esc(ln)}</text>')
                    ty += lh
        self.label_boxes[nid] = lb
        if tag:
            self.tag(tag[0], cx, y - 4 if label_side != 't' else y + size + 12, tag[1])
        return box

    def tag(self, text: str, cx: float, y: float, color: str = '#DD344C', anchor: str = 'middle') -> None:
        w = text_width(text, 9, True) + 10
        x = cx - w / 2 if anchor == 'middle' else cx
        self.layers['badges'].append(
            f'<rect x="{x}" y="{y - 11}" width="{w}" height="13" rx="6.5" fill="{color}"/>'
            f'<text x="{x + w / 2}" y="{y - 1.5}" font-size="9" font-weight="700" fill="white" text-anchor="middle" '
            f'letter-spacing="0.3">{esc(text)}</text>')

    def chip(self, cid: str, x: float, y: float, w: float, text: str, plane: str | None = None, h: float = 22,
             size: float = 11, sub: str | None = None) -> Box:
        c = PLANE[plane][0] if plane else '#7D8998'
        N = self.layers['nodes']
        hh = h if not sub else h + 13
        N.append(f'<rect x="{x}" y="{y}" width="{w}" height="{hh}" rx="3" fill="white" stroke="{c}" stroke-width="1.2"/>')
        N.append(f'<rect x="{x}" y="{y}" width="4" height="{hh}" rx="1.5" fill="{c}"/>')
        N.append(f'<text x="{x + 10}" y="{y + h / 2 + size * 0.36}" font-size="{size}" fill="{INK}" font-weight="600">{esc(text)}</text>')
        if sub:
            N.append(f'<text x="{x + 10}" y="{y + h / 2 + size * 0.36 + 13}" font-size="{size - 1.5}" fill="{GREY}">{esc(sub)}</text>')
        b = Box(x, y, w, hh)
        self.boxes[cid] = b
        self.label_boxes[cid] = b
        return b

    def note(self, x: float, y: float, w: float, text: str, size: float = 11, color: str = GREY,
             bold: bool = False, anchor: str = 'start', italic: bool = False) -> float:
        lines = wrap(text, size, w, bold)
        lh = size * 1.3
        ty = y
        st = ' font-style="italic"' if italic else ''
        for ln in lines:
            tx = x if anchor == 'start' else (x + w / 2 if anchor == 'middle' else x + w)
            self.layers['labels'].append(
                f'<text x="{tx}" y="{ty}" font-size="{size}" fill="{color}" font-weight="{"700" if bold else "400"}" '
                f'text-anchor="{anchor}"{st}>{esc(ln)}</text>')
            ty += lh
        return ty

    def card(self, x: float, y: float, w: float, h: float, title: str, lines: list[str], color: str = '#7D8998',
             fill: str = 'white', size: float = 10.5, dash: str | None = None) -> Box:
        N = self.layers['nodes']
        da = f' stroke-dasharray="{dash}"' if dash else ''
        N.append(f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="4" fill="{fill}" stroke="{color}" stroke-width="1.2"{da}/>')
        N.append(f'<text x="{x + 10}" y="{y + 17}" font-size="{size + 1}" font-weight="700" fill="{INK}">{esc(title)}</text>')
        ty = y + 33
        for ln in lines:
            for i, part in enumerate(wrap(ln, size, w - 26)):
                prefix = '•' if i == 0 and ln and not ln.startswith(' ') else ''
                if prefix:
                    N.append(f'<text x="{x + 10}" y="{ty}" font-size="{size}" fill="{color if color != "#7D8998" else GREY}">•</text>')
                N.append(f'<text x="{x + 20}" y="{ty}" font-size="{size}" fill="{INK}">{esc(part.strip())}</text>')
                ty += size * 1.32
        return Box(x, y, w, h)

    # ---------- connectors ----------
    def _pt(self, ref, side: str, off: float = 0.0, use_label: bool = True) -> tuple[float, float]:
        if isinstance(ref, tuple):
            return ref
        box = self.label_boxes.get(ref) if (use_label and side == 'b') else self.boxes[ref]
        if box is None:
            box = self.boxes[ref]
        x, y = box.anchor(side, off)
        pad = 3 if ref in self.label_boxes and not isinstance(self.label_boxes.get(ref), type(None)) else 0
        if side == 'l':
            x -= pad
        elif side == 'r':
            x += pad
        elif side == 't':
            y -= pad
        else:
            y += pad
        return (x, y)

    def edge(self, a, b, src: str = 'r', dst: str = 'l', via: list | None = None, label: str = '',
             step: int | None = None, dashed: bool = False, color: str = INK, both: bool = False,
             soff: float = 0.0, doff: float = 0.0, label_at: float = 0.5, step_at: float | None = None,
             width: float = 1.4, label_dx: float = 0.0, label_dy: float = 0.0, arrow: bool = True) -> None:
        p0 = self._pt(a, src, soff)
        p1 = self._pt(b, dst, doff)
        pts = [p0]
        if via:
            pts += via
        else:
            if src in 'lr' and dst in 'lr':
                if abs(p0[1] - p1[1]) > 0.5:
                    mx = (p0[0] + p1[0]) / 2
                    pts += [(mx, p0[1]), (mx, p1[1])]
            elif src in 'tb' and dst in 'tb':
                if abs(p0[0] - p1[0]) > 0.5:
                    my = (p0[1] + p1[1]) / 2
                    pts += [(p0[0], my), (p1[0], my)]
            elif src in 'lr' and dst in 'tb':
                pts += [(p1[0], p0[1])]
            else:
                pts += [(p0[0], p1[1])]
        pts.append(p1)
        d = 'M' + ' L'.join(f'{x:.1f} {y:.1f}' for x, y in pts)
        mid = 'arrow' if color == INK else 'arrow_' + color.strip('#')
        self._ensure_marker(color)
        dash = ' stroke-dasharray="5 4"' if dashed else ''
        me = f' marker-end="url(#{mid})"' if arrow else ''
        ms = f' marker-start="url(#{mid})"' if both else ''
        self.layers['edges'].append(f'<path d="{d}" fill="none" stroke="{color}" stroke-width="{width}"{dash}{me}{ms}/>')
        # label/step position along the polyline
        def at(t: float) -> tuple[float, float]:
            segs = list(zip(pts, pts[1:]))
            total = sum(math.dist(p, q) for p, q in segs) or 1
            target = total * t
            for p, q in segs:
                L = math.dist(p, q)
                if target <= L:
                    r = target / L if L else 0
                    return (p[0] + (q[0] - p[0]) * r, p[1] + (q[1] - p[1]) * r)
                target -= L
            return pts[-1]
        if label:
            lx, ly = at(label_at)
            lx += label_dx
            ly += label_dy
            lines = label.split('\n')
            wmax = max(text_width(s, 10.5) for s in lines) + 8
            hh = 14 * len(lines) + 2
            self.layers['labels'].append(
                f'<rect x="{lx - wmax / 2}" y="{ly - hh / 2}" width="{wmax}" height="{hh}" fill="white" opacity="0.92"/>')
            for i, s in enumerate(lines):
                self.layers['labels'].append(
                    f'<text x="{lx}" y="{ly - hh / 2 + 12 + i * 14}" font-size="10.5" fill="{GREY}" text-anchor="middle">{esc(s)}</text>')
        if step is not None:
            sx, sy = at(step_at if step_at is not None else (0.5 if not label else min(label_at + 0.22, 0.9)))
            self.badge(step, sx, sy)

    def _ensure_marker(self, color: str) -> None:
        if not hasattr(self, '_markers'):
            self._markers: set[str] = set()
        self._markers.add(color)

    def badge(self, n: int | str, x: float, y: float, color: str = '#000000') -> None:
        self.layers['badges'].append(
            f'<circle cx="{x}" cy="{y}" r="10" fill="{color}" stroke="white" stroke-width="1.5"/>'
            f'<text x="{x}" y="{y + 4}" font-size="11.5" font-weight="700" fill="white" text-anchor="middle">{esc(str(n))}</text>')

    # ---------- panels ----------
    def steps(self, x: float, y: float, w: float, items: list[str], title: str = '', size: float = 11.5) -> float:
        L = self.layers['labels']
        if title:
            L.append(f'<text x="{x}" y="{y}" font-size="13" font-weight="700" fill="{INK}">{esc(title)}</text>')
            y += 22
        for i, item in enumerate(items, start=1):
            self.badge(i, x + 10, y - 4)
            lines = wrap(item, size, w - 30)
            ty = y
            for ln in lines:
                L.append(f'<text x="{x + 28}" y="{ty}" font-size="{size}" fill="{INK}">{esc(ln)}</text>')
                ty += size * 1.35
            y = ty + 7
        return y

    def legend(self, x: float, y: float, entries: list[tuple[str, str]], title: str = 'Legend', cols: int = 1,
               colw: float = 220) -> float:
        L = self.layers['labels']
        L.append(f'<text x="{x}" y="{y}" font-size="12" font-weight="700" fill="{INK}">{esc(title)}</text>')
        y0 = y + 16
        for i, (kind, text) in enumerate(entries):
            cx = x + (i % cols) * colw
            cy = y0 + (i // cols) * 20
            if kind.startswith('plane:'):
                c = PLANE[kind[6:]][0]
                L.append(f'<rect x="{cx}" y="{cy - 9}" width="14" height="12" rx="2" fill="{PLANE[kind[6:]][1]}" stroke="{c}"/>')
            elif kind == 'solid':
                L.append(f'<path d="M{cx} {cy - 3} h24" stroke="{INK}" stroke-width="1.4" marker-end="url(#arrow)"/>')
            elif kind == 'dashed':
                L.append(f'<path d="M{cx} {cy - 3} h24" stroke="{INK}" stroke-width="1.4" stroke-dasharray="5 4" marker-end="url(#arrow)"/>')
            elif kind == 'placeholder':
                L.append(f'<rect x="{cx}" y="{cy - 10}" width="14" height="14" rx="1" fill="#7D8998"/>'
                         f'<path d="M{cx + 8} {cy - 9} l5 0 l0 5 z" fill="white"/>')
            elif kind.startswith('tag:'):
                _, label, col = kind.split(':')
                w = text_width(label, 9, True) + 10
                L.append(f'<rect x="{cx}" y="{cy - 11}" width="{w}" height="13" rx="6.5" fill="#{col}"/>'
                         f'<text x="{cx + w / 2}" y="{cy - 1.5}" font-size="9" font-weight="700" fill="white" text-anchor="middle">{esc(label)}</text>')
            elif kind.startswith('color:'):
                col = kind[6:]
                L.append(f'<path d="M{cx} {cy - 3} h24" stroke="#{col}" stroke-width="2" marker-end="url(#arrow_{col})"/>')
                self._ensure_marker('#' + col)
            off = 34 if not kind.startswith('tag:') else text_width(kind.split(':')[1], 9, True) + 18
            L.append(f'<text x="{cx + off}" y="{cy}" font-size="11" fill="{INK}">{esc(text)}</text>')
        rows = (len(entries) + cols - 1) // cols
        return y0 + rows * 20

    # ---------- output ----------
    def svg(self) -> str:
        markers = getattr(self, '_markers', set()) | {INK}
        defs = []
        for c in sorted(markers):
            mid = 'arrow' if c == INK else 'arrow_' + c.strip('#')
            defs.append(f'<marker id="{mid}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" '
                        f'orient="auto-start-reverse" markerUnits="userSpaceOnUse"><path d="M0 1 L10 5 L0 9 z" fill="{c}"/></marker>')
        head = [
            f'<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" '
            f'width="{self.width}" height="{self.height}" viewBox="0 0 {self.width} {self.height}" '
            f'font-family="{FONT}">',
            f'<title>{esc(self.title)}</title>',
            '<defs>' + ''.join(defs) + '</defs>',
            f'<rect width="{self.width}" height="{self.height}" fill="white"/>',
            f'<text x="32" y="42" font-size="22" font-weight="700" fill="{INK}">{esc(self.title)}</text>',
            f'<text x="32" y="64" font-size="13" fill="{GREY}">{esc(self.subtitle)}</text>',
        ]
        foot = 'Icons: AWS Architecture Icons.'
        if self.uses_placeholder:
            foot += ' Tiles with a folded corner = services whose icon is not in the public icon set bundled here (mostly 2025–2026 launches); drawn as category-coloured tiles, not official icons.'
        body = []
        for k in ('groups', 'edges', 'nodes', 'labels', 'badges'):
            body += self.layers[k]
        tail = [f'<text x="32" y="{self.height - 14}" font-size="10" fill="#879196">{esc(foot)}</text>', '</svg>']
        return '\n'.join(head + body + tail)

    def save(self, out_dir: str) -> str:
        path = os.path.join(out_dir, self.name + '.svg')
        with open(path, 'w') as f:
            f.write(self.svg())
        return path
