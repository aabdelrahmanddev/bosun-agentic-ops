# ADR-0028: Control plane vs application (data) plane, separated by module and process role

- **Status:** Accepted (2026-12-08)
- **Horizon:** MVP: one codebase; control plane in the API role, application plane in the worker role; one database with RLS. Long-term: control plane global, application planes per cell; silo application planes in tenant accounts.

## Context
The SaaS control plane (tenants, identity, definitions, versions, limits, policy, metering) and the application plane (workflow, agent and integration execution plus tenant data) fail, scale and are deployed differently. The brief asks not to confuse the control plane with the agent runtime.

## Requirements
- control plane is the source of truth for business entities and configuration
- execution can scale and fail without corrupting configuration
- path to cells and silo tenants

## Options considered
- one service for everything
- microservice per plane now
- module boundaries + process roles now, physical split later (chosen)

## Decision
Control-plane modules own definitions and versions; the application plane only reads *published, pinned* versions and writes run state. Contract: version ids and plans flow from control to application plane; usage, audit and run state flow back. The API role serves the control plane (and interactive agent runs); the worker role runs the application plane.

## Consequences
+ clear ownership and contract
+ independent scaling of roles
+ later split into per-cell application planes is a deployment change
− one database shared by both planes in the MVP

## Risks
- shortcuts that let the worker write configuration

## Reconsider when
- the control plane must be global across Regions (Phase 4) or cells need independent release cadence
