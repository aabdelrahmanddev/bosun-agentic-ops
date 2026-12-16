# AWS interface notes

Facts the code relies on, with their evidence. `[V]` means read on an official AWS page on the date given. `[P]`
means read from the typings or files of an installed package, which is the stronger source for API shapes. Nothing
here was confirmed with a live call: no AWS credentials were available during the build (`docs/BLOCKED.md`, B-01).

When a fact here and a live call disagree, the live call wins: fix the code, then this file.

## Packages that define the API shapes [P, 2026-12-13]

| Need | Package | Note |
|---|---|---|
| AgentCore resources in IaC | `aws-cdk-lib/aws-bedrockagentcore` (2.279) | L1 only: `CfnGateway`, `CfnGatewayTarget`, `CfnPolicyEngine`, `CfnPolicy`, `CfnRuntime`, `CfnRuntimeEndpoint`, `CfnWorkloadIdentity`, `CfnMemory`, `CfnEvaluator`, `CfnOnlineEvaluationConfig`, `CfnApiKeyCredentialProvider` |
| AgentCore data plane | `@aws-sdk/client-bedrock-agentcore` | Runtime invocation, identity tokens |
| AgentCore control plane | `@aws-sdk/client-bedrock-agentcore-control` | Gateways, targets, policy engines, policies, policy generation |
| AWS Context | `@aws-sdk/client-context` | No CloudFormation resource type exists, so Agent Contexts are created through this client |
| Cedar evaluation | `@cedar-policy/cedar-wasm` | Authorize and validate, in process |
| Dogwood evaluation | `@aws/dogwood-wasm` (1.2, Apache-2.0) | `validate`, `lower`, `replay`, `explain`, `mcpToCedarSchema`, `DogwoodAuthorizer` |
| Agents | `@strands-agents/sdk` (1.28) | TypeScript SDK |
| MCP client | `@modelcontextprotocol/client` (2.5) | The version the Strands SDK peers on |

Read the `.d.ts` of the package before calling it. Do not guess a command or a field name.

## AgentCore Gateway interceptors [V, 2026-12-13]

Pages: `gateway-interceptors.md`, `gateway-interceptors-types.md`, `gateway-interceptors-configuration.md` in the
AgentCore developer guide.

- A gateway has at most one `REQUEST` and one `RESPONSE` interceptor, each a Lambda function.
- Configuration: `interceptorConfigurations: [{ interceptor: { lambda: { arn } }, interceptionPoints: ["REQUEST","RESPONSE"], inputConfiguration: { passRequestHeaders: true } }]`.
- Request headers reach the Lambda only when `passRequestHeaders` is true. The default is false.

Request interceptor input, MCP target:

```json
{
  "interceptorInputVersion": "1.0",
  "mcp": {
    "rawGatewayRequest": { "body": "<raw>" },
    "gatewayRequest": {
      "path": "/mcp",
      "httpMethod": "POST",
      "headers": { "...": "only when passRequestHeaders is true" },
      "body": { "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {} }
    }
  }
}
```

Response interceptor input: the same, plus `mcp.gatewayResponse: { statusCode, headers, body }`.

Output, both points:

```json
{
  "interceptorOutputVersion": "1.0",
  "mcp": {
    "transformedGatewayRequest": { "body": {} },
    "transformedGatewayResponse": { "statusCode": 200, "body": {} }
  }
}
```

- Returning `transformedGatewayResponse` from a request interceptor short-circuits: the gateway answers with that
  content at once and the target is not called.
- "The gateway may retry requests to interceptor Lambda functions in case of failures or timeouts", so
  interceptors must be idempotent.
- **Not stated**: what the gateway does when the interceptor errors or times out for an MCP target, and the order
  between the request interceptor and the policy engine for MCP targets. Both need live conformance checks
  (VERIFICATION.md §9). The local interceptor tests cannot establish the managed gateway's behaviour.

## Policy in AgentCore [V, 2026-12-13]

- Attach to a gateway with `policyEngineConfiguration: { arn, mode }`, mode `ENFORCE` or `LOG_ONLY`. In `LOG_ONLY`
  every call succeeds whatever the policies say.
- Default deny; `forbid` wins over `permit`.
- Principal `AgentCore::OAuthUser` (id from the JWT `sub`) for OAuth gateways. JWT claims are tags:
  `principal.hasTag("username")`, `principal.getTag("scope") like "*refund:write*"`.
- Action `AgentCore::Action::"<Target>___<tool>"`. Resource `AgentCore::Gateway::"<gateway arn>"`.
- Tool arguments are `context.input.<field>`.
- Limits: 1,000 policies per engine, 10 KB per policy, 20 temporal policies per engine, 3 temporal operators per
  policy, 24-hour maximum window.
