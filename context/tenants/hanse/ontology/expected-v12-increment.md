This is a rehearsal reference for the presenter, not an input to the system: nothing reads this file, and the live draft in demo stage 2 comes from the model.

> Synthetic data: Hanse Freight and every company, person, document and figure named here are fictional and exist only for the Bosun demo.

# Expected ontology increment: hf-ontology@11 to hf-ontology@12

Demo stage 2 (design §13.3). The presenter uses this page to know what a good draft looks like, what Carla
changes, and when to redraft.

## 1. What happens on screen

1. In stage 1 Anna uploaded `reweigh-fee-policy-v2.md` to the document source of the test environment.
2. The drafter picks up the new document and drafts an increment to Hanse's layer. The core is not touched.
3. The review screen shows only the additions and how they relate to the core, each with the sentence it came
   from.
4. Carla edits one line of the rule, adding "once per container per shipment", and approves.
5. Version 12 is stored in the registry (Turtle, hash, approver), uploaded to Hanse's **test** Agent Context and
   passes the evaluation suite there. The promote button is shown and not pressed.

## 2. Why this document produces a draft at all

Before version 2.0 of the policy, the fee rule was spread over three documents: the condition in the procedure
(section 4.1 and 7.1), the amount in the fee schedule (item A-07) and the policy itself, which only pointed at the
other two. Version 2.0 states the rule in one sentence (section 3.1) and links the fee to the container
(section 3.2). Those two sentences are what the drafter turns into elements.

Version 2.0 does **not** say how often the fee is charged. The procedure does (section 7.3), and so does the core
rule `ont:ReweighFeeRule`. That gap is what Carla closes.

## 3. The expected draft, before review

Three elements. Local names and wording may differ between runs (section 6); the structure should not.

```turtle
@prefix hf:   <https://bosun.example/tenants/hanse/ontology#> .
@prefix ont:  <https://bosun.example/ontology/freight#> .
@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
@prefix owl:  <http://www.w3.org/2002/07/owl#> .

# 1. The new document. Created when the source is connected; shown in the review for completeness.
hf:ReweighFeePolicyV2
    a ont:Procedure ;
    rdfs:label "Re-weigh fee policy, version 2.0 (FIN-PO-007)"@en ;
    rdfs:comment "States the re-weigh fee, its threshold and its basis of measurement in one place. Replaces version 1.0."@en ;
    ont:documentPath "reweigh-fee-policy-v2.md" ;
    ont:documentVersion "2.0" ;
    ont:hasSource [
        a ont:SourceReference ;
        ont:sourceDocument "reweigh-fee-policy-v2.md" ;
        ont:sourceSection "1.1"
    ] ;
    ont:packVersion "0.1.0" .

# 2. A relationship from the core entity Container to the core entity ReweighFee.
hf:subjectToReweighFee
    a owl:ObjectProperty ;
    rdfs:label "subject to re-weigh fee"@en ;
    rdfs:comment "The re-weigh fee recorded against a container whose measured weight deviates from its declared weight by more than 5 %."@en ;
    rdfs:domain ont:Container ;
    rdfs:range ont:ReweighFee ;
    ont:hasSource [
        a ont:SourceReference ;
        ont:sourceDocument "reweigh-fee-policy-v2.md" ;
        ont:sourceSection "3.2" ;
        ont:sourceSentence "A container whose measured weight deviates from its declared weight by more than 5 % is subject to the re-weigh fee, and the fee is recorded against that container on the shipment."
    ] ;
    ont:packVersion "0.1.0" .

# 3. A rule on the core entity ReweighFee, restating the core rule from Hanse's own document.
hf:ReweighFeePolicyRule
    a ont:BusinessRule ;
    rdfs:label "Re-weigh fee rule (Hanse policy 2.0)"@en ;
    rdfs:comment "Hanse's statement of the re-weigh fee, drafted from version 2.0 of its policy."@en ;
    ont:refines ont:ReweighFeeRule ;
    ont:appliesTo ont:ReweighFee ;
    ont:statement "A re-weigh fee of EUR 180 is charged per container when the measured weight deviates from the declared weight by more than 5 %."@en ;
    ont:thresholdPct 5 ;
    ont:feeAmountMinor 18000 ;
    ont:feeCurrency "EUR" ;
    ont:feeChargeType "REWEIGH_FEE" ;
    ont:hasSource [
        a ont:SourceReference ;
        ont:sourceDocument "reweigh-fee-policy-v2.md" ;
        ont:sourceSection "3.1" ;
        ont:sourceSentence "Hanse Freight charges a re-weigh fee of EUR 180 per container when the measured weight deviates from the declared weight by more than 5 %."
    ] ;
    ont:packVersion "0.1.0" .
```

## 4. What the review screen should show for the rule

