// Layout and SVG renderer for the architecture views.
//
// The model (model.mjs) places nodes and groups on an 8 px grid and names the sides its connectors leave
// and enter. This file turns that into geometry (orthogonal routes, arrowheads, step callouts), draws it as
// SVG with presentation attributes only (so an exported file needs no stylesheet), and lints the result:
// a line through an icon or a label, two overlapping labels or a crossing is a build error, not something
// to find by eye.

export const STYLE = {
  ink: '#232F3E',
  muted: '#545B64',
  orange: '#FF9900',
  font: '"Amazon Ember", "Helvetica Neue", Arial, sans-serif',
  icon: 48,
  groupIcon: 32,
  titleSize: 15,
  subSize: 14,
  groupLabelSize: 15,
  edgeLabelSize: 14,
  calloutSize: 14,
  calloutRadius: 12,
  lineWidth: 1.5,
  lineGap: 18,
  anchorGap: 4,
  arrowLength: 8,
  arrowHalfWidth: 3.5,
  // The frame around the icon of an optional or run-time node, 8 px out so that it does not merge with the
  // border some icons draw themselves (the category icons). A connector ends on the frame, and the label
  // moves down by the same 8 px.
  frameGap: 8,
  keySize: 14,
};

/**
 * Node kinds that are drawn with a frame around the icon, and the line of the key that explains them.
 * `optional`: deployed only when the owner configures it. `runtime`: created by the control plane's
 * deployer while the platform runs, not by a stack. Both patterns differ from the long dashes of a generic
 * group (GROUP_KINDS.generic), so a framed node never reads as a group.
 */
export const FRAMES = {
  optional: { dash: '8 3 2 3', text: 'optional: deployed only when configured' },
  runtime: { dash: '2 3', text: "run time: created by the control plane's deployer, not by a stack" },
};

/** The icon the key draws inside its frame samples: an official general icon, scaled down. */
export const KEY_ICON = 'general/Res_Generic-Application_48_Light';

function frameOf(node) {
  if (node.optional && node.runtime) throw new Error(`Node "${node.id}" cannot be optional and run-time`);
  if (node.optional) return 'optional';
  if (node.runtime) return 'runtime';
  return null;
}

/** Smallest text size the renderer draws, in diagram units (1 unit = 1 px at 1920x1080). */
export const MIN_FONT_SIZE = Math.min(
  STYLE.titleSize,
  STYLE.subSize,
  STYLE.groupLabelSize,
  STYLE.edgeLabelSize,
  STYLE.calloutSize,
  STYLE.keySize,
);

const GROUP_KINDS = {
  cloud: { stroke: '#232F3E', icon: 'group/AWS-Cloud-logo_32' },
  account: { stroke: '#E7157B', icon: 'group/AWS-Account_32' },
  region: { stroke: '#00A4A6', icon: 'group/Region_32', dash: '3 3' },
  vpc: { stroke: '#8C4FFF', icon: 'group/Virtual-private-cloud-VPC_32' },
  private: { stroke: '#00A4A6', icon: 'group/Private-subnet_32', fill: '#E6F6F7' },
  public: { stroke: '#7AA116', icon: 'group/Public-subnet_32', fill: '#F2F6E8' },
  corporate: { stroke: '#7D8998', icon: 'group/Corporate-data-center_32' },
  server: { stroke: '#7D8998', icon: 'group/Server-contents_32' },
  generic: { stroke: '#7D8998', dash: '12 6' },
};

export function groupIcon(kind) {
  const spec = GROUP_KINDS[kind];
  if (!spec) throw new Error(`Unknown group kind "${kind}"`);
  return spec.icon ?? null;
}

// Helvetica advance widths per 1000 units. The build has no font engine, and this is only used to size
// label boxes for the overlap lint, where a few percent of error is covered by the margins.
// biome-ignore format: a table reads better in rows
const WIDTHS = {
  ' ': 278, '!': 278, '"': 355, '#': 556, $: 556, '%': 889, '&': 667, "'": 191, '(': 333, ')': 333,
  '*': 389, '+': 584, ',': 278, '-': 333, '.': 278, '/': 278, ':': 278, ';': 278, '<': 584, '=': 584,
  '>': 584, '?': 556, '@': 1015, '[': 278, ']': 278, _: 556, '{': 334, '}': 334, '|': 260, '~': 584,
  a: 556, b: 556, c: 500, d: 556, e: 556, f: 278, g: 556, h: 556, i: 222, j: 222, k: 500, l: 222, m: 833,
  n: 556, o: 556, p: 556, q: 556, r: 333, s: 500, t: 278, u: 556, v: 500, w: 722, x: 500, y: 500, z: 500,
  A: 667, B: 667, C: 722, D: 722, E: 667, F: 611, G: 778, H: 722, I: 278, J: 500, K: 667, L: 556, M: 833,
  N: 722, O: 778, P: 667, Q: 778, R: 722, S: 667, T: 611, U: 722, V: 667, W: 944, X: 667, Y: 667, Z: 611,
};

export function textWidth(text, size, bold = false) {
  let units = 0;
  for (const ch of text) units += WIDTHS[ch] ?? (ch >= '0' && ch <= '9' ? 556 : 600);
  return (units / 1000) * size * (bold ? 1.06 : 1);
}

