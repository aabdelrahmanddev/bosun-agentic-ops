---
paths:
  - "packages/web/**"
---
# packages/web
- React 19 function components + hooks; React Flow (`@xyflow/react` v12) for the canvas; styles in `styles.css`.
- All server calls go through `src/api.ts`; role checks in the UI only hide/disable — the API enforces (ADR-0020).
- Node forms are generated from the catalog `fields`; prefer extending `FieldSpec` over one-off forms.
- After changes: `npx tsc -p packages/web/tsconfig.json` and `npm run build -w @platform/web`; for visible changes,
  run the `platform` launch config and check the screen in the browser preview.
