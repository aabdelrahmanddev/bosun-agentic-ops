// id: ceiling_notify
// rule: The most a tenant may permit for messages that leave the company (Slack, e-mail): the step
//   lane and the approved lane. Never the agent lane.
// provenance: SYSTEM_DESIGN.md section 6.12 "Vertical pack"; section 6.4; OPS-PR-014 "Carrier manifest
//   discrepancy handling" section 8.
permit (
  principal is AgentCore::OAuthUser,
  action in [
    AgentCore::Action::"slack___postMessage",
    AgentCore::Action::"mail___sendEmail"
  ],
  resource == AgentCore::Gateway::"{{gatewayArn}}"
)
when {
  principal.hasTag("scope") &&
  (
    principal.getTag("scope") like "*lane.step*" ||
    principal.getTag("scope") like "*lane.approved*"
  )
};
