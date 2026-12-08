---
name: react-web
description: Build, change or review the React 19 + React Router 7 + React Flow 12 single-page app in packages/web (Vite 8) — components, pages, data fetching via api.ts, session/tenant state, the workflow canvas, forms generated from the node catalog, performance (re-renders, bundle size, code splitting), error handling and accessibility. Use for any UI work, a new page or panel, editor/canvas changes, UI performance or bundle-size issues, or a frontend review.
---

# React web app

Layout: `src/main.tsx` (router), `src/state.tsx` (`SessionProvider`/`useSession`: current user, tenant, permissions),
`src/api.ts` (only HTTP client; `ApiError` with code/status), `src/pages/*` (one per route), `src/components/ui.tsx`
(shared primitives), `src/editor/*` (React Flow canvas: `WorkflowEditor`, `WfNodeView`, `Inspector`, `model.ts`
graph ⇄ definition mapping). Styling: plain CSS in `styles.css`. No SSR — rules for Next.js/RSC don't apply.

## Conventions
- Permissions from `useSession()` only hide/disable controls; the API enforces (ADR-0020). Handle 403/404 from the
  API gracefully anyway.
- Errors: catch `ApiError` and show `err.message` (server messages are written for users); 401 already clears the
  token in `api.ts`.
- Forms for workflow nodes come from catalog `fields` (`FieldSpec`); add a field kind there rather than a bespoke form.
- Keep server state in the page that owns it; lift to context only for truly global state (session).

## Performance (adapted from Vercel's react-best-practices, SPA-relevant rules)
- **Waterfalls:** start independent requests together (`Promise.all`) instead of awaiting in sequence in one effect.
- **Bundle:** the app ships as one ~540 kB JS chunk (`chunkSizeWarningLimit` was raised to hide the warning).
  Lazy-load heavy routes with `React.lazy` + `<Suspense>` — the workflow editor (React Flow) and run trace are the
  obvious candidates — and preload on hover of their links.
- **Re-renders:** derive values during render instead of syncing them with `useEffect`; functional `setState`
  updates; don't define components inside components; split context so frequently-changing values don't re-render
  the whole tree.
- **React 19:** `useTransition` for non-urgent updates and pending states instead of manual `loading` flags;
  `useDeferredValue` for filtering large lists as the user types.
- **Effects:** an effect that fetches needs cleanup (`AbortController`) so fast navigation doesn't set state on stale
  data; event-driven logic belongs in handlers, not effects.

## React Flow specifics (@xyflow/react 12)
- `nodeTypes`/`edgeTypes` objects must be defined outside the component (or memoized) — a new object each render
  remounts every node and logs a warning.
- Custom node components (`WfNodeView`) should be `memo`-ized and read only their own `data`.
- Keep the definition (`WfDefinition`) as the source of truth; convert with `toFlow`/back in `model.ts`, and let the
  server validate on save/publish (client validation is a convenience).
- Large graphs: avoid storing derived per-node data in React state on every drag event; update on drag stop.

## Robustness & accessibility
- Add an error boundary around routes so one page crash doesn't blank the app.
- Buttons are `<button>`, inputs have labels, focus is visible, colour isn't the only status signal (run states,
  policy outcomes).
- Token lives in `localStorage` (XSS-readable); never render untrusted HTML (`dangerouslySetInnerHTML`) — agent
  output, emails and documents are untrusted.

## Verify
`npx tsc -p packages/web/tsconfig.json`, `npm run build -w @platform/web` (watch the chunk sizes it prints), then run
the `platform` launch config and exercise the screen in the browser preview with the console open.
