// id: ceiling_reads
// rule: The most a tenant may permit for reads: all three lanes.
// provenance: SYSTEM_DESIGN.md section 6.12 "Vertical pack" (ceiling set); section 6.6 "What bounds a
//   custom policy".
permit (
  principal is AgentCore::OAuthUser,
  action in [
    AgentCore::Action::"tms___getShipment",
    AgentCore::Action::"tms___listContainerEvents",
    AgentCore::Action::"tms___findChange"
  ],
  resource == AgentCore::Gateway::"{{gatewayArn}}"
)
when {
  principal.hasTag("scope") &&
  (
    principal.getTag("scope") like "*lane.agent*" ||
    principal.getTag("scope") like "*lane.step*" ||
    principal.getTag("scope") like "*lane.approved*"
  )
};
