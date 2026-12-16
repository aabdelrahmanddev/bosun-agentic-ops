// id: baseline_charge_absolute_cap
// rule: A charge above EUR 10,000.00 (1000000 minor units) is forbidden on every lane.
// provenance: FIN-AM-003 "Approval matrix" section 3.3 level 3 (above EUR 10,000 is decided outside any
//   automated workflow).
forbid (
  principal,
  action == AgentCore::Action::"tms___postCharge",
  resource == AgentCore::Gateway::"{{gatewayArn}}"
)
when { context.input.amountMinor > 1000000 };