export function esc(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function nodeLines(node) {
  const lines = node.title.split('\n').map((text) => ({ text, size: STYLE.titleSize, sub: false }));
  if (node.sub) lines.push({ text: node.sub, size: STYLE.subSize, sub: true });
  if (lines.length > 2) throw new Error(`Node "${node.id}" has more than two label lines`);
  return lines;
}

function nodeGeometry(node) {
  const lines = nodeLines(node);
  const labelWidth = Math.max(...lines.map((line) => textWidth(line.text, line.size)));
  // 24 px for one line, 44 px for two: with the 4 px anchor gap a connector leaves the bottom on the grid.
  const labelHeight = lines.length * STYLE.lineGap + (lines.length === 1 ? 6 : 8);
  const half = STYLE.icon / 2;
  const frame = frameOf(node);
  const pad = frame ? STYLE.frameGap : 0;
  // The label starts below the frame; frameGap is a multiple of 8, so the bottom stays on the grid.
  const labelTop = node.y + STYLE.icon + pad;
  const bottom = labelTop + labelHeight;
  const iconBox = {
    x1: node.x - half - pad,
    y1: node.y - pad,
    x2: node.x + half + pad,
    y2: node.y + STYLE.icon + pad,
  };
  const labelBox = {
    x1: node.x - labelWidth / 2,
    y1: labelTop,
    x2: node.x + labelWidth / 2,
    y2: bottom,
  };
  return {
    id: node.id,
    lines,
    frame,
    labelTop,
    // Connectors end on the frame of a framed node, otherwise 4 px from the icon.
    gap: frame ? STYLE.frameGap : STYLE.anchorGap,
    cx: node.x,
    top: node.y,
    cy: node.y + half,
    bottom,
    boxes: [iconBox, labelBox],
    box: {
      x1: Math.min(iconBox.x1, labelBox.x1),
      y1: iconBox.y1,
      x2: Math.max(iconBox.x2, labelBox.x2),
      y2: bottom,
    },
  };
}

/**
 * The key of a view: one entry per frame kind its nodes use, in a row from `view.key` (top-left corner).
 * Each entry is a small icon in the frame it explains, as a node draws it. Drawn inside the SVG so that an
 * exported view keeps it.
 */
export function keyGeometry(view) {
  const kinds = Object.keys(FRAMES).filter((kind) => view.nodes.some((node) => frameOf(node) === kind));
  if (kinds.length === 0 || !view.key) return null;
  const icon = 20;
  const inset = 4;
  const sample = icon + 2 * inset;
  const gap = 8;
  const spacing = 24;
  const pad = 6;
  let x = view.key.x + 8;
  const y = view.key.y + pad;
  const entries = kinds.map((kind) => {
    const entry = {
      kind,
      sample: { x, y, size: sample },
      icon: { x: x + inset, y: y + inset, size: icon },
      text: { x: x + sample + gap, y: y + 19 },
    };
    x += sample + gap + textWidth(FRAMES[kind].text, STYLE.keySize) + spacing;
    return entry;
  });
  const box = { x1: view.key.x, y1: view.key.y, x2: x - spacing + 8, y2: y + sample + pad };
  return { kinds, entries, box };
}

/**
 * Where a group's label goes. By default: after the corner icon, the sub-label on the same line.
 * `subBelow` puts the sub-label on a second line; `align: 'right'` moves the label to the top-right corner.
 * Both exist so that a connector can cross the top border without running through the label.
 */
function groupLabel(group) {
  const hasIcon = groupIcon(group.kind) !== null;
  const titleWidth = textWidth(group.label, STYLE.groupLabelSize, true);
  const subWidth = group.sub ? textWidth(group.sub, STYLE.subSize) : 0;
  const width = group.subBelow ? Math.max(titleWidth, subWidth) : titleWidth + (group.sub ? 8 + subWidth : 0);
  const right = group.align === 'right';
  const x = right ? group.x + group.w - 12 : group.x + (hasIcon ? STYLE.groupIcon + 8 : 12);
  const x1 = right ? x - width : x;
  const height = group.subBelow && group.sub ? 44 : 26;
  return {
    x,
    anchor: right ? 'end' : 'start',
    box: { x1, y1: group.y + 4, x2: x1 + width, y2: group.y + 4 + height },
  };
}

function groupLabelBox(group) {
  return groupLabel(group).box;
}

const SIDE_AXIS = { l: 'h', r: 'h', t: 'v', b: 'v' };

function parseEnd(spec) {
  const match = /^([\w-]+)\.([lrtb])(?:([+-]\d+)|@(\d+))?$/.exec(spec);
  if (!match) throw new Error(`Bad connector end "${spec}" (expected id.side, id.side+8 or id.side@x)`);
  return {
    id: match[1],
    side: match[2],
    offset: match[3] ? Number(match[3]) : 0,
    at: match[4] ? Number(match[4]) : null,
  };
}

function anchor(end, nodes, groups) {
  const node = nodes.get(end.id);
  if (node) {
    const half = STYLE.icon / 2;
    const gap = node.gap;
    if (end.side === 'l') return [node.cx - half - gap, node.cy + end.offset];
    if (end.side === 'r') return [node.cx + half + gap, node.cy + end.offset];
    if (end.side === 't') return [node.cx + end.offset, node.top - gap];
    // Below the label: the frame does not reach there, so the usual gap.
    return [node.cx + end.offset, node.bottom + STYLE.anchorGap];
  }
  const group = groups.get(end.id);
  if (!group) throw new Error(`Connector end "${end.id}" is neither a node nor a group`);
  const midX = end.at ?? group.x + group.w / 2 + end.offset;
  const midY = end.at ?? group.y + group.h / 2 + end.offset;
  if (end.side === 'l') return [group.x, midY];
  if (end.side === 'r') return [group.x + group.w, midY];
  if (end.side === 't') return [midX, group.y];
  return [midX, group.y + group.h];
}

/** Orthogonal route: start, optional via points, end. Bends are inserted where two points are not aligned. */
function route(edge, nodes, groups) {
  const from = parseEnd(edge.from);
  const to = parseEnd(edge.to);
  const start = anchor(from, nodes, groups);
  const end = anchor(to, nodes, groups);
  const targets = [...(edge.via ?? [])];
  if (targets.length === 0) {
    const fromAxis = SIDE_AXIS[from.side];
    const toAxis = SIDE_AXIS[to.side];
    if (fromAxis === 'h' && toAxis === 'h' && start[1] !== end[1]) {
      targets.push([edge.mid ?? Math.round((start[0] + end[0]) / 16) * 8, start[1]]);
    }
    if (fromAxis === 'v' && toAxis === 'v' && start[0] !== end[0]) {
      targets.push([start[0], edge.mid ?? Math.round((start[1] + end[1]) / 16) * 8]);
    }
  }
  targets.push(end);

  const points = [start];
  let axis = SIDE_AXIS[from.side];
  let current = start;
  for (const target of targets) {
    if (current[0] === target[0] && current[1] === target[1]) continue;
    if (current[1] === target[1]) axis = 'v';
    else if (current[0] === target[0]) axis = 'h';
    else if (axis === 'h') {
      points.push([target[0], current[1]]);
      axis = 'h';
    } else {
      points.push([current[0], target[1]]);
      axis = 'v';
    }
    points.push(target);
    current = target;
  }

  // Drop points that lie on a straight run.
  const clean = [points[0]];
  for (let i = 1; i < points.length; i += 1) {
    const prev = clean[clean.length - 1];
    const next = points[i + 1];
    const point = points[i];
    const straight =
      next &&
      ((prev[0] === point[0] && point[0] === next[0]) || (prev[1] === point[1] && point[1] === next[1]));
    if (!straight) clean.push(point);
  }

  const name = `${edge.from} -> ${edge.to}`;
  if (clean.length < 2) throw new Error(`Connector ${name} has no length`);
  const first = [clean[1][0] - clean[0][0], clean[1][1] - clean[0][1]];
  const last = [
    clean[clean.length - 1][0] - clean[clean.length - 2][0],
    clean[clean.length - 1][1] - clean[clean.length - 2][1],
  ];
  const leaves = { l: first[0] < 0, r: first[0] > 0, t: first[1] < 0, b: first[1] > 0 }[from.side];
  const enters = { l: last[0] > 0, r: last[0] < 0, t: last[1] > 0, b: last[1] < 0 }[to.side];
  if (!leaves) throw new Error(`Connector ${name} does not leave its source on side "${from.side}"`);
  if (!enters) throw new Error(`Connector ${name} does not enter its target on side "${to.side}"`);
  return { points: clean, fromId: from.id, toId: to.id };
}

function segments(points) {
  const result = [];
  for (let i = 0; i < points.length - 1; i += 1) {
    const [x1, y1] = points[i];
    const [x2, y2] = points[i + 1];
    result.push({ x1, y1, x2, y2, horizontal: y1 === y2, length: Math.abs(x2 - x1) + Math.abs(y2 - y1) });
  }
  return result;
}

function calloutPoint(edge, segs) {
  if (Array.isArray(edge.calloutAt)) return edge.calloutAt;
  let index = 0;
  for (let i = 1; i < segs.length; i += 1) if (segs[i].length > segs[index].length) index = i;
  let t = 0.5;
  if (edge.calloutOn) {
    index = edge.calloutOn[0];
    t = edge.calloutOn[1] ?? 0.5;
  }
  const seg = segs[index];
  if (!seg) throw new Error(`Connector ${edge.from} -> ${edge.to} has no segment ${index} for its callout`);
  return [Math.round(seg.x1 + (seg.x2 - seg.x1) * t), Math.round(seg.y1 + (seg.y2 - seg.y1) * t)];
}

/** Resolve a view to geometry. Throws on a model error. */
export function layoutView(view) {
  const nodes = new Map();
  for (const node of view.nodes) {
    if (nodes.has(node.id)) throw new Error(`Duplicate node id "${node.id}" in view "${view.id}"`);
    nodes.set(node.id, nodeGeometry(node));
  }
  const groups = new Map();
  for (const group of view.groups) {
    if (groups.has(group.id) || nodes.has(group.id))
      throw new Error(`Duplicate id "${group.id}" in "${view.id}"`);
    groups.set(group.id, group);
  }
  const edges = view.edges.map((edge, index) => {
    const routed = route(edge, nodes, groups);
    const segs = segments(routed.points);
    const steps = edge.steps ?? (edge.step ? [edge.step] : []);
    const callout =
      edge.step && edge.callout !== false ? { step: edge.step, at: calloutPoint(edge, segs) } : null;
    return { index, edge, ...routed, segs, steps, callout };
  });
  return { nodes, groups, edges };
}

function arrowHead(tip, from) {
  const length = STYLE.arrowLength;
  const half = STYLE.arrowHalfWidth;
  const dx = Math.sign(tip[0] - from[0]);
  const dy = Math.sign(tip[1] - from[1]);
  const base = [tip[0] - dx * length, tip[1] - dy * length];
  const a = [base[0] - dy * half, base[1] - dx * half];
  const b = [base[0] + dy * half, base[1] + dx * half];
  return `M${tip[0]} ${tip[1]}L${a[0]} ${a[1]}L${b[0]} ${b[1]}Z`;
}

function linePath(points, both) {
  const trimmed = points.map((point) => [...point]);
  const trim = (index, towards) => {
    const dx = Math.sign(trimmed[towards][0] - trimmed[index][0]);
    const dy = Math.sign(trimmed[towards][1] - trimmed[index][1]);
    trimmed[index] = [
      trimmed[index][0] + dx * (STYLE.arrowLength - 1),
      trimmed[index][1] + dy * (STYLE.arrowLength - 1),
    ];
  };
  trim(trimmed.length - 1, trimmed.length - 2);
  if (both) trim(0, 1);
  return trimmed.map((point, i) => `${i === 0 ? 'M' : 'L'}${point[0]} ${point[1]}`).join('');
}

function textAttrs(size, fill, weight) {
  return `font-size="${size}" fill="${fill}"${weight ? ` font-weight="${weight}"` : ''}`;
}

/**
 * The SVG content of one view (everything inside the <svg> element).
 * `iconRef(key, x, y, size)` returns the markup that places an icon; the page uses <use>, a test can use
 * anything.
 */
export function renderView(view, iconRef) {
  const { nodes, edges } = layoutView(view);
  const out = [];

  out.push('<g class="groups">');
  for (const group of view.groups) {
    const kind = GROUP_KINDS[group.kind];
    const icon = groupIcon(group.kind);
    const dash = kind.dash ? ` stroke-dasharray="${kind.dash}"` : '';
    out.push(`<g class="group" data-id="${esc(group.id)}">`);
    out.push(
      `<rect x="${group.x}" y="${group.y}" width="${group.w}" height="${group.h}" fill="${kind.fill ?? 'none'}" stroke="${kind.stroke}" stroke-width="${STYLE.lineWidth}"${dash}/>`,
    );
    if (icon) out.push(iconRef(icon, group.x, group.y, STYLE.groupIcon));
    const label = groupLabel(group);
    const anchorAttr = label.anchor === 'end' ? ' text-anchor="end"' : '';
    const inline =
      group.sub && !group.subBelow
        ? `<tspan dx="8" font-weight="400" font-size="${STYLE.subSize}" fill="${STYLE.muted}">${esc(group.sub)}</tspan>`
        : '';
    out.push(
      `<text x="${label.x}" y="${group.y + 21}"${anchorAttr} ${textAttrs(STYLE.groupLabelSize, STYLE.ink, 700)}>${esc(group.label)}${inline}</text>`,
    );
    if (group.sub && group.subBelow) {
      out.push(
        `<text x="${label.x}" y="${group.y + 39}"${anchorAttr} ${textAttrs(STYLE.subSize, STYLE.muted)}>${esc(group.sub)}</text>`,
      );
    }
    out.push('</g>');
  }
  out.push('</g>');

  out.push('<g class="edges">');
  for (const item of edges) {
    const { edge, points } = item;
    const dash = edge.dashed ? ' stroke-dasharray="6 4"' : '';
    const stepsAttr = item.steps.length ? ` data-steps="${item.steps.join(' ')}"` : '';
    out.push(`<g class="edge" data-from="${esc(item.fromId)}" data-to="${esc(item.toId)}"${stepsAttr}>`);
    out.push(
      `<path class="line" d="${linePath(points, edge.both)}" fill="none" stroke="${STYLE.ink}" stroke-width="${STYLE.lineWidth}" stroke-linejoin="miter"${dash}/>`,
    );
    out.push(
      `<path class="head" d="${arrowHead(points[points.length - 1], points[points.length - 2])}" fill="${STYLE.ink}"/>`,
    );
    if (edge.both)
      out.push(`<path class="head" d="${arrowHead(points[0], points[1])}" fill="${STYLE.ink}"/>`);
    out.push('</g>');
  }
  out.push('</g>');

  out.push('<g class="nodes">');
  for (const node of view.nodes) {
    const geo = nodes.get(node.id);
    const kindAttr = geo.frame ? ` data-kind="${geo.frame}"` : '';
    out.push(`<g class="node" data-id="${esc(node.id)}"${kindAttr}>`);
    if (geo.frame) {
      const box = geo.boxes[0];
      out.push(
        `<rect class="frame" x="${box.x1}" y="${box.y1}" width="${box.x2 - box.x1}" height="${box.y2 - box.y1}" fill="none" stroke="${STYLE.ink}" stroke-width="${STYLE.lineWidth}" stroke-dasharray="${FRAMES[geo.frame].dash}"/>`,
      );
    }
    out.push(iconRef(node.icon, node.x - STYLE.icon / 2, node.y, STYLE.icon));
    geo.lines.forEach((line, i) => {
      const y = geo.labelTop + (i + 1) * STYLE.lineGap;
      out.push(
        `<text x="${node.x}" y="${y}" text-anchor="middle" ${textAttrs(line.size, line.sub ? STYLE.muted : STYLE.ink)}>${esc(line.text)}</text>`,
      );
    });
    out.push('</g>');
  }
  out.push('</g>');

  out.push('<g class="labels">');
  for (const item of edges) {
    const label = item.edge.label;
    if (!label) continue;
    const stepsAttr = item.steps.length ? ` data-steps="${item.steps.join(' ')}"` : '';
    out.push(
      `<text class="edge-label"${stepsAttr} x="${label.x}" y="${label.y}" text-anchor="${label.anchor ?? 'middle'}" ${textAttrs(STYLE.edgeLabelSize, STYLE.ink)} stroke="#FFFFFF" stroke-width="4" stroke-linejoin="round" paint-order="stroke">${esc(label.text)}</text>`,
    );
  }
  out.push('</g>');

  out.push('<g class="callouts">');
  for (const item of edges) {
    if (!item.callout) continue;
    const [x, y] = item.callout.at;
    out.push(`<g class="callout" data-step="${item.callout.step}">`);
    out.push(
      `<circle cx="${x}" cy="${y}" r="${STYLE.calloutRadius}" fill="${STYLE.orange}" stroke="#FFFFFF" stroke-width="2"/>`,
    );
    out.push(
      `<text x="${x}" y="${y + 5}" text-anchor="middle" ${textAttrs(STYLE.calloutSize, STYLE.ink, 700)}>${item.callout.step}</text>`,
    );
    out.push('</g>');
  }
  out.push('</g>');

  const key = keyGeometry(view);
  if (key) {
    const { box } = key;
    out.push('<g class="key">');
    out.push(
      `<rect x="${box.x1}" y="${box.y1}" width="${box.x2 - box.x1}" height="${box.y2 - box.y1}" fill="#FFFFFF" stroke="#7D8998" stroke-width="1"/>`,
    );
    for (const entry of key.entries) {
      const { x, y, size } = entry.sample;
      out.push(
        `<rect x="${x}" y="${y}" width="${size}" height="${size}" fill="none" stroke="${STYLE.ink}" stroke-width="${STYLE.lineWidth}" stroke-dasharray="${FRAMES[entry.kind].dash}"/>`,
      );
      // The icon defs are 48 px; a scaled group keeps the reference a plain <use> that the export inlines.
      const icon = entry.icon;
      out.push(
        `<g transform="translate(${icon.x} ${icon.y}) scale(${icon.size / STYLE.icon})">${iconRef(KEY_ICON, 0, 0, STYLE.icon)}</g>`,
      );
      out.push(
        `<text x="${entry.text.x}" y="${entry.text.y}" ${textAttrs(STYLE.keySize, STYLE.ink)}>${esc(FRAMES[entry.kind].text)}</text>`,
      );
    }
    out.push('</g>');
  }

  return out.join('\n');
}

// ---------------------------------------------------------------------------------------------------------
// Lint
// ---------------------------------------------------------------------------------------------------------

function boxesOverlap(a, b, margin = 0) {
  return a.x1 < b.x2 + margin && b.x1 < a.x2 + margin && a.y1 < b.y2 + margin && b.y1 < a.y2 + margin;
}

function segmentHitsBox(seg, box, margin) {
  const x1 = Math.min(seg.x1, seg.x2);
  const x2 = Math.max(seg.x1, seg.x2);
  const y1 = Math.min(seg.y1, seg.y2);
  const y2 = Math.max(seg.y1, seg.y2);
  return x1 < box.x2 + margin && x2 > box.x1 - margin && y1 < box.y2 + margin && y2 > box.y1 - margin;
}

/** Minimum distance between a callout's bounding box and any edge of a group. */
export const CALLOUT_BORDER_CLEARANCE = 3;

/** Minimum distance between the end of a group's label and the group's own right border. */
export const LABEL_BORDER_CLEARANCE = 8;

/**
 * A connector that runs beside a group border, closer than PARALLEL_BORDER_CLEARANCE over more than
 * PARALLEL_BORDER_RUN, reads as one more boundary. A connector that only crosses a border, or bends near one,
 * is not affected.
 */
export const PARALLEL_BORDER_CLEARANCE = 16;
export const PARALLEL_BORDER_RUN = 24;

/** How far a connector segment runs beside a parallel group edge closer than the clearance, or 0. */
function parallelRun(seg, edge) {
  const edgeHorizontal = edge.y1 === edge.y2;
  if (seg.horizontal !== edgeHorizontal) return 0;
  const distance = seg.horizontal ? Math.abs(seg.y1 - edge.y1) : Math.abs(seg.x1 - edge.x1);
  // Distance 0 is a connector on the border, which the "runs along the border" rule reports.
  if (distance === 0 || distance >= PARALLEL_BORDER_CLEARANCE) return 0;
  const [a1, a2, b1, b2] = seg.horizontal
    ? [seg.x1, seg.x2, edge.x1, edge.x2]
    : [seg.y1, seg.y2, edge.y1, edge.y2];
  return Math.max(0, Math.min(Math.max(a1, a2), b2) - Math.max(Math.min(a1, a2), b1));
}

/** The four edges of a group, as segments. */
function groupEdges(group) {
  const { x, y, w, h } = group;
  return [
    { x1: x, y1: y, x2: x + w, y2: y },
    { x1: x, y1: y + h, x2: x + w, y2: y + h },
    { x1: x, y1: y, x2: x, y2: y + h },
    { x1: x + w, y1: y, x2: x + w, y2: y + h },
  ];
}

function pointSegmentDistance(point, seg) {
  const x = Math.max(Math.min(seg.x1, seg.x2), Math.min(point[0], Math.max(seg.x1, seg.x2)));
  const y = Math.max(Math.min(seg.y1, seg.y2), Math.min(point[1], Math.max(seg.y1, seg.y2)));
  return Math.hypot(point[0] - x, point[1] - y);
}

function crossing(a, b) {
  if (a.horizontal === b.horizontal) return false;
  const h = a.horizontal ? a : b;
  const v = a.horizontal ? b : a;
  const hx1 = Math.min(h.x1, h.x2);
  const hx2 = Math.max(h.x1, h.x2);
  const vy1 = Math.min(v.y1, v.y2);
  const vy2 = Math.max(v.y1, v.y2);
  return v.x1 >= hx1 && v.x1 <= hx2 && h.y1 >= vy1 && h.y1 <= vy2;
}

function collinearOverlap(a, b) {
  if (a.horizontal !== b.horizontal) return false;
  if (a.horizontal) {
    if (a.y1 !== b.y1) return false;
    return Math.min(a.x1, a.x2) < Math.max(b.x1, b.x2) && Math.min(b.x1, b.x2) < Math.max(a.x1, a.x2);
  }
  if (a.x1 !== b.x1) return false;
  return Math.min(a.y1, a.y2) < Math.max(b.y1, b.y2) && Math.min(b.y1, b.y2) < Math.max(a.y1, a.y2);
}

/** Problems that make a view look wrong. An empty list means the view passes. */
export function lintView(view) {
  const problems = [];
  const { nodes, edges } = layoutView(view);
  const [width, height] = view.size;
  const nodeList = [...nodes.values()];

  for (const node of view.nodes) {
    if (node.x % 8 !== 0 || node.y % 8 !== 0) problems.push(`node ${node.id} is off the 8 px grid`);
  }
  for (const group of view.groups) {
    if ([group.x, group.y, group.w, group.h].some((value) => value % 8 !== 0)) {
      problems.push(`group ${group.id} is off the 8 px grid`);
    }
    if (group.x < 0 || group.y < 0 || group.x + group.w > width || group.y + group.h > height) {
      problems.push(`group ${group.id} leaves the canvas`);
    }
  }

  for (const geo of nodeList) {
    const box = geo.box;
    if (box.x1 < 0 || box.y1 < 0 || box.x2 > width || box.y2 > height)
      problems.push(`node ${geo.id} leaves the canvas`);
  }
  const hitsNode = (geo, test) => geo.boxes.some(test);
  for (let i = 0; i < nodeList.length; i += 1) {
    for (let j = i + 1; j < nodeList.length; j += 1) {
      if (nodeList[i].boxes.some((a) => nodeList[j].boxes.some((b) => boxesOverlap(a, b, 6)))) {
        problems.push(`nodes ${nodeList[i].id} and ${nodeList[j].id} overlap or touch`);
      }
    }
  }

  // Group borders and group labels against nodes.
  for (const group of view.groups) {
    const labelBox = groupLabelBox(group);
    // The label must end clear of the group's own right border, or its last letter runs into the line.
    if (labelBox.x2 > group.x + group.w - LABEL_BORDER_CLEARANCE) {
      problems.push(
        `label of group ${group.id} ends closer than ${LABEL_BORDER_CLEARANCE} px to its own right border`,
      );
    }
    for (const geo of nodeList) {
      const box = geo.box;
      if (boxesOverlap(labelBox, box, 2)) problems.push(`label of group ${group.id} overlaps node ${geo.id}`);
      const inside =
        box.x1 >= group.x && box.x2 <= group.x + group.w && box.y1 >= group.y && box.y2 <= group.y + group.h;
      const outside =
        box.x2 <= group.x || box.x1 >= group.x + group.w || box.y2 <= group.y || box.y1 >= group.y + group.h;
      if (!inside && !outside) problems.push(`node ${geo.id} straddles the border of group ${group.id}`);
      if (inside) {
        const pad = Math.min(box.x1 - group.x, group.x + group.w - box.x2, group.y + group.h - box.y2);
        if (pad < 6) problems.push(`node ${geo.id} is closer than 6 px to the border of group ${group.id}`);
      }
      const near = { x1: group.x - 6, y1: group.y - 6, x2: group.x + group.w + 6, y2: group.y + group.h + 6 };
      if (outside && boxesOverlap(box, near)) {
        problems.push(`node ${geo.id} is closer than 6 px to the border of group ${group.id}`);
      }
    }
    for (const other of view.groups) {
      if (other === group) continue;
      if (boxesOverlap(labelBox, groupLabelBox(other), 4)) {
        if (group.id < other.id) problems.push(`labels of groups ${group.id} and ${other.id} overlap`);
      }
      // A border of another group running through this label.
      if (groupEdges(other).some((border) => segmentHitsBox(border, labelBox, 0))) {
        problems.push(`border of group ${other.id} runs through the label of group ${group.id}`);
      }
    }
  }

  // The key: required when a node has a frame, and an obstacle like a node.
  const framed = view.nodes.some((node) => frameOf(node) !== null);
  const key = keyGeometry(view);
  if (framed && !key) problems.push('view has optional or run-time nodes but no key');
  if (!framed && view.key) problems.push('view has a key but no optional or run-time node');
  if (key) {
    const box = key.box;
    if (box.x1 < 0 || box.y1 < 0 || box.x2 > width || box.y2 > height)
      problems.push('the key leaves the canvas');
    for (const geo of nodeList) {
      if (hitsNode(geo, (nodeBox) => boxesOverlap(box, nodeBox, 6)))
        problems.push(`the key overlaps node ${geo.id}`);
    }
    for (const group of view.groups) {
      if (boxesOverlap(box, groupLabelBox(group), 4))
        problems.push(`the key overlaps the label of group ${group.id}`);
      if (groupEdges(group).some((border) => segmentHitsBox(border, box, 6))) {
        problems.push(`the border of group ${group.id} runs through or near the key`);
      }
    }
    for (const item of edges) {
      if (item.segs.some((seg) => segmentHitsBox(seg, box, 4))) {
        problems.push(`connector ${item.edge.from} -> ${item.edge.to} runs through the key`);
      }
      if (item.callout) {
        const [cx, cy] = item.callout.at;
        const r = STYLE.calloutRadius;
        if (boxesOverlap(box, { x1: cx - r, y1: cy - r, x2: cx + r, y2: cy + r }, 2)) {
          problems.push(`callout ${item.callout.step} overlaps the key`);
        }
      }
    }
  }

  const callouts = edges.filter((item) => item.callout);
  const labelBoxes = edges
    .filter((item) => item.edge.label)
    .map((item) => {
      const label = item.edge.label;
      const w = textWidth(label.text, STYLE.edgeLabelSize);
      const anchorMode = label.anchor ?? 'middle';
      const x1 = anchorMode === 'middle' ? label.x - w / 2 : anchorMode === 'end' ? label.x - w : label.x;
      return { item, box: { x1, y1: label.y - 12, x2: x1 + w, y2: label.y + 4 } };
    });

  for (const item of edges) {
    const name = `${item.edge.from} -> ${item.edge.to}`;
    for (const point of item.points) {
      if (point[0] % 4 !== 0 || point[1] % 4 !== 0)
        problems.push(`connector ${name} has a bend off the 4 px grid`);
    }
    for (const seg of item.segs) {
      if (seg.length < 12 && item.segs.length > 1)
        problems.push(`connector ${name} has a segment shorter than 12 px`);
      for (const geo of nodeList) {
        if (geo.id === item.fromId || geo.id === item.toId) continue;
        if (hitsNode(geo, (box) => segmentHitsBox(seg, box, 4))) {
          problems.push(`connector ${name} runs through node ${geo.id}`);
        }
      }
      for (const group of view.groups) {
        if (segmentHitsBox(seg, groupLabelBox(group), 3)) {
          problems.push(`connector ${name} runs through the label of group ${group.id}`);
        }
        // A connector must not run along a group border.
        const along = seg.horizontal
          ? (seg.y1 === group.y || seg.y1 === group.y + group.h) &&
            Math.min(seg.x1, seg.x2) < group.x + group.w &&
            Math.max(seg.x1, seg.x2) > group.x
          : (seg.x1 === group.x || seg.x1 === group.x + group.w) &&
            Math.min(seg.y1, seg.y2) < group.y + group.h &&
            Math.max(seg.y1, seg.y2) > group.y;
        if (along) problems.push(`connector ${name} runs along the border of group ${group.id}`);
        if (groupEdges(group).some((edge) => parallelRun(seg, edge) > PARALLEL_BORDER_RUN)) {
          problems.push(
            `connector ${name} runs beside the border of group ${group.id}, closer than ${PARALLEL_BORDER_CLEARANCE} px`,
          );
        }
      }
      for (const { item: owner, box } of labelBoxes) {
        if (segmentHitsBox(seg, box, 2)) {
          problems.push(`connector ${name} runs through the label "${owner.edge.label.text}"`);
        }
      }
    }
    // The own endpoints: a route must not double back through its own source or target.
    for (const id of [item.fromId, item.toId]) {
      const geo = nodes.get(id);
      if (!geo) continue;
      const inner = item.segs.slice(1, -1);
      if (inner.some((seg) => hitsNode(geo, (box) => segmentHitsBox(seg, box, 2)))) {
        problems.push(`connector ${name} doubles back through its own end ${id}`);
      }
    }
  }

  for (let i = 0; i < edges.length; i += 1) {
    for (let j = i + 1; j < edges.length; j += 1) {
      const a = edges[i];
      const b = edges[j];
      const related = a.fromId === b.fromId || a.toId === b.toId;
      const names = `${a.edge.from} -> ${a.edge.to} and ${b.edge.from} -> ${b.edge.to}`;
      let crossed = false;
      let overlapped = false;
      for (const sa of a.segs) {
        for (const sb of b.segs) {
          if (collinearOverlap(sa, sb)) overlapped = true;
          else if (crossing(sa, sb)) crossed = true;
        }
      }
      // A fork (same source) or a merge (same target) may share its trunk; anything else may not touch.
      if (overlapped && !related) problems.push(`connectors ${names} overlap`);
      if (crossed && !(related && overlapped)) problems.push(`connectors ${names} cross`);
    }
  }

  const radius = STYLE.calloutRadius;
  for (const item of callouts) {
    const at = item.callout.at;
    const step = item.callout.step;
    if (!item.segs.some((seg) => pointSegmentDistance(at, seg) < 0.5)) {
      problems.push(`callout ${step} is not on its connector`);
    }
    const ends = [item.points[0], item.points[item.points.length - 1]];
    if (ends.some((end) => Math.hypot(end[0] - at[0], end[1] - at[1]) < radius + STYLE.arrowLength)) {
      problems.push(`callout ${step} covers an end of its connector`);
    }
    const box = { x1: at[0] - radius, y1: at[1] - radius, x2: at[0] + radius, y2: at[1] + radius };
    for (const geo of nodeList) {
      if (hitsNode(geo, (nodeBox) => boxesOverlap(box, nodeBox, 2)))
        problems.push(`callout ${step} overlaps node ${geo.id}`);
    }
    for (const group of view.groups) {
      if (boxesOverlap(box, groupLabelBox(group), 2))
        problems.push(`callout ${step} overlaps the label of group ${group.id}`);
      // A callout on a group border reads as belonging to the group edge, not to its connector.
      if (groupEdges(group).some((edge) => segmentHitsBox(edge, box, CALLOUT_BORDER_CLEARANCE))) {
        problems.push(
          `callout ${step} is within ${CALLOUT_BORDER_CLEARANCE} px of the border of group ${group.id}`,
        );
      }
    }
    for (const { item: owner, box: labelBox } of labelBoxes) {
      if (boxesOverlap(box, labelBox, 2))
        problems.push(`callout ${step} overlaps the label "${owner.edge.label.text}"`);
    }
    for (const other of edges) {
      if (other === item) continue;
      const shares = other.steps.includes(step) && (other.fromId === item.fromId || other.toId === item.toId);
      if (shares) continue;
      if (other.segs.some((seg) => pointSegmentDistance(at, seg) < radius + 3)) {
        problems.push(`callout ${step} touches connector ${other.edge.from} -> ${other.edge.to}`);
      }
    }
    for (const other of callouts) {
      if (other.index <= item.index) continue;
      const d = Math.hypot(other.callout.at[0] - at[0], other.callout.at[1] - at[1]);
      if (d < radius * 2 + 4) problems.push(`callouts ${step} and ${other.callout.step} overlap`);
    }
    if (at[0] < radius || at[1] < radius || at[0] > width - radius || at[1] > height - radius) {
      problems.push(`callout ${step} leaves the canvas`);
    }
  }

  for (const { item, box } of labelBoxes) {
    const text = item.edge.label.text;
    for (const geo of nodeList) {
      if (hitsNode(geo, (nodeBox) => boxesOverlap(box, nodeBox, 2)))
        problems.push(`label "${text}" overlaps node ${geo.id}`);
    }
    for (const group of view.groups) {
      if (boxesOverlap(box, groupLabelBox(group), 2))
        problems.push(`label "${text}" overlaps the label of group ${group.id}`);
    }
    for (const other of labelBoxes) {
      if (other.item.index > item.index && boxesOverlap(box, other.box, 2)) {
        problems.push(`labels "${text}" and "${other.item.edge.label.text}" overlap`);
      }
    }
    if (box.x1 < 0 || box.y1 < 0 || box.x2 > width || box.y2 > height)
      problems.push(`label "${text}" leaves the canvas`);
  }

  return problems;
}

/** Step numbers as drawn (one entry per callout) and as listed in the legend. */
export function stepNumbers(view) {
  const { edges } = layoutView(view);
  return {
    drawn: edges.filter((item) => item.callout).map((item) => item.callout.step),
    legend: view.steps.map((step) => step.n),
    referenced: edges.flatMap((item) => item.steps),
  };
}
