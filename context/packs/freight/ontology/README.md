> Synthetic data: every company, document and figure named in this pack is fictional and exists only for the Bosun demo.

# Freight forwarding pack: core ontology

`core.ttl` is the core ontology of the freight forwarding pack, version 0.1.0, in Turtle (RDFS, OWL and SKOS).
It covers one task, carrier manifest discrepancy handling, and is small on purpose.

| | |
|---|---|
| Namespace | `ont:` = `https://bosun.example/ontology/freight#` |
| Ontology IRI | `https://bosun.example/ontology/freight` |
| Pack version | 0.1.0, on the ontology (`owl:versionInfo`) and on every element (`ont:packVersion`) |
| Reviewed by | The pack's domain expert, as a whole |
| Design | `SYSTEM_DESIGN.md` §6.7 (how the ontology is versioned and uploaded) and §6.12 (core and extensions) |

## What the core contains

**Entities** (classes): `Shipment`, `Container`, `Consignee`, `Carrier`, `CarrierManifest`, `ContainerEvent`,
`WeighbridgeReading` (a `ContainerEvent`), `WeightDiscrepancy`, `Charge`, `ReweighFee` (a `Charge`),
`ExceptionRecord`, `ExceptionKind` (with three members), `Procedure`, `BusinessRule`, and `SourceReference` for
provenance.

**Relationships** (object properties): `belongsToShipment` / `hasContainer`, `hasConsignee`, `carriedBy`,
`manifestForShipment`, `issuedByCarrier`, `listsContainer`, `eventForContainer`, `discrepancyOnContainer`,
`evidencedBy`, `chargeForShipment`, `chargeForContainer`, `exceptionForShipment`, `recordsDiscrepancy`,
`hasExceptionKind`, `appliesTo`, `refines`, `definesRule`, `hasSource`.

**Attributes** (datatype properties): `shipmentReference`, `containerNumber`, `sealNumber`, `declaredWeightKg`,
`manifestWeightKg`, `measuredWeightKg`, `correctedWeightKg`, `deviationPercent`, `eventType`, `eventTime`,
`amountMinor`, `currency`, `chargeType`, `exceptionSummary`, `documentPath`, `documentVersion`.

**Business rules**: four individuals of `ont:BusinessRule` (table below). Each has a plain-language `ont:statement`,
machine-readable parameters, the tool fields it maps to and the document sections it came from.

**Glossary**: the entities carry the words a forwarder uses for them as `skos:altLabel` ("box", "cnee", "weigh
ticket"). Terms that are not entities (`GrossWeight`, `TareWeight`, `VerifiedGrossMass`, `Weighbridge`, `Reweigh`,
`Tolerance`, `BillOfLading`, `Coordinator`) are `skos:Concept`s in the scheme `ont:Glossary`.

Every element carries `rdfs:label`, `rdfs:comment` and `ont:packVersion`.

### Three weights, one base

A container has three weights, and the ontology keeps them apart because the rules do:

| Property | What it is | Where it is read |
|---|---|---|
| `ont:declaredWeightKg` | The weight declared on the booking. The base of every percentage | `tms___getShipment`, `containers[].declaredKg` |
| `ont:manifestWeightKg` | The weight the carrier states on its manifest. A claim, not evidence | The extracted manifest |
| `ont:measuredWeightKg` | A weighbridge reading. The only evidence for a correction or a fee | `tms___listContainerEvents`, events of type `WEIGHBRIDGE`, `measuredKg` |

Deviation is `abs(compared - declared) / declared * 100`, where the compared weight is the manifest weight or the
measured weight.

## Rules

| IRI | Statement, in short | Parameters | Tool fields | Source |
|---|---|---|---|---|
| `ont:WeightToleranceRule` | A deviation above 5 % is a discrepancy; exactly 5 % is within tolerance; both directions count | `tolerancePct: 5` | `tms___getShipment.result.containers[].declaredKg`, `tms___listContainerEvents.result.events[].measuredKg`, `tms___createException.kind` | Procedure §4.1 |
| `ont:Iso6346CheckDigit` | A container number must have a valid ISO 6346 check digit | `checkAlgorithm: "ISO6346-MOD11"` | `containerNo` of `tms___listContainerEvents`, `tms___correctWeight`, `tms___postCharge` | Procedure §3.2 |
| `ont:ReweighFeeRule` | EUR 180 per container when the measured weight deviates from the declared weight by more than 5 %, once per container per shipment | `thresholdPct: 5`, `feeAmountMinor: 18000`, `feeCurrency: "EUR"`, `feeChargeType: "REWEIGH_FEE"`, `oncePer: ["ont:Container", "ont:Shipment"]` | `tms___postCharge.amountMinor`, `.currency`, `.chargeType`, `.containerNo`, `.reference` | Procedure §7.1 and §7.3; fee schedule §3 |
| `ont:WeightCorrectionLimitRule` | A correction to a weighbridge reading needs no approval up to 10 % deviation; above 10 % the operations lead approves | `limitPct: 10` | `tms___correctWeight.declaredKg`, `.correctedKg` | Procedure §6.2; approval matrix §3.2 |

