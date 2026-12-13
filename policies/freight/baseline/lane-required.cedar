// id: baseline_lane_required
// rule: A call whose token carries none of the three lanes (agent, step, approved) is forbidden,
//   whatever the tool.
// provenance: SYSTEM_DESIGN.md section 6.5 "Three lanes" (TD-08).
forbid (
  principal,
  action,
  resource == AgentCore::Gateway::"{{gatewayArn}}"
)
unless {
  principal.hasTag("scope") &&
  (
    principal.getTag("scope") like "*lane.agent*" ||
    principal.getTag("scope") like "*lane.step*" ||
    principal.getTag("scope") like "*lane.approved*"
  )
};
