// id: permit_create_exception
// rule: Opening an exception record is permitted on the agent lane and on the step lane. It is the
//   one write the agent lane has.
// provenance: OPS-PR-014 "Carrier manifest discrepancy handling" section 5.2; FIN-AM-003 "Approval matrix"
//   section 3.1 (open an exception record: no limit).
permit (
  principal is AgentCore::OAuthUser,
  action == AgentCore::Action::"tms___createException",
  resource == AgentCore::Gateway::"{{gatewayArn}}"
)
when {
  principal.hasTag("scope") &&
  (
    principal.getTag("scope") like "*lane.agent*" ||
    principal.getTag("scope") like "*lane.step*"
  )
};