- A denial reaches the caller as an MCP result with `isError: true` and a fixed text. No policy id is returned.

Temporal conditions (Dogwood), from `policy-temporal.md` and `example-policies-temporal.md`:

- The policy session is the header `x-amzn-bedrock-agentcore-policy-session-id`. The gateway does not generate it;
  a request without it fails validation when the engine holds a temporal policy.
- Operators: `formerly within <window>`, `since within <window>`, `count`, `sum`, `exists`, `tp(t)`, negation.

```cedar
forbid (
    principal,
    action == AgentCore::Action::"InsuranceAPI___disburse_payment",
    resource == AgentCore::Gateway::"arn:aws:bedrock-agentcore:us-west-2:111122223333:gateway/insurance-gw-a1b2c3d4e5"
)
when temporal {
    exists (n: Long).
        (count for (t: Timepoint).
            where (formerly within 5m (AgentCore::Action::"InsuranceAPI___disburse_payment"::request{ eventResource: resource } && tp(t)))) == n
        && n > 3
};
```

```cedar
permit (
    principal,
    action == AgentCore::Action::"InsuranceAPI___disburse_payment",
    resource == AgentCore::Gateway::"arn:aws:bedrock-agentcore:us-west-2:111122223333:gateway/insurance-gw-a1b2c3d4e5"
)
when temporal {
    formerly within 1h AgentCore::Action::"InsuranceAPI___approve_claim"::response{
        eventResource: resource,
        output.claimId: context.input.claimId
    }
};
```

The full grammar is in the Dogwood language guide and in the `@aws/dogwood-wasm` package, whose `validate` function
is the check to run on every policy file.

## AgentCore Runtime container contract [V, 2026-12-13]

- Listen on `0.0.0.0:8080`. ARM64 by default.
- `POST /invocations`: JSON in, JSON or server-sent events out. `GET /ping` returns `{"status":"Healthy"}`.
- Session id header: `X-Amzn-Bedrock-AgentCore-Runtime-Session-Id`.
- `Authorization` reaches the container only if the runtime has a JWT authorizer and the header is on the
  request-header allow-list. Custom headers must be allow-listed (20 per runtime); names starting
  `X-Amzn-Bedrock-AgentCore-Runtime-Custom-` always pass.

## AWS Context [V, 2026-12-12]

- Resource: Agent Context, ARN `arn:<partition>:context:<region>:<account>:agent-context/<id>`. 20 per account.
- MCP tools: `SearchAgentContext`, `TraverseAgentContext`, `ExecuteSql`, `RetrieveKnowledgeBase`, `PutTrace`,
  curation proposals (list, get, accept, reject). Calls are SigV4-signed and run as the signer.
- Sources: Glue Data Catalog and Bedrock Knowledge Bases. Regions: us-east-1, us-west-2, eu-west-1.
- No CloudFormation support, no export, 2 concurrent `ExecuteSql` per account.

## Lambda and Step Functions time-outs [V, 2026-12-14]

Pages: "Configure Lambda Event Function timeout" and "Understanding the Lambda execution environment lifecycle" in
the Lambda developer guide; "Handling errors in Step Functions workflows" in the Step Functions developer guide.
The compiler's time-outs and retries rest on these (D-038, D-040).

- A function's time-out is at most 1,800 s (30 minutes). The executor's is 330 s
  (`EXECUTOR_FUNCTION_TIMEOUT_SECONDS`).
- The `Init` phase is limited to 10 s. If it does not finish, Lambda runs it again at the first invocation, inside
  the function's time-out. The limit does not apply with provisioned concurrency, SnapStart or Lambda Managed
  Instances, none of which the stacks use.
- A function that times out or crashes during an invocation has its environment reset: the runtime is shut down.
- Step Functions reports a Lambda time-out as `Sandbox.Timedout` on newer runtimes and `Lambda.Unknown` on older
  ones; the guide does not name which runtimes are newer, and suggests matching both.
- `States.Timeout` is a task state running past its `TimeoutSeconds`; `States.TaskFailed` matches every error
  except `States.Timeout`.

## Models [V for the ids, 2026-12-12; access not tested]

| Use | Model id (demo, us-east-1) | Production (eu-west-1) |
|---|---|---|
| Extraction, cheap steps | `us.anthropic.claude-haiku-5-5` | `eu.anthropic.claude-haiku-5-5` |
| Agents, drafting, judging | `us.anthropic.claude-sonnet-5-5` | `eu.anthropic.claude-sonnet-5-5` |
| Fallback for either | the other of the two | the other of the two |

## AWS Architecture Icons [V, 2026-12-13]

Package: `Icon-package_07312026` from `https://aws.amazon.com/architecture/icons/`. AWS allows customers and
partners to use the icons to create architecture diagrams.
