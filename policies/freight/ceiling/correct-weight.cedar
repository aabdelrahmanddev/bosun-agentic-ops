// id: ceiling_correct_weight
// rule: The most a tenant may permit for weight corrections: the step lane and the approved lane, a
//   corrected weight within 20 % of the declared weight, both weights between 1 kg and 1,000,000
//   kg. Never the agent lane.
// provenance: SYSTEM_DESIGN.md section 6.12 "Vertical pack"; section 6.4 (agents propose, deterministic
//   steps execute); OPS-PR-014 "Carrier manifest discrepancy handling" section 6.
// note: The weight bounds come first so that the arithmetic after them cannot overflow a 64-bit
//   integer: `&&` stops at the first false condition. A policy that errors is skipped by Cedar,
//   so a policy must not be able to error.
permit (
  principal is AgentCore::OAuthUser,
  action == AgentCore::Action::"tms___correctWeight",
  resource == AgentCore::Gateway::"{{gatewayArn}}"
)
when {
  principal.hasTag("scope") &&
  (
    principal.getTag("scope") like "*lane.step*" ||
    principal.getTag("scope") like "*lane.approved*"
  ) &&
  context.input.declaredKg > 0 && context.input.declaredKg <= 1000000 &&
  context.input.correctedKg > 0 && context.input.correctedKg <= 1000000 &&
  (context.input.correctedKg - context.input.declaredKg) * 5 <= context.input.declaredKg &&
  (context.input.declaredKg - context.input.correctedKg) * 5 <= context.input.declaredKg
};
