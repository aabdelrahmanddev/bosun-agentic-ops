// id: permit_post_charge_approved
// rule: A call on the approved lane may post a charge in EUR or USD of more than nothing and at most
//   10,000.00 (1000000 minor units).
// provenance: FIN-AM-003 "Approval matrix" section 3.3 levels 1 and 2; OPS-PR-014 "Carrier manifest
//   discrepancy handling" section 9.2.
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
