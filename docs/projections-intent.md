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

| Function | Phase | Purpose |
| --- | --- | --- |
| `planDigest(plan)` | — | Canonical SHA-256 (sorted object keys, ordered arrays) over the exact intent content a signer would approve. Key-order independent, content-change sensitive. |
| `discoverCandidates({history, definitions, limit})` | Discover | Bounded history window (20 rounds) and candidate projections; deduplicated, sorted, capped at 3 (`MAX_CANDIDATES`, aligned with `parseProjectionIds`, #364). Oversized inputs are reported as `partial`, never silently expanded. Nothing is auto-selected. |
| `buildIntentPlan({objective, projectionId, base, head, target, invariantScope, knownUnknowns})` | Plan | Expected changes and invariant scope over the documented `graph/v0` (or `dag/v0`, `architecture/v0`) extraction schema. Fail-closed: executable content in the objective, unknown/duplicate invariants, malformed SHAs or an incomplete target all yield `invalid-plan` with reasons, never a partially built plan. |
| `grillIntent({plan, approval, currentDigest, pr, repo, artifactUrl, now})` | Grill | Explicit owner approval bound to the exact plan digest, with a disclosed known-unknowns list. A plan rewritten after approval is `digest-mismatch` + `stale` and can never be silently re-approved (no auto-rewrite). On success it returns bounded work-order evidence and, when `pr`/`repo` are supplied, a COMPACT versioned Issue Artifact plan (`planIssueArtifact`, #415) — a plan, never a publication. |
| `checkInvariantScope(plannedTarget, built, invariantScope)` | Implement | Exhaustive negative-rule check: every declared invariant entity must still exist with the same kind in the built graph. Unlike `compareTopology` (capped at 20 changes for display), this scan can never hide a violation beyond the cap. |
| `compareIntent({current, planned, built})` | Implement | `currentVsPlanned` is the required delta (informational); `plannedVsBuilt` plus the invariant scope is the verdict. Any unparseable or incomplete graph yields `incomplete` — never a false clear. |
| `reviewIntent({planDigest, observedDigest, base, head, trustedRules})` | Review | The exact approved plan digest plus the base/head binding and recorded trusted rules. Fail-closed. Advisory only: `mergeAuthority: "external"` — merging stays with the human/CI path exactly as before. |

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

| Fixture | Scenario | Expected verdicts |
| --- | --- | --- |
| `approved-intent.json` | Human-approved objective, invariant scope and disclosed known unknowns; built graph matches the approved target. | grill `approved`, implement `match`, review `approved`. |
| `unexpected-structural-change.json` | Built graph adds an unplanned entity and removes an approved relationship. | implement `deviation` with the exact change list; invariants preserved. |
| `semantic-blindspot.json` | Built graph is topologically identical but semantics were rewritten after approval. | implement `match` (documented blind spot); blind spots declared in the plan and verdict. |
| `negative-rule.json` | Built graph removes an entity declared in the invariant scope. | invariants `violated` (exhaustive), implement `deviation`. |
| `stale-plan.json` | Plan rewritten after approval (extra entity + relationship). | grill `digest-mismatch` + `stale`, review `blocked`. |

Fixtures carry input plus `expect` blocks; `runner/test/issue-416.test.mjs` replays
the full pipeline per fixture and asserts every expectation. Digests are always
computed at runtime, never hardcoded.

## Future extensions (out of scope for #416)

- **Live phase wiring:** connect `discoverCandidates` to real round history from
  `state.json` and drive Grill from the phase prompt, once the runner gains a
  dedicated adapter (tracked in `docs/projections-runner.md` → Next steps).
- **Signing integration:** bind `planDigest` into the signed architecture contract
  flow (`architecture.mjs`, #424/#425/#427) so the contract carries the approved
  intent digest alongside the draft digest.
- **Live human sign-off:** a real owner approval captured in an isolated
  authenticated environment (never inside this pure module).
- **Approved planned extraction and cache provenance:** native planned extraction
  with revision/definition-bound provenance, per the runner roadmap.