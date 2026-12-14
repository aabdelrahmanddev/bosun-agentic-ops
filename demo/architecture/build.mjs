// Builds demo/architecture/index.html: one self-contained file with the five views, their legends, the
// presenter mode and the export code. No dependencies.
//
//   node demo/architecture/build.mjs            write index.html (fails if a view does not pass the lint)
//   node demo/architecture/build.mjs --check    lint only, write nothing
//
// Icons are embedded byte for byte as base64 data URIs: the page must work from file://, where an external
// image would taint the canvas the PNG export draws on, and the official AWS icons must not be altered.

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUILT, views } from './src/model.mjs';
import { esc, groupIcon, KEY_ICON, keyGeometry, lintView, renderView, STYLE } from './src/render.mjs';

const here = dirname(fileURLToPath(import.meta.url));

export const OUTPUT = join(here, 'index.html');
export const ICON_DIR = join(here, 'icons');

/** Every icon a view uses, as keys relative to icons/ without the extension, sorted. */
export function usedIcons(viewList = views) {
  const keys = new Set();
  for (const view of viewList) {
    for (const node of view.nodes) keys.add(node.icon);
    for (const group of view.groups) {
      const icon = groupIcon(group.kind);
      if (icon) keys.add(icon);
    }
    if (keyGeometry(view)) keys.add(KEY_ICON);
  }
  return [...keys].sort();
}

export function iconPath(key) {
  return join(ICON_DIR, `${key}.svg`);
}

export function iconId(key) {
  return `ic-${key.replace(/[^A-Za-z0-9]+/g, '-')}`;
}

/**
 * Fingerprint of the model the page is drawn from: the first 12 hex digits of the SHA-256 of src/model.mjs.
 * A commit hash would be stale the moment the page is committed; this changes only when the drawing does.
 */
export function revision() {
  return createHash('sha256')
    .update(readFileSync(join(here, 'src', 'model.mjs')))
    .digest('hex')
    .slice(0, 12);
}

function iconDefs() {
  const lines = usedIcons().map((key) => {
    const size = key.startsWith('group/') ? STYLE.groupIcon : STYLE.icon;
    const data = readFileSync(iconPath(key)).toString('base64');
    return `<image id="${iconId(key)}" width="${size}" height="${size}" href="data:image/svg+xml;base64,${data}"/>`;
  });
  return `<svg class="icon-defs" width="0" height="0" aria-hidden="true" focusable="false"><defs>\n${lines.join('\n')}\n</defs></svg>`;
}

function iconRef(key, x, y) {
  return `<use href="#${iconId(key)}" x="${x}" y="${y}"/>`;
}

function viewSection(view, index) {
  const [width, height] = view.size;
  const legend = view.steps.map((step) => `<li data-step="${step.n}">${esc(step.text)}</li>`).join('\n');
  return `<section class="view" id="view-${view.id}" role="tabpanel" aria-labelledby="tab-${view.id}" data-view="${view.id}" data-title="${esc(view.title)}" data-subtitle="${esc(view.subtitle)}"${index === 0 ? '' : ' hidden'}>
<div class="canvas">
<svg class="diagram" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" role="img" aria-labelledby="title-${view.id} desc-${view.id}" font-family='${STYLE.font}'>
<title id="title-${view.id}">${esc(`${view.title}: Bosun architecture`)}</title>
<desc id="desc-${view.id}">${esc(view.desc)}</desc>
${renderView(view, iconRef)}
</svg>
</div>
<aside class="legend" aria-label="${esc(`Steps of the ${view.title} view`)}">
<h2><span class="view-number">${index + 1}</span> ${esc(view.title)}</h2>
<p class="subtitle">${esc(view.subtitle)}</p>
<ol>
${legend}
</ol>
<p class="export">
<span class="export-label">Export this view</span>
<button type="button" data-export="svg">SVG</button>
<button type="button" data-export="png">PNG</button>
<button type="button" data-export="png2">PNG 2×</button>
</p>
</aside>
</section>`;
}

/** A 16 px chevron for a header button; the button's aria-label names it. */
function chevron(path) {
  return `<svg class="chevron" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="${path}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
}

/** The complete page. Deterministic for a given model fingerprint. */
export function build(rev = revision()) {
  const css = readFileSync(join(here, 'src', 'page.css'), 'utf8').trim();
  const js = readFileSync(join(here, 'src', 'page.js'), 'utf8').trim();
  const tabs = views
    .map(
      (view, index) =>
        `<button type="button" role="tab" id="tab-${view.id}" aria-controls="view-${view.id}" aria-selected="${index === 0}" tabindex="${index === 0 ? 0 : -1}"><span class="key">${index + 1}</span> ${esc(view.title)}</button>`,
    )
    .join('\n');
  const asBuilt = `Diagram fingerprint ${rev} · checked against the CDK code by infra/test/architecture.test.ts · stages ${BUILT.stages}`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Bosun architecture</title>
<!-- Generated by demo/architecture/build.mjs from src/. Do not edit: change the model and rebuild. -->
<style>
${css}
</style>
</head>
<body>
${iconDefs()}
<header class="bar">
<h1>Bosun <span>architecture</span></h1>
<div class="tabs" role="tablist" aria-label="Architecture views">
${tabs}
</div>
<div class="tools">
<button type="button" id="step-prev" aria-label="Previous step" title="Previous step (Shift+N)">${chevron('M10 3 5 8l5 5')}</button>
<output id="step-status" aria-live="polite">All steps</output>
<button type="button" id="step-next" aria-label="Next step" title="Next step (Space or N)">${chevron('M6 3l5 5-5 5')}</button>
<button type="button" id="presenter" aria-pressed="false" title="Presenter mode (P)">Presenter</button>
</div>
</header>
<main>
${views.map(viewSection).join('\n')}
</main>
<footer class="foot">
<p id="as-built">${esc(asBuilt)}</p>
<p>Region ${esc(BUILT.region)} · ${esc(BUILT.accounts)}</p>
<p class="keys">← → views · 1–${views.length} jump · Space/N next · Shift+N back · P presenter · Esc leave</p>
</footer>
<script>
${js}
</script>
</body>
</html>
`;
}

/** Lint problems of every view, prefixed with the view id. */
export function lint() {
  return views.flatMap((view) => lintView(view).map((problem) => `${view.id}: ${problem}`));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const problems = lint();
  for (const problem of problems) process.stderr.write(`${problem}\n`);
  const force = process.argv.includes('--force');
  if (problems.length > 0 && !force) {
    process.stderr.write(`${problems.length} layout problem(s); index.html not written\n`);
    process.exit(1);
  }
  if (!process.argv.includes('--check')) {
    const html = build();
    writeFileSync(OUTPUT, html);
    process.stdout.write(`wrote ${OUTPUT} (${Math.round(html.length / 1024)} KiB, ${views.length} views)\n`);
  }
}
