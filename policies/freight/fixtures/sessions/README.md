# Recorded sessions for replay: synthetic

Every file in this folder is **synthetic**. It was written by hand and is marked `"synthetic": true`. No file here
was recorded from a gateway, and every shipment, container, company and address in them is fictional.

`session-0006` and `session-0007` are runs on the demo shipment `HF-SEA-10023` and use its three containers and
their declared and weighbridge weights as seeded in `services/sandbox-tms/seed/hanse.json` (`BXFU8775537`
6,400 / 6,930 kg, `BXFU9651438` 5,600 / 6,050 kg, `BXFU9066937` 6,200 / 6,720 kg). The other five use shipment
references that the seed does not contain (`HF-SEA-10001` to `HF-SEA-10005`), so that they cannot contradict it.

They stand in for recorded gateway calls until real ones exist. The design (`SYSTEM_DESIGN.md` §6.6, stage 3
"Replay") replays policies against calls recorded by the gateway of the pack studio tenant; that needs a deployed
gateway, which this repository does not have yet (`docs/BLOCKED.md` B-01, B-02). When real recordings exist they
replace these files and keep the same format.

## Format

One file is one policy session, which is one run. `calls` are in the order the gateway received them.

| Field | Meaning |
|---|---|
| `at` | When the gateway received the call (ISO 8601, UTC) |
| `lane` | The lane of the caller's token: `agent`, `step` or `approved` |
| `tool` | The gateway tool, `<target>___<tool>` |
| `input` | The tool arguments. Money is integer minor units |
| `respondedAt` | When the tool answered successfully. Absent when the call was denied or failed |

The format is `RecordedSessionSchema` in `@bosun/policy-kit`.

## What the seven sessions are for

Six pass under the EUR 500 per run variant (`variant_run_fee_limit_50000`); `session-0007` is denied at its fourth
call, the third fee, which would take the run to EUR 540. `session-0004` lowers a declared weight on the step lane,
so it is the one session that the custom example "A weight correction that lowers the declared weight needs
approval" would stop. `policies/test/replay.test.ts` asserts both.

A replay decides each call as the policy set under test would have. If that set denies a call, the call's recorded
response is not counted: under that set the tool would never have run.
