// Checks of the architecture page. Run with: node --test demo/architecture/build.test.mjs
//
// The repository's Vitest run also collects this file (it matches *.test.mjs in the demo workspace), so the
// test function comes from whichever runner is executing it. The assertions are the same in both.

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { build, iconId, iconPath, lint, OUTPUT, usedIcons } from './build.mjs';
import { CONDITIONS, STACKS, views } from './src/model.mjs';
import { esc, FRAMES, layoutView, MIN_FONT_SIZE, stepNumbers } from './src/render.mjs';

const { test } = process.env.VITEST ? await import('vitest') : await import('node:test');

const REV = 'abc1234';
const html = build(REV);

function sectionOf(viewId) {
  const start = html.indexOf(`<section class="view" id="view-${viewId}"`);
  const end = html.indexOf('</section>', start);
  assert.ok(start >= 0 && end > start, `view ${viewId} is in the page`);
  return html.slice(start, end);
}

test('the build is deterministic', () => {
  assert.equal(build(REV), html);
  assert.equal(build(REV), build(REV));
});

test('the committed index.html is what the sources build', () => {
  assert.ok(existsSync(OUTPUT), 'index.html exists; run node demo/architecture/build.mjs');
  const committed = readFileSync(OUTPUT, 'utf8');
  assert.equal(committed, build(), 'index.html is stale: rebuild it');
});

test('there are five views with unique ids', () => {
  assert.deepEqual(
    views.map((view) => view.id),
    ['overview', 'run', 'governance', 'context', 'security'],
  );
});

test('every icon the model references exists and is an official file', () => {
  const allowed = /^(service|group|general|category)\/[\w-]+$/;
  for (const key of usedIcons()) {
    assert.match(key, allowed, `${key} is in one of the four icon folders`);
    assert.ok(existsSync(iconPath(key)), `${key}.svg exists in icons/`);
  }
});

test('the embedded icon bytes equal the files in icons/', () => {
  const embedded = new Map();
  for (const match of html.matchAll(
    /<image id="([\w-]+)"[^>]* href="data:image\/svg\+xml;base64,([A-Za-z0-9+/=]+)"\/>/g,
  )) {
    embedded.set(match[1], Buffer.from(match[2], 'base64'));
  }
  const keys = usedIcons();
  assert.equal(embedded.size, keys.length, 'one embedded image per used icon');
  for (const key of keys) {
    const bytes = embedded.get(iconId(key));
    assert.ok(bytes, `${key} is embedded`);
    assert.ok(bytes.equals(readFileSync(iconPath(key))), `${key} is embedded byte for byte`);
  }
  // Every placed icon points at one of the embedded images, and no image is loaded from anywhere else.
  for (const match of html.matchAll(/<use href="#([\w-]+)"/g))
    assert.ok(embedded.has(match[1]), `${match[1]} is defined`);
  const markup = html.slice(0, html.indexOf('<script>'));
  assert.equal([...markup.matchAll(/<image /g)].length, keys.length);
});

test('every step of a legend is drawn exactly once on its diagram, and the reverse', () => {
  for (const view of views) {
    const { drawn, legend, referenced } = stepNumbers(view);
    assert.deepEqual(
      legend,
      legend.map((_n, index) => index + 1),
      `${view.id}: legend steps are numbered 1..n in order`,
    );
    assert.deepEqual(
      [...drawn].sort((a, b) => a - b),
      legend,
      `${view.id}: one callout per legend step`,
    );
    for (const step of referenced)
      assert.ok(legend.includes(step), `${view.id}: step ${step} is in the legend`);

    // The same, on the generated markup.
    const section = sectionOf(view.id);
    const callouts = [...section.matchAll(/<g class="callout" data-step="(\d+)">/g)].map((match) =>
      Number(match[1]),
    );
    const items = [...section.matchAll(/<li data-step="(\d+)">/g)].map((match) => Number(match[1]));
    assert.deepEqual(items, legend, `${view.id}: the ordered list has the legend steps`);
    assert.deepEqual(
      [...callouts].sort((a, b) => a - b),
      items,
      `${view.id}: callouts in the markup match the list`,
    );
    for (const step of view.steps) assert.ok(step.text.trim().length > 0 && !step.text.includes('\n'));
  }
});

test('every connector references existing nodes or groups', () => {
  for (const view of views) {
    const ids = new Set([...view.nodes.map((node) => node.id), ...view.groups.map((group) => group.id)]);
    assert.equal(ids.size, view.nodes.length + view.groups.length, `${view.id}: ids are unique`);
    for (const edge of view.edges) {
      for (const end of [edge.from, edge.to]) {
        const id = end.split('.')[0];
        assert.ok(ids.has(id), `${view.id}: connector end "${end}" names a node or group`);
      }
    }
    // Routing resolves every end; it throws on an unknown id or an impossible route.
    assert.doesNotThrow(() => layoutView(view));
    // No node is left unexplained: it is connected, or it is a supporting service that is named in a step.
    const connected = new Set(view.edges.flatMap((edge) => [edge.from.split('.')[0], edge.to.split('.')[0]]));
    const loose = view.nodes.filter((node) => !connected.has(node.id)).map((node) => node.id);
    assert.ok(
      loose.length <= 4,
      `${view.id}: at most four supporting services without a connector (${loose})`,
    );
  }
});

