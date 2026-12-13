// id: permit_void_charge_step
// rule: A workflow step may void a posted charge.
// provenance: OPS-PR-014 "Carrier manifest discrepancy handling" section 7.4 (a fee posted in error is
//   voided, with a reason).
permit (
  principal is AgentCore::OAuthUser,
  action == AgentCore::Action::"tms___voidCharge",
  resource == AgentCore::Gateway::"{{gatewayArn}}"
)
when { principal.hasTag("scope") && principal.getTag("scope") like "*lane.step*" };
