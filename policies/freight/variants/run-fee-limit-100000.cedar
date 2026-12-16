// id: variant_run_fee_limit_100000
// rule: On the step lane the charges of one run may not total more than EUR 1,000.00: the amounts of
//   the tms___postCharge calls that completed earlier in the session, plus the amount of this
//   call, must not exceed 100000 minor units. The approved lane is not subject to this limit.
// provenance: OPS-PR-014 "Carrier manifest discrepancy handling" section 9.1(c); FIN-AM-003 "Approval
//   matrix" section 3.1 (charges on one shipment in one case: up to EUR 500 in total);
//   ont:ReweighFeeRule; SYSTEM_DESIGN.md section 6.6 (TD-07).
// note: How the condition reads: take every tms___postCharge request of the session within 24 hours,
//   with its amount and idempotency key. Keep it if it is this call (tp(t) holds for the current
//   call only) or if a response with the same key exists, which means the call was allowed and
//   the tool answered. Sum the amounts. A request that was denied has no response and does not
//   count. The policy session is the run, so "session" means "run". The durable limit across
//   sessions is the interceptor ledger (TD-07).
forbid (
  principal is AgentCore::OAuthUser,
  action == AgentCore::Action::"tms___postCharge",
  resource == AgentCore::Gateway::"{{gatewayArn}}"
)
when { principal.hasTag("scope") && principal.getTag("scope") like "*lane.step*" }
when temporal {
  exists (total: Long).
    (sum amount for (amount: Long), (key: String), (t: Timepoint).
      where (
        formerly within 24h (
          AgentCore::Action::"tms___postCharge"::request{
            eventResource: resource,
            input.amountMinor: amount,
            input.idempotencyKey: key
          } && tp(t)
        )
        && !(
          !tp(t)
          && !(formerly within 24h AgentCore::Action::"tms___postCharge"::response{
            eventResource: resource,
            input.idempotencyKey: key
          })
        )
      )) == total
    && total > 100000
};
