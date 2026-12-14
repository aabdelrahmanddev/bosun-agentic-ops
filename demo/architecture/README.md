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
overlap, a callout that covers something, a callout within 3 px of a group's border (it would read as a
marker on the border), a group label that ends less than 8 px inside its own group's right border, or a
connector that runs beside a group border closer than 16 px for more than 24 px (it would read as one more
boundary). `--force` writes the page anyway, to look at a broken layout.
Commit `index.html` together with the sources; the test fails when the committed page is stale.

To look at the page while working on it, start the `architecture` entry of `.claude/launch.json` (a static
server on port 4174), or open `index.html` directly.

## The model must match the infrastructure code

The page claims to show what was built, not the design. Every node says what it stands for in `resource`, and
`infra/test/architecture.test.ts` checks that against the CDK app, synthesized in-process for `dev` and `demo`
with three accounts and every optional part switched on:

| Node | `resource` | Checked by the infra test |
|---|---|---|
| `aws(...)`: deployed by a stack | `{ stack: 'Pool', constructs: ['DataBucket', 'Ledger-<env>'] }`: a key of `STACKS` and construct paths relative to that stack, as `cdk synth` prints them | every path exists in every instance of the stack (each tenant for `Tenant`). `<env>` expands to `test` and `prod`; a last segment ending in `*` matches by prefix (`<env>/Policy-*`) |
| | `{ path: '<env>/TmsTarget', when: 'tms' }`: a Tenant-stack construct that exists only under a condition of `CONDITIONS` (`tms`, `slack`, `mail`) | exists exactly where the condition holds, and nowhere else |
| `runtime(...)`: created at run time by the control plane's deployer in the pool account (D-011) | `{ stack: null, createdBy, account: 'pool', name }`, `name` in the contracts naming | the name matches `stateMachineName` or `agentContextName` |
| `ext(...)`: not deployed by this repository (a person, a workstation tool, a third-party service) | `{ stack: null, external: '...' }` | — |

The infra test also checks the reverse: every Lambda function, AgentCore gateway, gateway target, runtime,
policy engine and credential provider, DynamoDB table, S3 bucket, SQS queue, EventBridge bus, Cognito user pool,
KMS key, secret, Aurora cluster, ECS service, load balancer, CloudFront distribution, HTTP API, inference profile
and guardrail of the synthesized app is named by a node of at least one view, unless `NOT_DRAWN` in that test
lists it with a reason (access-log buckets, the build's source bucket, deploy-time helpers). An entry there that
no longer matches anything fails as well.

How it looks:

- A node that stands only for optional constructs (an optional condition such as `mail`; `slack` for an external
  service) is drawn with a dash-dot frame and `optional: true`; a `runtime(...)` node with a dotted frame. Both
  patterns differ from the long dashes of a `generic` group. Each view with such a node has a `key: { x, y }`,
  where the page draws what the frames mean, each around a small generic-application icon (inside the SVG, so
  an export keeps it). `build.test.mjs` checks that `optional` follows from the conditions.
- The sandbox (Sandbox stack) is an AWS account of its own, in the same Region as the cell and pool. It is
  drawn as `Sandbox account`, "stands in for company systems", either inside the platform's Region or, where
  there is no room, with `sandboxCloud(...)`: an AWS Cloud group of its own with the Region `us-east-1` nested
  inside. Only what the company owns outside AWS, such as its documents, goes in a `generic` group named
  `Company`.
- A change in `infra/` that adds, removes or renames a resource, a stack or an account boundary fails the infra
  test until `src/model.mjs` follows it; rebuild `index.html` in the same commit.
- Nothing is drawn that the infrastructure code does not create. If the build differs from `SYSTEM_DESIGN.md`,
  the drawing follows the build.
- The footer line `Diagram fingerprint <fingerprint> · checked against the CDK code by
  infra/test/architecture.test.ts · stages dev and demo` carries the first 12 hex digits of the SHA-256 of
  `src/model.mjs`, so it changes only when the drawing changes. It is deliberately not a commit hash, which
  went stale with every commit.

`src/model.d.mts` types the model for the TypeScript test; keep it in step with the helpers in `src/model.mjs`.

## Add a node

1. In the view's function in `src/model.mjs`, add a line to `nodes`:
   `aws('id', 'iconKey', 'Service name', 'our name', x, y, 'StackKey', ['Construct', '<env>/Other'])`, with the
   construct paths of the synthesized stack (`runtime(...)` or `ext(...)` if no stack creates it). `x` is the centre of the icon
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
(a corporate data center), `server` (a workstation) and `generic` (a dashed logical group such as a tenant
slice). A callout goes inside a group or in the gap between two, never on a border.

## The page

- Tabs, or `←` `→`, or `1` to `5`: change the view.
- `Space` or `N`: next step; `Shift+N`: previous step. The step's connectors, callout and legend line stay,
  the rest steps back. A click on a legend line does the same.
- `P` or the Presenter button: full screen with one view; `Esc` leaves.
- Each view has its own export: SVG (standalone, icons embedded), PNG at 1920×1080 and PNG at 3840×2160.
- Printing gives one view per landscape page.

Each view is drawn on a 1440×960 canvas beside a 440 px legend, so that at 1920×1080 one diagram unit is one
pixel and no text is smaller than 14 px.
