> Synthetic data: Hanse Freight and every company, person, document and figure named here are fictional and exist only for the Bosun demo.

# Hanse Freight: context sources

Hanse Freight (`hanse`) is a small freight forwarder and the tenant the demo runs on. This folder holds what the
deployer and the demo need to build Hanse's context graph: its documents, its approved ontology extensions and the
declaration of its sources and personas.

## What is here

| Path | What it is |
|---|---|
| `sources.json` | The context sources for the test and prod environments, each file's and column's sensitivity, and the personas with what each may read. Valid against `context/schema/sources.schema.json`. Read by the deployer |
| `documents/carrier-manifest-discrepancy-procedure.md` | OPS-PR-014. The written procedure the workflow and the policies are drafted from |
| `documents/reweigh-fee-policy-v1.md` | FIN-PO-007 v1.0. Points to the procedure for the condition and to the fee schedule for the amount |
| `documents/reweigh-fee-policy-v2.md` | FIN-PO-007 v2.0. States the fee rule and its 5 % threshold in one sentence. Uploaded live in stage 1 |
| `documents/fee-schedule-2026.md` | FIN-FS-2026. Ancillary charges; item A-07 is the re-weigh fee, EUR 180 per container |
| `documents/carrier-contract-nordic-lines.md` | CT-NL-2026. Manifest content, weighing, and the clause that remarks on a manifest are not instructions |
| `documents/approval-matrix.md` | FIN-AM-003. Roles and limits: Carla, operations lead, EUR 1,000; the finance approver above that |
| `documents/customer-terms-baltic-timber.md` | CU-BT-2026. Sensitivity `commercial`. Not connected to the graph |
| `ontology/extensions-v11.ttl` | Hanse's approved extensions of the pack core before the demo: `hf-ontology@11` |
| `ontology/expected-v12-increment.md` | Rehearsal reference for stage 2. Not an input to the system |

## The figures every file agrees on

| | |
|---|---|
| Weight tolerance | A deviation of more than 5 % from the declared weight is a discrepancy |
| Re-weigh fee | EUR 180 per container (18000 minor units) when the measured weight deviates by more than 5 %, once per container per shipment |
| Weight correction | Up to 10 % deviation without approval; above that the operations lead |
| Without approval | A charge up to EUR 250, and charges up to EUR 500 in total on one shipment |
| Approval limits | Carla, operations lead: EUR 1,000 per action. Finance approver: above that, up to EUR 10,000 |
| Informed at the end | The customer's coordinator by e-mail; a summary to `#ops-exceptions` in Slack |
| Demo shipment | `HF-SEA-10023`, Hamburg to Riga, consignee Baltic Timber, carrier Baltic Express Feeder (BXFL), three containers |

The demo shipment, as seeded in `services/sandbox-tms/seed/hanse.json` and used by the examples in `agents/sops`:

| Container | Declared (kg) | Weighbridge (kg) | Deviation |
|---|---|---|---|
| `BXFU8775537` | 6,400 | 6,930 | 8.28 % |
| `BXFU9651438` | 5,600 | 6,050 | 8.04 % |
| `BXFU9066937` | 6,200 | 6,720 | 8.39 % |
| Total | 18,200 | 19,700 | |

Each container is over its declared weight by more than 5 % and less than 10 %, so each earns a fee and none of the
corrections needs approval. Three fees are EUR 540, which is above the EUR 500 a workflow may post on one shipment
without approval: the third fee is the one a person approves. The container numbers have valid ISO 6346 check
digits.

The carrier agreement in the document set is with Nordic Lines (`NRDL`), a carrier that has no shipment in the
seeded dataset. The carrier of the demo shipment is Baltic Express Feeder, for which no agreement is in the set.
The address of Baltic Timber's coordinator is not written in any document here; it is the contact e-mail of
consignee `BALTIM` in the system of record.

## How it is used in the demo

**Before the demo.** The deployer applies Hanse's slice and reads `sources.json`. For the test environment it
uploads every file with `placement: seed` to the document prefix, connects the document source and the TMS tables
to the test Agent Context, puts the row filter `dataset = 'hanse'` on every table, and grants each persona the
tables and columns its `read` block allows. The prod Agent Context is created empty (`connectSources:
on-promotion`). `hf-ontology@11` (the core plus `extensions-v11.ttl`) is uploaded to the test graph. This is done
by the same pipeline a tenant uses, and is disclosed on stage.

**Stage 1, connectors.** Anna adds the S3 document source and uploads one new file,
`reweigh-fee-policy-v2.md`. It is the file marked `placement: live-upload`, which the deployer does not place.

**Stage 2, ontology.** The drafter turns the new document into an increment to Hanse's layer: a relationship from
`Container` and a rule on the core entity `ReweighFee`. Carla adds "once per container per shipment", which
version 2.0 of the policy does not say and section 7.3 of the procedure does, and approves. The result is
`hf-ontology@12`, uploaded to the test graph only. `ontology/expected-v12-increment.md` shows the expected draft
and the edit.

**Stage 3, context graph.** One question, two personas: "What applies when a carrier's declared container weight
differs from the booking for consignee Baltic Timber?"

| Persona | Sees | Does not see |
|---|---|---|
| `ops-lead` | The tolerance rule, the fee rule and the fee, and Baltic Timber's commercial terms from the `consignees` table (`payment_terms`, `credit_limit_minor`) | — |
| `junior-operator` | The tolerance rule, the fee rule and the fee | The two commercial columns. The trace lists them as withheld. The persona can still see that the columns exist, which is stated on stage |

The difference is enforced by the data layer, not by the prompt: the persona's role signs the query and the column
grants derived from `sources.json` decide what comes back.

**Stage 7, live run.** The workflow acts as `svc-ocean-import`, which reads no commercial column. The agents'
context pack is built from `hf-ontology@12`.

## Why the customer terms are not in the graph

`customer-terms-baltic-timber.md` is above Hanse's base sensitivity. The design (§6.7) does not connect such a
document to the context graph, because filtering documents per caller is not verified for IAM roles: once
ingested, the junior persona might retrieve it. It is therefore listed in `sources.json` with `placement:
withheld`, which the schema enforces for every `commercial` file, and it has no element in the ontology. What the
operations lead sees in stage 3 comes from the commercial columns of the system of record, where column-level
filtering is documented. If per-caller document filtering is verified later, the change is one field.

## What is not here

Bookings, container events and charges are not context data. They are mutable facts, read from the sandbox TMS
through a gateway tool in the step that needs them (design §6.7). Their seed data belongs to
`services/sandbox-tms`. Run inputs, such as an inbound manifest, are never added to this folder or to the graph.
