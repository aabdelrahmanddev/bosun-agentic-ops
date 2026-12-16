// id: baseline_cancel_shipment
// rule: No caller may cancel a shipment through the gateway: not the agent, not a workflow step, not
//   a call that carries an approval.
// provenance: OPS-PR-014 "Carrier manifest discrepancy handling" section 10.1; FIN-AM-003 "Approval
//   matrix" section 6.1; SYSTEM_DESIGN.md section 13.3 stage 6.
forbid (
  principal,
  action == AgentCore::Action::"tms___cancelShipment",
  resource == AgentCore::Gateway::"{{gatewayArn}}"
);
