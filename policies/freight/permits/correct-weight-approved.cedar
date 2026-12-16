// id: permit_correct_weight_approved
// rule: A call on the approved lane may correct a declared weight when the corrected weight is
//   within 20 % of it, in either direction.
// provenance: OPS-PR-014 "Carrier manifest discrepancy handling" sections 6.2 and 9.1(a); FIN-AM-003
//   "Approval matrix" section 3.2; ont:WeightCorrectionLimitRule.
// note: The weight bounds come first so that the arithmetic after them cannot overflow a 64-bit
//   integer: `&&` stops at the first false condition. A policy that errors is skipped by Cedar,
//   so a policy must not be able to error.
permit (
  principal is AgentCore::OAuthUser,
  action == AgentCore::Action::"tms___correctWeight",
  resource == AgentCore::Gateway::"{{gatewayArn}}"
)
when {
  principal.hasTag("scope") && principal.getTag("scope") like "*lane.approved*" &&
  context.input.declaredKg > 0 && context.input.declaredKg <= 1000000 &&
  context.input.correctedKg > 0 && context.input.correctedKg <= 1000000 &&
  (context.input.correctedKg - context.input.declaredKg) * 5 <= context.input.declaredKg &&
  (context.input.declaredKg - context.input.correctedKg) * 5 <= context.input.declaredKg
};
