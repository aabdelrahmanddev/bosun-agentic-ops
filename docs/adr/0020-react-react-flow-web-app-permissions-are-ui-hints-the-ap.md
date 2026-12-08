# ADR-0020: React + React Flow web app; permissions are UI hints, the API enforces

- **Status:** Accepted (2026-12-07)
- **Horizon:** MVP and long-term.

## Context
The brief requires a visual editor (React Flow) and builder/operator/approver/admin experiences.

## Decision
React 19 SPA, @xyflow/react for the editor and read-only run graphs, handwritten CSS, no state library. The UI hides
actions the user cannot perform, but every permission is re-checked by the API.

## Alternatives considered
Server-rendered UI; heavyweight component libraries.

## Consequences
+ Small bundle, fast iteration.
− Single bundle (~520 kB); code-splitting the editor is a Phase 2 task.

## Requirements
- visual editor for business users
- the API enforces every permission

## Risks
- React Flow major-version changes
- performance on very large graphs

## Reconsider when
- collaborative editing (multi-user) becomes a requirement
- graphs beyond a few hundred nodes
