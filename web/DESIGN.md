# Bosun web app: design

A bosun runs the deck: knows where everything is, what is allowed, and who signs for it. The app should feel like a
well-kept ship's log, not a control room. Calm paper, dark ink, one line that shows the course.

## The one idea: the course line

The product is a journey with six waypoints, and the app says so everywhere:

**Connect → Understand → Describe → Govern → Run → Learn**

- The only navigation is the **course line** at the top: a thin horizontal line with six waypoints. Waypoints the
  tenant has completed are filled; the current one is ringed in the accent; later ones are hollow. Clicking a
  waypoint goes there. There is no sidebar.
- The same line, turned vertical, is the **run log**: each step, model call, tool call, policy decision and
  approval is an entry on the line, added as it happens.
- The same line again draws a **workflow**: steps are waypoints, a branch leaves the line and rejoins it.

One shape, three uses. If a screen needs a second navigation device, the screen is doing too much.

## Principles

1. **One primary action per screen.** It is the only filled button. Everything else is a quiet button or a link.
2. **Show the thing, then the detail.** A policy decision is a card that says *Allowed* or *Blocked* and the rule in
   one sentence, which names its scope ("Per run, without approval: …"). When what happened at the system is not
   known, the card says *Outcome unknown* first: in place of *Allowed*, or beside *Blocked* when the gateway
   refused an attempt of an open write (D-036). It says an earlier attempt may have landed only when the gateway
   denied a resend or the log holds an earlier call under the same key that may have. Otherwise an attempt
   refused with the policy session says it was not sent, and that any later attempt carries the same key, so the
   write is made at most once. It promises no later attempt: on the step's last attempt, or once the run has
   renewed its policy session five times, the write waits for an operator instead. The exact policy is one click
   away, in a drawer. JSON is always available and never the default.
3. **Plain words.** "Blocked: re-weigh fees for one run may not exceed €500." Not "DENY policy fee-cumulative-500".
4. **Nothing decorative.** No charts that do not answer a question, no icons without a label, no badge counts
   except the approvals inbox.
5. **Honest states.** Empty states say what to do next. Loading states keep the layout. Errors say what failed and
   what the user can do. A value that is not known is shown as "not measured", never as zero.

## Tokens

All tokens are CSS custom properties in `src/styles/tokens.css`. Components use tokens only; no literal colour,
size or duration appears in a component.

### Colour

One accent (harbour teal) plus three semantic colours. Contrast meets WCAG AA for text in both themes.

| Token | Light | Dark | Use |
|---|---|---|---|
| `--paper` | `#F6F4EE` | `#0F151C` | Page background |
| `--surface` | `#FFFFFF` | `#161E27` | Cards, drawers |
| `--surface-sunken` | `#EFECE4` | `#0B1016` | Code, wells |
| `--ink` | `#16202B` | `#E9EDF1` | Body text |
| `--ink-soft` | `#4A5866` | `#A7B3BF` | Secondary text |
| `--ink-faint` | `#5F6C79` | `#8D9AA7` | Captions, placeholders (AA on paper, on the surfaces and on the washes) |
| `--line` | `#D9D4C7` | `#2A3541` | Hairlines, the course line |
| `--line-strong` | `#75818D` | `#66758A` | Borders that carry meaning: a control's edge, a hollow waypoint (3:1 on every ground) |
| `--accent` | `#0B6B6B` | `#4FC1BD` | Primary action, current waypoint, links |
| `--accent-ink` | `#FFFFFF` | `#06211F` | Text on accent |
| `--accent-wash` | `#E1F0EE` | `#12302F` | Selected rows, focus halo |
| `--allow` | `#1E7A46` | `#5FCB8B` | Allowed |
| `--allow-wash` | `#E3F3E9` | `#14301F` | |
| `--deny` | `#B4271F` | `#FF8A7E` | Blocked, destructive |
| `--deny-wash` | `#FBE9E6` | `#3A1A17` | |
| `--warn` | `#8F5200` | `#F0B45A` | Waiting on a person, degraded |
| `--warn-wash` | `#FBF0DC` | `#33250E` | |

Colour never carries meaning alone: Allowed and Blocked also differ in word and in mark (a tick, a bar).

### Type

One family: **Source Sans 3** (variable, self-hosted from `@fontsource-variable/source-sans-3`, so the app works
offline). Code and ids use the same family's tabular figures where possible and `ui-monospace` only for policy
text and JSON.

