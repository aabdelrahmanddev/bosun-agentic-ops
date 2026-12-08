# ADR-0034: Visual workflow builder: React Flow canvas, catalog-driven forms, server-side validation

- **Status:** Accepted (2026-12-08)
- **Horizon:** MVP: React Flow editor with palette, typed node forms from the node catalog, expressions, validate, test run, test step, publish, rollback. Long-term: collaborative editing, templates marketplace, conversational builder.

## Context
Business users and technical users build workflows; definitions must be executable without the editor; n8n is the interaction reference but its code is not used (ADR-0023).

## Requirements
- drag and drop, ports per node type, typed configuration
- validation and testing without leaving the editor
- permissions enforced by the API, not the UI

## Options considered
- build on n8n editor code (licence)
- form-based linear builder
- canvas with catalog-driven forms (chosen)
- BPMN modeller

## Decision
The canvas (React Flow) edits the JSON definition; node forms are generated from the server node catalog (`/api/catalog/nodes`); validation, compilation and execution happen on the server. *Test run* executes the whole draft; *Test step* runs one node (connector nodes as dry run).

## Consequences
+ one source of node metadata for editor, validator and engine
+ editor replaceable without touching execution
− complex expression editing still needs technical users

## Risks
- large graphs and concurrent edits

## Reconsider when
- collaborative editing or very large graphs become requirements
