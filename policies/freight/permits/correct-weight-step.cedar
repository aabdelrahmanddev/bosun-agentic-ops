// id: permit_correct_weight_step
// rule: A workflow step may correct a declared weight when the corrected weight is within 10 % of
//   it, in either direction. "Within 10 %" is written without division: the difference times 10
//   does not exceed the declared weight.
// provenance: OPS-PR-014 "Carrier manifest discrepancy handling" section 6.2; FIN-AM-003 "Approval matrix"
//   section 3.2; ont:WeightCorrectionLimitRule.
// note: The weight bounds come first so that the arithmetic after them cannot overflow a 64-bit
//   integer: `&&` stops at the first false condition. A policy that errors is skipped by Cedar,
//   so a policy must not be able to error.
permit (
  principal is AgentCore::OAuthUser,
  action == AgentCore::Action::"tms___correctWeight",
  resource == AgentCore::Gateway::"{{gatewayArn}}"
)
when {
  principal.hasTag("scope") && principal.getTag("scope") like "*lane.step*" &&
  context.input.declaredKg > 0 && context.input.declaredKg <= 1000000 &&
  context.input.correctedKg > 0 && context.input.correctedKg <= 1000000 &&
  (context.input.correctedKg - context.input.declaredKg) * 10 <= context.input.declaredKg &&
  (context.input.declaredKg - context.input.correctedKg) * 10 <= context.input.declaredKg
};