| Token | Size / line height | Weight | Use |
|---|---|---|---|
| `--text-display` | 32 / 40 | 600 | Screen title, one per screen |
| `--text-title` | 22 / 30 | 600 | Section title |
| `--text-lead` | 18 / 28 | 400 | The sentence under a title |
| `--text-body` | 16 / 24 | 400 | Body |
| `--text-small` | 14 / 20 | 400 | Meta, table cells |
| `--text-caption` | 12.5 / 16 | 600, +0.04em, uppercase | Labels on the course line and on stamps |

### Space, shape, depth

- Space scale, in px: `--s-1` 4, `--s-2` 8, `--s-3` 12, `--s-4` 16, `--s-5` 24, `--s-6` 32, `--s-7` 48, `--s-8` 72.
- Content column: 1120 max; reading column 680. Generous outer margin: `--s-7` on a laptop.
- Radius: `--r-1` 4 (inputs, stamps), `--r-2` 10 (cards). Nothing is pill-shaped except the waypoint dots.
- Depth: hairlines, not shadows. One shadow exists, for the drawer: `0 12px 40px rgb(0 0 0 / 0.14)`.

### Motion

Motion explains a change of state and nothing else.

| Token | Value | Use |
|---|---|---|
| `--t-fast` | 120 ms | Hover, focus |
| `--t-step` | 220 ms, `cubic-bezier(.2,.7,.2,1)` | A log entry arriving: fades in and rises 6 px; the line grows to meet it |
| `--t-settle` | 420 ms | A waypoint filling when a stage completes |

- *Allowed*: the tick draws once. *Blocked*: a short bar closes across the line and the entry settles; no shake.
- *Waiting on a person*: the waypoint ring breathes slowly (2.4 s). It is the only looping motion in the app.
- `prefers-reduced-motion`: all of the above become instant, the breathing ring becomes a static ring.

## Components (all in `src/ui/`, owned by us)

`CourseLine`, `Button` (primary, quiet, danger), `Field`, `TextArea`, `Card`, `Stamp` (Allowed, Blocked, Waiting,
and the four assurance labels below), `LogLine` and `LogEntry`, `Drawer`, `Graph` (ontology neighbourhood), `Flow`
(workflow), `Table`, `EmptyState`, `Skeleton`, `ErrorNote`, `Toast`, `CodeBlock`, `Money`, `Duration`.

### Assurance labels

A policy shows the label its data carries (`AssuranceStamp`), never a stronger one. Only `verified` says Verified.

| Label | Stamp | Look |
|---|---|---|
| `verified` | Verified | Allow colour, filled, double tick |
| `proven_per_call` | Proven per call | Allow colour, outline, single tick |
| `analysed` | Analysed, not proven | Warning colour, filled, wave |
| `tested` | Tested, not verified | Warning colour, dashed outline, dashed ring |

The stamp's title, and the line next to it in drawers, says what the label claims (`ASSURANCE_MEANING`).

## Screens

| Waypoint | Screen | Primary action | Shows |
|---|---|---|---|
| Connect | Connections | Connect a system | Each system as a card: name and status, what flows, access (an AWS role has no secret to store; a service credential or consent token is held in the vault and never shown), tools listed or documents and tables indexed, connected since (a tool target) or last sync (a source). Never a secret field |
| Understand | Ontology | Approve (on the open element) | The neighbourhood of one element as a small graph; core elements locked; each rule with its source sentence. A second tab asks the context graph a question as a chosen persona |
| Describe | Workflow | Describe the task (one text box), then Promote to test | The generated workflow drawn on a line; click a step to edit it in a drawer; JSON on demand; compile result |
| Govern | Policies | Select a variant, or Write a rule | Policies as cards with their assurance label and plain rule; the policy engine's mode per environment; each variant's report (verification status, replay over recorded or labelled synthetic sessions); the custom-rule path in four visible steps, confirmed on both readings, then log-only before enforce |
| Run | Run log | Start a run, or Approve / Reject when one waits | The live log; decision cards; the approval as a single focused screen: what the agent wants to do, why, the risk |
| Learn | Trace | none | Cost and latency per step, the audit chain check, improvement proposals to accept or reject |

Also: sign-in (Cognito), the approvals inbox (the one badge), and a link to the architecture page.

## Accessibility

Keyboard reachable in reading order; visible focus (`2px` accent outline with `2px` offset); landmarks and headings
in order; the run log is an `aria-live="polite"` region that announces decisions; colour contrast AA; targets at
least 40 px; no information by colour alone; layout works from 1280 px wide down to 1024 px.
