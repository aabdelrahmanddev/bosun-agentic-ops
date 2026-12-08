# Research notes: Zauber / gozauber.com (read 2026-12-07)

Tags: **[Claim]** company marketing · **[Reported]** third party quoting the founder · **Unknown** not stated anywhere read.

## Company

- Legal name **Zauber Technology GmbH**, Berlin (Almstadtstrasse 18, 10119). Founded **2024** [Claim, gozauber.com].
- Founder **Erik Muttersbach**, co-founder and former CTO of Forto (digital freight forwarder) [Claim]. Titles differ across pages (Founder / Founder & MD / Founder and CEO).
- Team page lists 14 people incl. a CTO (Otmane Sabir), 4 engineers, product, 3 "Deployments" (forward-deployed) staff [gozauber.com/team]. Headcount otherwise unknown.
- Backed by **P9** (early-stage fund) per the LinkedIn job post; amount/round unknown.
- Blog (/thoughts) is empty. Careers page on Notion was unreadable.

## Product (gozauber.com/product, /, /why-us, /security)

- **Pre-configured AI agents for sea and air freight forwarders**, "not a generic AI tool that you configure yourself" [Claim]. Runs inside the operator's **Outlook** inbox; connects to the **TMS (CargoWise One named)** and **rate management systems (RMS)**; SharePoint, OneDrive, Teams, Slack; carrier portals.
- Documented use cases: **rate request → quote** (lane, commodity, volumes, incoterms → RMS + contract rates → drafted quote); **file creation** (booking in CargoWise from email + attachments; unverifiable fields flagged, not guessed); **document extraction** (commercial invoice, packing list, MBL, arrival notice → TMS fields, low-confidence marked for review); **arrival notice** handling (ETA, milestone, trucker and consignee emails); **terminal ETA monitoring** with exceptions as work items; **dashboard** (sessions, hand-backs to operators, adoption by branch/user); follow-ups.
- Agents configured with **plain-language instructions** that take effect instantly; example "APAC Rate Request Agent" built as numbered steps from an SOP; AI-suggested improvements.
- **Human-in-the-loop**: "Automate what you're confident in and review what you're not"; operator confirms before file creation; "operator-first".
- Security claims: GDPR, "Made in Germany. Hosted in the EU.", multi-tenant, encrypted, access-controlled, every action logged. ISO 27001 status conflicts across pages (aligned / in progress / certified). EU AI Act badge "pending". SOC 2 not mentioned.
- Impact claims (no methodology): up to 88% time saved per task; 84% one-touch / ~90% low-touch bookings; 100% milestone automation; +10k daily sessions; +7pp spot-quote conversion; +12% GP per TEU.
- Named customer: **Hellmann Worldwide Logistics** (COO/CDO testimonial). Others: "Top 20 forwarders", "40+ country branches".

## Manifesto (gozauber.com/manifesto), paraphrased

1. Freight forwarders are the people who keep global trade moving ("unsung heroes of global trade").
2. AI should **amplify** forwarders' expertise, not replace it.
3. Vision: full visibility — every shipment tracked, every exception caught early, every operator with the information they need.
4. Mission: help forwarders **lead** AI adoption; take routine busywork off people so they focus on customers and exceptions.
5. Working style: build fast, iterate, "never let trade stall".
6. Founder letter: Forto modernised freight with software; AI can now handle the messy, unstructured reality of freight operations.

No measurable commitments, metrics or technical specifics are in the manifesto.

## Job post (LinkedIn 4494616395 → de.linkedin.com/jobs/view/product-engineer-at-zauber-4494616395)

- **Product Engineer**, Berlin (heading says Frankfurt — inconsistent), full time, in-office Mon–Wed.
- Responsibilities: talk to customers; full-stack features (LLM orchestration, agent workflows, structured data pipelines); production reliability, latency and **evaluation** of LLM agents; prototype → production.
- Stack named: **Node.js, TypeScript, React**, distributed systems and serverless, **MongoDB**, observability (**Datadog** preferred), LLMs, vector stores, embeddings, eval frameworks, structured output parsing.
- "Demand is not our bottleneck, execution is."

## Founder interview (The Loadstar, 13 Oct 2026, founder interview; sponsorship not labelled in text)

- AI value should be measured in **profitability** (waiting-time charges, demurrage & detention, carrier allocation), not only productivity.
- AI needs the **same operational actions as human employees via APIs or EDI**.
- Build in-house where strategic; buy standardised processes.

## Unknown (state explicitly in deliverables)

Cloud provider, model providers, hosting region details, SOC 2, data retention, on-prem option, CargoWise integration method (eAdaptor/API/EDI/RPA), pricing model, revenue, funding amount, engineering headcount, internal architecture.

## Sources

- https://gozauber.com/ , /product , /manifesto , /why-us , /security , /team , /thoughts
- https://de.linkedin.com/jobs/view/product-engineer-at-zauber-4494616395
- https://theloadstar.com/freight-forwarders-must-look-beyond-ai-productivity-gains/
