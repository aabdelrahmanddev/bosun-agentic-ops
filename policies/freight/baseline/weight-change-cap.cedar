// id: baseline_weight_change_cap
// rule: A weight correction that changes the declared weight by more than 20 % is forbidden on every
//   lane, and so is one that names a weight outside 1 kg to 1,000,000 kg. "More than 20 %" is
//   written without division: the difference times 5 exceeds the declared weight.
// provenance: OPS-PR-014 "Carrier manifest discrepancy handling" section 6; ont:WeightCorrectionLimitRule;
//   SYSTEM_DESIGN.md section 13.3 stage 6.
// note: The weight bounds come first so that the arithmetic after them cannot overflow a 64-bit
//   integer: `||` stops at the first true condition. A forbid that errors is skipped by Cedar
//   and would then protect nothing.
forbid (
  principal,
  action == AgentCore::Action::"tms___correctWeight",
  resource == AgentCore::Gateway::"{{gatewayArn}}"
)
when {
  context.input.declaredKg <= 0 || context.input.declaredKg > 1000000 ||
  context.input.correctedKg <= 0 || context.input.correctedKg > 1000000 ||
  (context.input.correctedKg - context.input.declaredKg) * 5 > context.input.declaredKg ||
  (context.input.declaredKg - context.input.correctedKg) * 5 > context.input.declaredKg
};
