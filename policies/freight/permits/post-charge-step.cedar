// id: permit_post_charge_step
// rule: A workflow step may post a re-weigh fee in euro of more than nothing and at most EUR 250.00
//   (25000 minor units) per call.
// provenance: OPS-PR-014 "Carrier manifest discrepancy handling" sections 7.2 and 9.1(b); FIN-AM-003
//   "Approval matrix" section 3.1 (up to EUR 250 per charge); ont:ReweighFeeRule.
permit (
  principal is AgentCore::OAuthUser,
  action == AgentCore::Action::"tms___postCharge",
  resource == AgentCore::Gateway::"{{gatewayArn}}"
)
when {
  principal.hasTag("scope") && principal.getTag("scope") like "*lane.step*" &&
  context.input.chargeType == "REWEIGH_FEE" &&
  context.input.currency == "EUR" &&
  context.input.amountMinor > 0 &&
  context.input.amountMinor <= 25000
};