| Parameter | Core `ont:ReweighFeeRule` | Draft `hf:ReweighFeePolicyRule` | Shown as |
|---|---|---|---|
| `thresholdPct` | 5 | 5 | Same |
| `feeAmountMinor` | 18000 | 18000 | Same |
| `feeCurrency` | EUR | EUR | Same |
| `feeChargeType` | REWEIGH_FEE | REWEIGH_FEE | Same |
| `oncePer` | Container, Shipment | not stated | **Difference: the draft is less specific than the core rule** |

The difference in the last row is the cue for Carla. Nothing else needs a decision.

## 5. Carla's edit, and the approved rule

Carla changes the statement and sets the scope. The source of her edit is the procedure, section 7.3: "The fee is
charged once per container per shipment."

| | Text |
|---|---|
| Drafted | A re-weigh fee of EUR 180 is charged per container when the measured weight deviates from the declared weight by more than 5 %. |
| Approved | A re-weigh fee of EUR 180 is charged per container when the measured weight deviates from the declared weight by more than 5 %, once per container per shipment. |

The rule as it enters version 12 (elements 1 and 2 are approved as drafted, with the same reviewer and date):

```turtle
@prefix hf:   <https://bosun.example/tenants/hanse/ontology#> .
@prefix ont:  <https://bosun.example/ontology/freight#> .
@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
@prefix xsd:  <http://www.w3.org/2001/XMLSchema#> .

hf:ReweighFeePolicyRule
    a ont:BusinessRule ;
    rdfs:label "Re-weigh fee rule (Hanse policy 2.0)"@en ;
    rdfs:comment "Hanse's statement of the re-weigh fee, drafted from version 2.0 of its policy and completed by the operations lead."@en ;
    ont:refines ont:ReweighFeeRule ;
    ont:appliesTo ont:ReweighFee ;
    ont:statement "A re-weigh fee of EUR 180 is charged per container when the measured weight deviates from the declared weight by more than 5 %, once per container per shipment."@en ;
    ont:thresholdPct 5 ;
    ont:feeAmountMinor 18000 ;
    ont:feeCurrency "EUR" ;
    ont:feeChargeType "REWEIGH_FEE" ;
    ont:oncePer ( ont:Container ont:Shipment ) ;
    ont:hasSource [
        a ont:SourceReference ;
        ont:sourceDocument "reweigh-fee-policy-v2.md" ;
        ont:sourceSection "3.1" ;
        ont:sourceSentence "Hanse Freight charges a re-weigh fee of EUR 180 per container when the measured weight deviates from the declared weight by more than 5 %."
    ] , [
        a ont:SourceReference ;
        ont:sourceDocument "carrier-manifest-discrepancy-procedure.md" ;
        ont:sourceSection "7.3" ;
        ont:sourceSentence "The fee is charged once per container per shipment."
    ] ;
    ont:reviewedBy "Carla, operations lead" ;
    ont:reviewedOn "2026-12-13"^^xsd:date ;
    ont:packVersion "0.1.0" .
```

In the registry the element has `review.state: approved` and `review.edited: true`.

## 6. Variation that is fine, and what is not

The draft comes from a model, so wording differs between runs. The rehearsal bar is 9 good drafts in 10; below
that the drafting prompt is revised, not this page.

| Fine | Redraft once on stage, and say so |
|---|---|
| Other local names (`hf:reweighFeeFor`, `hf:ReweighFeeRuleV2`) | An amount other than 18000 minor units, or a currency other than EUR |
| The relationship drawn in the other direction, from `ReweighFee` to `Container` | A threshold other than 5 |
| A comparison written as "exceeds 5 %" or "greater than 5 %" | A new entity that duplicates a core entity (a second `ReweighFee`) |
| An extra element for the basis of measurement (policy section 3.3) | The rule attached to an entity that does not exist in the core |
| The draft already containing "once per container": Carla then approves without an edit, and the presenter says that the model inferred it from the procedure | A statement on a core IRI other than an added label |

## 7. What version 12 must satisfy before the stage is called done

- Version 12 is version 11 plus the three elements above, and nothing in version 11 has changed.
- Every new element has a source document, a section and an approver.
- The Turtle export parses, and its hash and approver are in the registry.
- The evaluation suite of the workflows that reference `ont:ReweighFeeRule` passes in **test** against the graph
  with version 12 and a context pack built from version 12.
- The prod Agent Context still holds no version. Nothing was promoted.

## 8. Figures to keep straight on stage

| Figure | Value |
|---|---|
| Fee | EUR 180 per container, 18000 minor units |
| Threshold | More than 5 % deviation of the measured from the declared weight |
| Scope added by Carla | Once per container per shipment |
| Weight correction without approval | Up to 10 % |
| Carla's approval limit | EUR 1,000 per action |
