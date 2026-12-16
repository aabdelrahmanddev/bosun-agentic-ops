// id: ceiling_create_exception
// rule: The most a tenant may permit for opening an exception record: all three lanes.
// provenance: SYSTEM_DESIGN.md section 6.12 "Vertical pack"; FIN-AM-003 "Approval matrix" section 3.1.
permit (
  principal is AgentCore::OAuthUser,
  action == AgentCore::Action::"tms___createException",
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