// Whether those constructs exist in the synthesized CDK app is checked by infra/test/architecture.test.ts.
test('every node names the resource it stands for', () => {
  for (const view of views) {
    for (const node of view.nodes) {
      const where = `${view.id}/${node.id}`;
      const resource = node.resource;
      assert.ok(resource, `${where} has a resource`);
      assert.ok(!(node.optional && node.runtime), `${where} is not both optional and run-time`);
      if (resource.stack !== null) {
        assert.ok(Object.hasOwn(STACKS, resource.stack), `${where} names a stack key of STACKS`);
        assert.ok(
          Array.isArray(resource.constructs) && resource.constructs.length > 0,
          `${where} names constructs`,
        );
        for (const entry of resource.constructs) {
          const path = typeof entry === 'string' ? entry : entry.path;
          assert.match(
            path,
            /^[\w<>*-]+(?:\/[\w<>*-]+)*$/,
            `${where}: "${path}" is a path relative to its stack`,
          );
          assert.doesNotMatch(
            path,
            /<stage>|<tenant>/,
            `${where}: a path inside a stack has no stage or tenant`,
          );
          if (typeof entry !== 'string') {
            assert.ok(
              Object.hasOwn(CONDITIONS, entry.when),
              `${where}: "${entry.when}" is a known condition`,
            );
            assert.equal(resource.stack, 'Tenant', `${where}: conditions exist only in Tenant stacks`);
          }
        }
        const optional = resource.constructs.every(
          (entry) => typeof entry !== 'string' && CONDITIONS[entry.when].optional,
        );
        assert.equal(
          Boolean(node.optional),
          optional,
          `${where} is drawn optional exactly when all it names is`,
        );
        assert.ok(!node.runtime, `${where}: a deployed node is not a run-time one`);
      } else if (node.runtime) {
        assert.equal(resource.createdBy, 'control plane deployer', `${where} says who creates it`);
        assert.equal(resource.account, 'pool', `${where} says in which account`);
        assert.match(resource.name, /^bosun-<stage>-<tenant>-<env>/, `${where} carries its contracts name`);
      } else {
        assert.equal(typeof resource.external, 'string', `${where} says what it is outside the stacks`);
      }
    }
  }
});

test('a view with optional or run-time nodes explains the frames in its key', () => {
  for (const view of views) {
    const framed = view.nodes.some((node) => node.optional || node.runtime);
    assert.equal(Boolean(view.key), framed, `${view.id}: a key exactly when a node has a frame`);
    const section = sectionOf(view.id);
    for (const [kind, frame] of Object.entries(FRAMES)) {
      const used = view.nodes.some((node) => (kind === 'optional' ? node.optional : node.runtime));
      assert.equal(
        section.includes(esc(frame.text)),
        used,
        `${view.id}: the key explains "${kind}" when it is used`,
      );
    }
  }
});

test('the layout lint passes: grid, overlaps, lines through icons or labels, crossings', () => {
  assert.deepEqual(lint(), []);
});

test('views fit 1920x1080 with their legend and text stays readable', () => {
  for (const view of views) assert.deepEqual(view.size, [1440, 960], `${view.id} uses the 1440x960 canvas`);
  assert.ok(MIN_FONT_SIZE >= 14, 'no diagram text under 14 px');
  for (const match of html.matchAll(/font-size="(\d+(?:\.\d+)?)"/g)) assert.ok(Number(match[1]) >= 14);
  const css = html.slice(html.indexOf('<style>'), html.indexOf('</style>'));
  const screenCss = css.slice(0, css.indexOf('@media print'));
  for (const match of screenCss.matchAll(/font-size:\s*(\d+)px/g))
    assert.ok(Number(match[1]) >= 14, `CSS ${match[0]}`);
});

test('the page is self-contained and accessible', () => {
  assert.doesNotMatch(html, /(?:src|href)="https?:/, 'no external resource');
  assert.doesNotMatch(html, /@import|url\(\s*["']?https?:/, 'no external stylesheet or font');
  assert.doesNotMatch(html, /\bfetch\(|XMLHttpRequest|WebSocket|sendBeacon/, 'no network call in the script');
  assert.equal([...html.matchAll(/<button type="button" role="tab"/g)].length, views.length);
  assert.equal([...html.matchAll(/role="tab"[^>]*aria-selected="true"/g)].length, 1);
  for (const view of views) {
    const section = sectionOf(view.id);
    assert.match(section, /<title id="title-/);
    assert.match(section, /<desc id="desc-/);
    assert.match(section, /<ol>/);
  }
  assert.ok(
    html.includes(
      `Diagram fingerprint ${REV} · checked against the CDK code by infra/test/architecture.test.ts · stages dev and demo`,
    ),
  );
  for (const [id, label] of [
    ['step-prev', 'Previous step'],
    ['step-next', 'Next step'],
  ]) {
    assert.match(
      html,
      new RegExp(`id="${id}"[^>]*aria-label="${label}"[^>]*><svg class="chevron" width="16" height="16"`),
      `${id} keeps its label and shows a 16 px chevron`,
    );
  }
});
