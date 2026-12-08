# ADR-0022: Primary Region eu-central-1 (Frankfurt)

- **Status:** Accepted (2026-12-07)
- **Horizon:** Long-term: per-tenant `data_region`, cells in several Regions.

## Context
German freight forwarders; Zauber states EU hosting [Claim]. Some new services (AWS Context, Assurance) are not in
eu-central-1.

## Decision
Deploy in eu-central-1; no critical dependency on services absent there; model inference via EU-scoped endpoints or
profiles, disclosed in the DPA.

## Alternatives considered
eu-west-1 (more new services, weaker "Germany" story).

## Consequences
+ Data residency fit.
− Later adoption of AWS Context/Assurance requires an eu-west-1 cell or Regional expansion.

## Requirements
- data residency expectations of German customers
- critical-path services available

## Risks
- new AI services arrive later in Frankfurt (AWS Context, Assurance)
- model availability differs by Region

## Reconsider when
- customers accept eu-west-1 for features only available there
- a required service is not planned for eu-central-1
