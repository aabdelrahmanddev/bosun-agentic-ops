> Synthetic document: Hanse Freight and every company, person and figure in it are fictional and exist only for the Bosun demo.

# Approval matrix

| | |
|---|---|
| Document | FIN-AM-003 |
| Version | 2.1 |
| Effective | 1 June 2026 |
| Owner | Finance and compliance lead |
| Classification | Internal |

## 1. Purpose

1.1 This matrix says who may approve an action taken on a shipment, and up to what amount. It applies to actions
taken by an operator and to actions taken by an automated workflow acting for a desk.

## 2. Principles

2.1 **Limits are per action.** A limit is compared with the amount of the single action that is put to the
approver, in euro.

2.2 **Two people.** An approver does not approve an action they requested, and does not approve an action of an
automated workflow they set up.

2.3 **The exact action.** An approval is given for one action as shown to the approver: the shipment, the
container, the amount and the reason. It is not valid for any other action.

2.4 **Whole cents.** Amounts are held and compared in cents. EUR 1,000 is 100000 cents.

## 3. Limits

### 3.1 Actions without approval

An operator of the ocean freight desk, or an automated workflow acting for the desk, may without approval:

| Action | Limit |
|---|---|
| Post a charge from the fee schedule | Up to EUR 250 per charge |
| Post charges on one shipment in one case | Up to EUR 500 in total |
| Open an exception record | No limit |
| Read bookings, container events and the change log | No limit |

### 3.2 Weight corrections

| Correction | Who decides |
|---|---|
| Measured weight deviates from the declared weight by no more than 10 % | No approval needed |
| Measured weight deviates from the declared weight by more than 10 % | Operations lead |

### 3.3 Monetary approvals

| Level | Role | Held by | Limit per action |
|---|---|---|---|
| 1 | Operations lead (approver role `ops-approver`) | Carla | Up to EUR 1,000 |
| 2 | Finance approver (approver role `finance-approver`) | Sam, finance and compliance lead | Above EUR 1,000 and up to EUR 10,000 |
| 3 | Owner | Anna | Above EUR 10,000; decided outside any automated workflow |

## 4. Expiry and escalation

4.1 A request for approval that is not decided within 24 hours is escalated to the next level.

4.2 A request that is not decided at the last level within a further 24 hours lapses. The action is not taken and
the case goes to the operations lead as an open exception.

## 5. Absence

5.1 When the operations lead is absent, the finance approver decides in their place. No other delegation is made.

## 6. Actions that are not approved under this matrix

6.1 The cancellation of a shipment is not an action of any desk procedure and cannot be approved under this matrix.
It is decided by the owner with the customer.

6.2 A payment to a third party is outside this matrix and follows the payment procedure of the finance team.

## 7. Document control

| Version | Date | Change |
|---|---|---|
| 1.0 | 1 June 2024 | First issue |
| 2.0 | 1 March 2026 | Limits for automated workflows added (section 3.1) |
| 2.1 | 1 June 2026 | Escalation after 24 hours (section 4) |
