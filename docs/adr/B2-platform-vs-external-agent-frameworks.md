# ADR-B2 (boundary): Platform vs external agent frameworks

- **Status:** Accepted (2026-12-07)

Frameworks (Strands, LangGraph, AgentCore harness) may implement *reasoning* behind the harness port. They may not own:
tool execution (always our gateway), credentials (always our secret store), approvals, tenant attribution, or run
state. Any framework adoption must route tool calls through `ToolGateway.invoke`.

## Requirements
- framework independence for tenant agents

## Risks
- adapters lag framework features

## Reconsider when
- a framework offers enforcement hooks that keep our gateway authoritative
