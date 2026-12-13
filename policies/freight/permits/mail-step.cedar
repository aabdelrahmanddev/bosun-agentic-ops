// id: permit_mail_step
// rule: A workflow step may send an e-mail. No other lane may. Which recipients are allowed is an
//   egress rule of the interceptor, not of this policy.
// provenance: OPS-PR-014 "Carrier manifest discrepancy handling" sections 8.1 and 8.4; SYSTEM_DESIGN.md
//   section 6.5 check 5.
permit (
  principal is AgentCore::OAuthUser,
  action == AgentCore::Action::"mail___sendEmail",
  resource == AgentCore::Gateway::"{{gatewayArn}}"
)
when { principal.hasTag("scope") && principal.getTag("scope") like "*lane.step*" };
