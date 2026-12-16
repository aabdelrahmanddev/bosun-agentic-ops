// id: permit_reads
// rule: Reading a shipment, the events of a container and the change log is permitted on all three
//   lanes.
// provenance: FIN-AM-003 "Approval matrix" section 3.1 (reads: no limit); OPS-PR-014 "Carrier manifest
//   discrepancy handling" section 5.1; SYSTEM_DESIGN.md section 6.6 "Default deny".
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
