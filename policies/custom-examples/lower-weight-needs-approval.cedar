// id: custom_lower_weight_needs_approval
// rule: A weight correction that lowers the declared weight needs approval.
// provenance: Tenant sentence (Hanse Freight, demo stage 6); drafted as the policy. SYSTEM_DESIGN.md
//   section 6.6 "Custom policies for one tenant" (TD-24).
forbid (
  principal is AgentCore::OAuthUser,
  action == AgentCore::Action::"tms___correctWeight",
  resource == AgentCore::Gateway::"{{gatewayArn}}"
)
when { context.input.correctedKg < context.input.declaredKg }
unless { principal.hasTag("scope") && principal.getTag("scope") like "*lane.approved*" };
