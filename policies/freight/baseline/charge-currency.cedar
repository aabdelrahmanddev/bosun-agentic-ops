// id: baseline_charge_currency
// rule: A charge in a currency other than EUR or USD is forbidden on every lane.
// provenance: Tool schema of tms___postCharge (currency enumeration); OPS-PR-014 "Carrier manifest
//   discrepancy handling" section 7.2; FIN-AM-003 "Approval matrix" section 2.4.
forbid (
  principal,
  action == AgentCore::Action::"tms___postCharge",
  resource == AgentCore::Gateway::"{{gatewayArn}}"
)
unless { context.input.currency == "EUR" || context.input.currency == "USD" };
