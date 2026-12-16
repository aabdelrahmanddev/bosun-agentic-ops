// id: permit_slack_step
// rule: A workflow step may post a message to Slack. No other lane may. Which channels are allowed
//   is an egress rule of the interceptor, not of this policy.
// provenance: OPS-PR-014 "Carrier manifest discrepancy handling" section 8.2; SYSTEM_DESIGN.md section 6.5
//   check 5.
permit (
  principal is AgentCore::OAuthUser,
  action == AgentCore::Action::"slack___postMessage",
  resource == AgentCore::Gateway::"{{gatewayArn}}"
)
when { principal.hasTag("scope") && principal.getTag("scope") like "*lane.step*" };
