# Vocabulary exception review — 2026-12-12

**Decision:** Retain the same 22 exceptions for ten days, until the check begins
failing again on **2026-12-22** (UTC). No scope has been added to the allowlist.
Do not interpret this review as a methodology-version upgrade or full conformance.

## Evidence

- Rechecked Studio main at `ae762b9ec26d4d206cfd1780be5a0323067407aa`.
- Studio still declares Methodology **3.1.0**; the compared vocabulary is the
  checked-in Methodology **3.3.0** artifact, with its existing integrity pin.
- `vitest run tests/vocabulary-drift.test.ts` found 22 current discrepancies,
  22 matching exceptions, zero new discrepancies and zero resolved exceptions.
  Baseline: 23 of 24 tests passed; the expiry assertion alone failed because
  the common review date was 2026-11-30.
- The same expiry assertion is present in the
  [Studio PR 785 CI log](https://github.com/transitrix/transitrix-studio/actions/runs/48748940844/job/149859545657)
  and the
  [Studio PR 787 CI log](https://github.com/transitrix/transitrix-studio/actions/runs/48748982269/job/149859683502).
  This does not account for any other PR check, including the separate VSIX build failure.

## Disposition

| Items | Decision and next evidence |
| --- | --- |
| 1 version mismatch | Keep the supported version and pinned artifact unchanged; review coverage before changing either. |
| 10 block-registry entries | Review missing NEED, METRIC, RISK, RELEASE and legacy INFORMATION_ENTITY, and extra HAZARD, RISK_CONTROL, REL, MILESTONE and VERIFICATION against supported model references. Do not remove accepted names or claim registration proves full validation. |
| 1 assertion status | Preserve the existing `pending_owner` behavior pending a compatible migration decision. |
| 2 requirement fields | Evaluate shared runtime bindings for origin and severity first. They should be consumed by the product, not test-only mirrors. |
| 8 other unbound inventories | Rule severity, three relation attributes, two candidate fields, relation types and rule codes stay open. Validate real consumer contracts before binding them; candidate intake is not canon admission. |

The [prior review](vocabulary-review-2026-11-16.md) records each individual key
and its resolution condition. At the next review, rerun the comparison, remove
any resolved keys and record evidence before considering any further renewal.
Do not disable the expiry, new-drift, stale-exception or artifact-integrity
checks to green a dependency PR.
