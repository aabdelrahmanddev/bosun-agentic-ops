# Architecture page

`index.html` is the page a presenter opens before the live demo. It is one self-contained file: five
architecture views with their numbered legends, a presenter mode and SVG/PNG export. It needs no server and no
network; open it from the file system.

`index.html` is generated. Do not edit it: change the sources in `src/` and rebuild.

| File | What it is |
|---|---|
| `src/model.mjs` | The five views as data: groups, nodes, connectors, steps. This is the file you change |
| `src/render.mjs` | Routing, SVG rendering and the layout lint |
| `src/page.css`, `src/page.js` | The page shell: tabs, keyboard, step highlighting, presenter mode, export |
| `build.mjs` | Lints the views, embeds the icons and writes `index.html`. No dependencies, Node 24 |
| `build.test.mjs` | Checks of the build (below) |
| `icons/` | Official AWS Architecture Icons, unmodified. See `icons/NOTICE.md`. Never edit, rename or recolour them |

## Rebuild

From the repository root:

```sh
node demo/architecture/build.mjs            # lint, then write index.html
node demo/architecture/build.mjs --check    # lint only
node --test demo/architecture/build.test.mjs
```

The build fails, and writes nothing, if a view does not pass the lint: a node or a bend off the grid, two
labels that overlap, a connector through an icon, a label or a group label, two connectors that cross or
overlap, or a callout that covers something. `--force` writes the page anyway, to look at a broken layout.
Commit `index.html` together with the sources; the test fails when the committed page is stale.

To look at the page while working on it, start the `architecture` entry of `.claude/launch.json` (a static
server on port 4174), or open `index.html` directly.

## The model must match the infrastructure code

The page claims to show what was built. Every node therefore has a `resource` field with the stack and the
construct it stands for (`aws(...)`), or says what it is if nothing deploys it (`ext(...)`: a person, a tool on a
workstation, a third-party service). The rule:

- A change in `infra/` that adds, removes or renames a resource, a stack or an account boundary changes
  `src/model.mjs` in the same commit, and `index.html` is rebuilt.
- Nothing is drawn that the infrastructure code does not create. A service that is planned but not built stays
  out, or is drawn outside AWS Cloud with a label that says so (AWS Greenlight: a plugin on a workstation).
- The footer line `Model of the infrastructure code at <hash>, stage dev/demo` is the commit the page was built
  at. `build.mjs` reads it with `git rev-parse --short HEAD` and prints `unversioned` outside a git checkout.

The model was written from the build brief, before `infra/` existed. The construct names in `resource` are the
names used in the code and the brief; reconcile them with the CDK construct ids once the stacks are written.

## Add a node

1. In the view's function in `src/model.mjs`, add a line to `nodes`:
   `aws('id', 'iconKey', 'Service name', 'our name', x, y, 'StackKey', 'construct')`. `x` is the centre of the icon
   and `y` its top edge, both multiples of 8. Reuse the view's column and row constants so that it lines up.
   The label has two lines at most: the service name, and our component name in the smaller second line.
2. If the icon is new, add it to `ICON` at the top of the file. Icons come only from `icons/service`,
   `icons/group`, `icons/general` and `icons/category`. If the official icon is not there yet, copy it
   unmodified from the AWS package into the matching folder. A service without an official icon gets the
   category icon and a text label, never a drawn look-alike.
3. Connect it: `{ from: 'a.r', to: 'b.l', step: 3 }`. Ends are `id.side` with side `l`, `r`, `t` or `b`;
   `a.r-8` shifts the end 8 px along the side; `via: [[x, y], ...]` forces the route through points; bends are
   inserted where two points are not aligned, and lines are always horizontal or vertical. `step` draws the
   numbered callout; `steps: [3]` only attaches the connector to a step, for highlighting.
4. A step number is drawn exactly once per view and has exactly one line in `steps`. Renumber both together.
5. Rebuild, fix what the lint reports, then look at the view at 1920×1080.

Group styles follow the AWS conventions: `cloud`, `account`, `region`, `vpc`, `public`, `private`, `corporate`
(company systems), `server` (a workstation) and `generic` (a dashed logical group such as a tenant slice).

## The page

- Tabs, or `←` `→`, or `1` to `5`: change the view.
- `Space` or `N`: next step; `Shift+N`: previous step. The step's connectors, callout and legend line stay,
  the rest steps back. A click on a legend line does the same.
- `P` or the Presenter button: full screen with one view; `Esc` leaves.
- Each view has its own export: SVG (standalone, icons embedded), PNG at 1920×1080 and PNG at 3840×2160.
- Printing gives one view per landscape page.

Each view is drawn on a 1440×960 canvas beside a 440 px legend, so that at 1920×1080 one diagram unit is one
pixel and no text is smaller than 14 px.
