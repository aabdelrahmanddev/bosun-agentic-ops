// id: custom_reweigh_fee_up_to_5000
// rule: Allow re-weigh fees up to EUR 5,000 per call.
// provenance: Tenant sentence (Hanse Freight, demo stage 6). Kept as the example of a rule the ceiling
//   check refuses: the pack's ceiling for a charge without approval is EUR 1,000.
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
  context.input.amountMinor <= 500000
};
