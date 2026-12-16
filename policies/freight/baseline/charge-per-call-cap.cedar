// id: baseline_charge_per_call_cap
// rule: A charge above EUR 1,000.00 (100000 minor units) is forbidden unless the call is on the
//   approved lane.
// provenance: FIN-AM-003 "Approval matrix" section 3.3 level 1 (the operations lead approves up to EUR
//   1,000 per action); OPS-PR-014 "Carrier manifest discrepancy handling" section 9.2.
forbid (
  principal,
  action == AgentCore::Action::"tms___postCharge",
  resource == AgentCore::Gateway::"{{gatewayArn}}"
)
when { context.input.amountMinor > 100000 }
unless { principal.hasTag("scope") && principal.getTag("scope") like "*lane.approved*" };
