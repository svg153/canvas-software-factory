# Projections go/no-go decision record (#364)

Status: **GO for the opt-in advisory layer** (default off, merged in #411 and extended by #364).
**NOT** a merge authority, NOT a mandatory status check, NOT a replacement for tests or code review.

## What was decided

- The deterministic comparison layer (`runner/lib/projections.mjs`) stays **off by default** and only
  runs in the review phase when `SF_PROJECTIONS_ENABLED=1` and the round is not a dry run. Disabled or
  unavailable ⇒ pipeline behavior is unchanged and availability is reported explicitly, never as a
  false clear.
- Evidence is **advisory**: injected into review work orders as status only (bounded to 3 PRs), plus a
  bounded JSON artifact written by the dry-run harness. No merge authority, no new required check,
  no additional LLM calls, no extra token spend.
- `incomplete` evidence (provider absent, malformed document, timeout, stale head) exits with code 3
  and can never be read as "clear".

## Overhead and coverage measurement (one real PR, 2026-12-12)

Harness: `node tools/projections-dry-run.mjs --repo svg153/canvas-software-factory --pr 438 --ids factory-ci`
against the real, already merged PR #438, with pinned Projections CLI 0.4.0 installed locally.

| Measurement | Result |
| --- | --- |
| Baseline metadata read (`gh api .../pulls/438`) | ~0.4 s |
| Dry run with Projections enabled (version probe + git check + compare + revalidation) | ~10.6 s wall time |
| Result for PR #438 | `no-structural-change` (3 entities before/after, 0 changes), exit 0 |
| Stub mode (offline fixture) | <0.1 s, fully deterministic, used in CI tests |

Interpretation:

- **Overhead**: bounded and opt-in. A review-phase run adds seconds per projection on top of the
  review work order, not per token spend: zero LLM calls are added. The comparison window is clamped
  (`clampTimeoutMs`: 1 s–150 s, default 25 s) and the artifact is bounded (~1 MB).
- **Coverage**: structural only (entities/relationships of projections). It detected nothing for
  PR #438 because that PR was a canvas runtime change with no workflow-structure delta — expected.
  Known blind spot: logic-only changes inside unchanged workflow files (tracked as a known limitation
  alongside the #420 lab); it complements, never replaces, review.
- **Reproducibility**: results are SHA-bound (base/head pinned, revalidated after extraction) so the
  same revisions always yield the same comparison; the fixture-based stub mode is fully deterministic
  and covered by `runner/test/issue-364.test.mjs`.

## Go/no-go conclusion

- **GO** — keep the layer as an opt-in advisory evidence source; the deterministic guarantees
  (explicit unavailable, timeout/stale/malformed ≠ clear, dedupe, bounded PRs/IDs/sample, no trust,
  no install) are met and tested.
- **NO-GO for gating** — do not wire it as a required check or merge gate until the benchmark corpus
  (#419) demonstrates meaningful historical positive/negative cases beyond synthetic fixtures.

## Custom-projection follow-up

Custom projection packs are out of scope for the base layer and remain tracked as future extensions:
#365 (custom packs, enforce rules, exception policy), #417 (pack distribution via sf-install),
#414 (Canvas viewer), #415 (artifact lifecycle), #416 (Discover/Plan/Grill), #418 (MCP vs cache
benchmark), #419 (benchmark corpus), #421 (upstream drafts). Re-evaluate this record after those
pilots land.

## Constraints honored

No new LLM calls. No mandatory check. No auto-merge. No downloads or installs of the Projections CLI
by the harness; `--trust` is never requested. Raw extraction payloads are never embedded in the
artifact (only normalized, bounded summaries plus definition digests when observable).