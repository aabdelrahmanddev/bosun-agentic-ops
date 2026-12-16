// id: ceiling_post_charge_unapproved
// rule: The most a tenant may permit for charges without an approval: the step lane, EUR or USD,
//   more than nothing and at most 1,000.00 (100000 minor units) per call. Never the agent lane.
// provenance: SYSTEM_DESIGN.md section 6.12 "Vertical pack"; FIN-AM-003 "Approval matrix" section 3.3
//   level 1.
permit (
  principal is AgentCore::OAuthUser,
  action == AgentCore::Action::"tms___postCharge",
  resource == AgentCore::Gateway::"{{gatewayArn}}"
)
when {
  principal.hasTag("scope") && principal.getTag("scope") like "*lane.step*" &&
  (context.input.currency == "EUR" || context.input.currency == "USD") &&
  context.input.amountMinor > 0 &&
  context.input.amountMinor <= 100000
};
