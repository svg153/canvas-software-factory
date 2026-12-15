# Approved structural intent: Discover → Plan → Grill → Implement → Review (#416)

This document describes the phase-level integration of approved structural intent in
the Software Factory projections pipeline. It is the last issue of the projections
chain (#364, #365, #414, #415 already delivered) and deliberately introduces **no
second orchestrator**: the signed architecture contract (`runner/lib/architecture.mjs`)
remains the single orchestrator and the only merge-adjacent gate. This module adds
the per-phase checks so the SAME approved intent is discovered, planned, grilled,
compared and reviewed end to end.

Everything lives in one pure module — `runner/lib/projection-intent.mjs` — with no
network, CLI, DOM, filesystem or scheduler access. Every function returns a plan or a
verdict that a human (or an explicitly authorized caller) must act on; nothing here
signs, merges, deletes or rewrites anything by itself.

## Public API

| Function                                                                                        | Phase     | Purpose                                                                                                                                                                                                                                                                                                                                                                                                        |
| ----------------------------------------------------------------------------------------------- | --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `planDigest(plan)`                                                                              | —         | Canonical SHA-256 (sorted object keys, ordered arrays) over the exact intent content a signer would approve. Key-order independent, content-change sensitive.                                                                                                                                                                                                                                                  |
| `discoverCandidates({history, definitions, limit})`                                             | Discover  | Bounded history window (20 rounds) and candidate projections; deduplicated, sorted, capped at 3 (`MAX_CANDIDATES`, aligned with `parseProjectionIds`, #364). Oversized inputs are reported as `partial`, never silently expanded. Nothing is auto-selected.                                                                                                                                                    |
| `buildIntentPlan({objective, projectionId, base, head, target, invariantScope, knownUnknowns})` | Plan      | Expected changes and invariant scope over the documented `graph/v0` (or `dag/v0`, `architecture/v0`) extraction schema. Fail-closed: executable content in the objective, unknown/duplicate invariants, malformed SHAs or an incomplete target all yield `invalid-plan` with reasons, never a partially built plan.                                                                                            |
| `grillIntent({plan, approval, currentDigest, pr, repo, artifactUrl, now})`                      | Grill     | Explicit owner approval bound to the exact plan digest, with a disclosed known-unknowns list. A plan rewritten after approval is `digest-mismatch` + `stale` and can never be silently re-approved (no auto-rewrite). On success it returns bounded work-order evidence and, when `pr`/`repo` are supplied, a COMPACT versioned Issue Artifact plan (`planIssueArtifact`, #415) — a plan, never a publication. |
| `checkInvariantScope(plannedTarget, built, invariantScope)`                                     | Implement | Exhaustive negative-rule check: every declared invariant entity must still exist with the same kind in the built graph. Unlike `compareTopology` (capped at 20 changes for display), this scan can never hide a violation beyond the cap.                                                                                                                                                                      |
| `compareIntent({current, planned, built})`                                                      | Implement | `currentVsPlanned` is the required delta (informational); `plannedVsBuilt` plus the invariant scope is the verdict. Any unparseable or incomplete graph yields `incomplete` — never a false clear.                                                                                                                                                                                                             |
| `reviewIntent({planDigest, observedDigest, base, head, trustedRules})`                          | Review    | The exact approved plan digest plus the base/head binding and recorded trusted rules. Fail-closed. Advisory only: `mergeAuthority: "external"` — merging stays with the human/CI path exactly as before.                                                                                                                                                                                                       |

## Safety model

- **Discover is bounded.** History windows and candidate lists are capped; a human
  still selects at most 3 projection IDs. Candidates are advisory.
- **Plan declares its blind spots.** Structural comparison cannot see semantic-only
  changes (labels, descriptions, business logic), and expected-change detection
  depends on the extraction schema coverage declared by the projection definition.
  Both are returned with every verdict.
- **Grill never auto-rewrites.** Approval must name an actor and timestamp and bind
  the exact 64-hex plan digest. Any content change produces a new digest,
  invalidates the approval and requires a fresh explicit owner approval.
- **Evidence stays compact.** Work-order evidence is a bounded record; the optional
  Issue Artifact is a versioned compact plan (`projections-evidence-pr-<pr>-v<ts>.md`),
  never raw HTML bytes and never a silent publication.
- **Review preserves merge authority.** Specs, functional tests, work orders and
  merge authority are exercised outside this module and are not replaced or cleared
  by any verdict here.

## Public fixtures (no LLM required)

Under `.github/projections/intent-fixtures/`:

| Fixture                             | Scenario                                                                                                         | Expected verdicts                                                                        |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `approved-intent.json`              | Human-approved objective, invariant scope and disclosed known unknowns; built graph matches the approved target. | grill `approved`, implement `match`, review `approved`.                                  |
| `unexpected-structural-change.json` | Built graph adds an unplanned entity and removes an approved relationship.                                       | implement `deviation` with the exact change list; invariants preserved.                  |
| `semantic-blindspot.json`           | Built graph is topologically identical but semantics were rewritten after approval.                              | implement `match` (documented blind spot); blind spots declared in the plan and verdict. |
| `negative-rule.json`                | Built graph removes an entity declared in the invariant scope.                                                   | invariants `violated` (exhaustive), implement `deviation`.                               |
| `stale-plan.json`                   | Plan rewritten after approval (extra entity + relationship).                                                     | grill `digest-mismatch` + `stale`, review `blocked`.                                     |

Fixtures carry input plus `expect` blocks; `runner/test/issue-416.test.mjs` replays
the full pipeline per fixture and asserts every expectation. Digests are always
computed at runtime, never hardcoded.

## Future extensions (out of scope for #416)

- **Live phase wiring:** delivered in #453. `discoverIntentCandidates` derives
  bounded advisory candidates from the real `state.projections` round history
  (source `state.json:projections`, never auto-selected), and the phase prompts
  carry the approved intent through Discover (`discoveryIntentNote`), Grill
  (`--intent-digest` sealing instruction) and Review (revision distinctions).
- **Signing integration:** delivered in #453. The signed architecture contract
  accepts an optional `intentDigest` field (`sf.mjs architecture prepare
--intent-digest <planDigest>`); contracts signed before #453 keep verifying
  because the field is absent-optional. The runner still never derives or signs
  an intent approval on its own — owner approval stays external.
- **Revision distinctions:** delivered in #453. `reviewArchitecture` now reports
  a `revisions` block distinguishing the contract base/HEAD, the CI-tested
  integration commit (`merge_commit_sha`) and its first parent, plus
  per-definition/per-extraction digests and expected vs observed comparisons
  (`revisionDistinctions`, advisory only).
- **Live human sign-off:** a real owner approval captured in an isolated
  authenticated environment (never inside this pure module).
- **Approved planned extraction and cache provenance:** native planned extraction
  with revision/definition-bound provenance, per the runner roadmap.

## Intent proposal / seal / recompute flow (deadlock fix, #457)

Sealing an intent-bound contract used to deadlock: the caller had to supply a
`planDigest` for a plan nothing had persisted yet. The flow is now explicit:

1. **Propose** — `sf.mjs architecture intent --objective <text> [--head <sha>]`
   builds the plan from the validated state (projection ID, base SHA, repo,
   bounded target read), requires `buildIntentPlan` to report `planned`, and
   persists `intent.json` (`sf-architecture-intent/v1`, mode 0600, create-only)
   together with the recomputed `planDigest`.
2. **Approve** — the owner reviews the proposal and signs the unsigned contract
   externally (unchanged; no second approval mechanism).
3. **Seal** — `sf.mjs architecture prepare [--intent-plan <path>]
[--intent-digest <digest>]` binds the contract to the digest _recomputed from
   the persisted plan_, not to a caller-supplied value. A bare digest with no
   persisted plan is rejected (`persisted intent plan`), and an
   `--intent-plan` whose recomputed digest differs from the persisted proposal
   is rejected instead of silently replacing it. Omitting both seals against the
   persisted proposal automatically.
4. **Recompute at verification** — `architecture status` and `architecture
review` revalidate the persisted plan and recompute its digest; a mismatch
   with the sealed `intentDigest` (e.g. post-signature tampering) blocks the
   gate and reports `inputs-changed`. Legacy contracts without `intentDigest`
   keep verifying unchanged.
