# ADR-0033: Integration and connector architecture: registry separate from execution, one gateway

- **Status:** Accepted (2026-12-08)
- **Horizon:** MVP: in-code connector catalogue with JSON Schemas, tenant connections with secrets, tool gateway pipeline. Phase 2: OAuth with refresh, MCP client connector type, per-host egress limits. Phase 3: third-party connector packages in isolated runtimes, PrivateLink and A2A.

## Context
Tenants connect TMS, ERP, CRM, helpdesk, e-mail and chat systems; agents and workflow nodes call them. The brief asks to separate connector definitions, tool registration, credentials, permissions, invocation, execution, validation and audit.

## Requirements
- tenant-specific connections and credentials
- schemas for inputs and outputs
- rate limits, timeouts, retries
- policy before every side effect
- a path for third-party connectors

## Options considered
- AgentCore Gateway as the only tool path
- one gateway of our own with connector modules (chosen)
- per-connector microservices

## Decision
A global connector registry (definitions, versions, schemas, risk flags) is separate from tenant connections (instances with secret references). Every call goes through our tool gateway (resolve → grant → schema → policy → approval → ledger → credentials → call → output validation → audit). AgentCore Gateway or MCP servers are connector *targets* behind it.

## Consequences
+ one enforcement point
+ connectors are small modules
+ gateway products can be added without changing the execution model
− every new system needs a connector module

## Risks
- third-party connector code running in the worker (forbidden: isolated runtime required)

## Reconsider when
- the connector count makes a marketplace and an isolated connector runtime necessary
