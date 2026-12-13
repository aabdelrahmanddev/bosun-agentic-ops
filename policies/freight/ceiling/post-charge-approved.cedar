// id: ceiling_post_charge_approved
// rule: The most a tenant may permit for charges that carry an approval: EUR or USD, more than
//   nothing and at most 10,000.00 (1000000 minor units) per call.
// provenance: SYSTEM_DESIGN.md section 6.12 "Vertical pack"; FIN-AM-003 "Approval matrix" section 3.3
//   levels 1 and 2.
permit (
  principal is AgentCore::OAuthUser,
  action == AgentCore::Action::"tms___postCharge",
  resource == AgentCore::Gateway::"{{gatewayArn}}"
)
when {
  principal.hasTag("scope") && principal.getTag("scope") like "*lane.approved*" &&
  (context.input.currency == "EUR" || context.input.currency == "USD") &&
  context.input.amountMinor > 0 &&
  context.input.amountMinor <= 1000000
};