"Procedure" is `carrier-manifest-discrepancy-procedure.md`; the other documents are `fee-schedule-2026.md` and
`approval-matrix.md`. All are in `context/tenants/hanse/documents`, because Hanse Freight is the design partner
from whose procedures the pack was built.

**How parameters are encoded.** A parameter is a property that is a sub-property of `ont:ruleParameter`. The
`parameters` object of a rule in a context pack (`OntologyRuleSchema` in `libs/contracts`) has one key per such
property, named by the property's local name, as in the table. `ont:oncePer` is an RDF list of entities and becomes
an array of compact IRIs. Percentages and amounts are integers; an amount is in minor units of its currency.

**How comparisons read.** "More than" is strict: 5.0 % is not a discrepancy and earns no fee. "Up to 10 %" includes
10.0 %.

**How a rule links to a policy.** A policy language cannot name an ontology element (design §13.4). The link is
`ont:mapsToToolField`: the tool arguments a rule constrains. A policy on `tms___postCharge` records
`ont:ReweighFeeRule` as its provenance and constrains the fields listed there. `<tool>.<field>` is an argument;
`<tool>.result.<path>` is a field of the result.

## The core is locked

A tenant cannot change the core. Policies, workflow templates and evaluation suites of the pack refer only to core
elements, so that they keep working for every tenant, and a workflow names rules by core IRI
(`rules: [ont:WeightToleranceRule, ont:Iso6346CheckDigit]`). Concretely:

- No statement of `core.ttl` is removed or altered for a tenant, and no tenant file may define an element in the
  `ont:` namespace.
- The core changes only with a new pack version, which goes through test, the evaluation suites and a canary cohort
  like any release.
- The parameter values in the core are the pack's defaults. A tenant does not edit them in the ontology. Where a
  pack declares a parameter as tenant-settable, the value is set in the tenant overlay (design §6.12), and the
  pack's ceiling policies bound what any value can permit. Pack 0.1.0 declares no overlay parameters.

## How tenant extensions attach

A tenant's ontology is the core plus the tenant's extensions, registered under one name and version
(`hf-ontology@12`). Extensions live in the tenant's own namespace (Hanse: `hf:` =
`https://bosun.example/tenants/hanse/ontology#`) and in the tenant's own file, which declares
`owl:imports <https://bosun.example/ontology/freight>`. An extension may:

| An extension may | Example (`context/tenants/hanse/ontology`) |
|---|---|
| Add a class of its own, or a subclass of a core class | `hf:CustomerTier`, `hf:SlackChannel` |
| Add a property whose domain or range is a core class | `hf:customerTier` from `ont:Consignee`; `hf:announcedIn` from `ont:ExceptionRecord` |
| Add individuals of core classes | `hf:NordicLines` a `ont:Carrier`; `hf:ManifestDiscrepancyProcedure` a `ont:Procedure` |
| Link its documents to the core rules they state | `hf:ManifestDiscrepancyProcedure ont:definesRule ont:ReweighFeeRule` |
| Restate a core rule from its own document | A rule in `hf:` with `ont:refines ont:ReweighFeeRule` |
| Add synonyms to a core element | `ont:ReweighFee skos:altLabel "Verwiegegebühr"@de` |

Adding a label is the only statement a tenant may make with a core IRI as its subject.

**Refinements.** A rule with `ont:refines` gives the tenant's own source sentence and approver for a core rule. It
does not replace the core rule, and workflows keep citing the core IRI. If it states a parameter, the value must
equal the core's; a different value, or a parameter the core has and the refinement lacks, is shown in the review as
a difference from the core. Changing an amount is an overlay change, not an ontology edit.

**Review and provenance.** Every extension element carries `ont:hasSource` (document, section and, where one
sentence is the source, the sentence), `ont:reviewedBy` and `ont:reviewedOn`. Only approved elements are in a
version. An approved version is immutable; a change is a new version, uploaded to the tenant's test graph first
(design §6.7).

## Checking the file

The Turtle must parse, every `ont:` IRI that is used must be defined, and every element must carry a label, a
comment and the pack version.

State on 2026-12-13: `core.ttl` has **not** been validated with a standard Turtle parser. No Turtle parser is a
dependency of this repository and `rdflib` is not installed on the build machine. The file was checked with a
purpose-written Turtle 1.1 tokenizer and recursive-descent parser (directives, predicate-object lists, blank-node
property lists, collections, literals with language tag or datatype, undeclared prefixes), which was first shown to
reject five kinds of broken input. On the parsed triples it was checked that every `ont:` IRI in use is defined,
that every element has `rdfs:label`, `rdfs:comment` and `ont:packVersion "0.1.0"`, that the four rules carry the
agreed parameter values, that every source reference names an existing document and section, and that every tool
field named by `ont:mapsToToolField` exists in the tool schemas. That checker is not part of the repository.

Before the ontology is uploaded to a graph for the first time, parse it once with a standard parser, for example
`python3 -c "import rdflib; print(len(rdflib.Graph().parse('core.ttl')))"`, and put that check into the pipeline
that builds the context pack.
