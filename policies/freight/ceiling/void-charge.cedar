// id: ceiling_void_charge
// rule: The most a tenant may permit for voiding a charge: the step lane and the approved lane.
//   Never the agent lane.
// provenance: SYSTEM_DESIGN.md section 6.12 "Vertical pack"; OPS-PR-014 "Carrier manifest discrepancy
//   handling" section 7.4.
permit (
  principal is AgentCore::OAuthUser,
  action == AgentCore::Action::"tms___voidCharge",
  resource == AgentCore::Gateway::"{{gatewayArn}}"
)
when {
  principal.hasTag("scope") &&
  (
    principal.getTag("scope") like "*lane.step*" ||
    principal.getTag("scope") like "*lane.approved*"
  )
};
