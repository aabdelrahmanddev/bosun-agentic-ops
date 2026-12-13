// id: property_lower_weight_needs_approval
// rule: No request outside the approved lane with a corrected weight below the declared weight is
//   ever allowed by the tenant's policy set.
// provenance: The same tenant sentence, formalised a second time and separately from the policy, so that
//   the two can be checked against each other (SYSTEM_DESIGN.md section 6.6, step 2 "Draft").
//   Never deployed.
forbid (
  principal,
  action == AgentCore::Action::"tms___correctWeight",
  resource == AgentCore::Gateway::"{{gatewayArn}}"
)
when {
  context.input.declaredKg > context.input.correctedKg &&
  !(principal.hasTag("scope") && principal.getTag("scope") like "*lane.approved*")
};
