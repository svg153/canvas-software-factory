# Architecture-review benchmark corpus (#419)

Deterministic, public fixture suite for comparing architecture-review tools.
Built as the evidence corpus gating the projections go/no-go decision
(`docs/projections-go-no-go.md`) and the follow-up comparison of third-party
architecture tools.

Zero-cost by default: only `node` and `git`. No network access, no LLM calls,
no third-party app access to private code. Every number in the evidence
manifest comes from a real measurement executed on the fixture corpus or is a
checked-in ground-truth value; nothing is estimated or invented.

## Quick start

```sh
node experiments/architecture-benchmark/demo.mjs              # compact results table
node experiments/architecture-benchmark/run.mjs               # verify + write evidence manifest
node experiments/architecture-benchmark/run.mjs --write-ground-truth   # after an intentional fixture change
```

`run.mjs` rebuilds the corpus in a scratch directory, re-verifies every commit
SHA and record against `ground-truth.json` (fail-closed on mismatch), runs the
deterministic verdict checks, and writes
`artifacts/architecture-benchmark/evidence-manifest.json`.

## Design axes (#419)

- **Declared vs inferred architecture.** `declared-architecture.json` is the
  declared model; the fixture analyzers infer the actual structure from the
  committed files. Findings are directional and never collapsed into a score:
  `claimed-*` = the declaration asserts something absent from reality
  (misleading diagram); `undeclared-*` = reality has something the declaration
  omits (architecture drift).
- **Specialized vs broad tools.** The deterministic analyzers here are
  specialized (workflow jobs/edges, dependency diff, module graph). Broad
  model-inference tools (PR Lens) are cataloged separately with measured-token
  policy; narrow dependency tools (action-dependency-diff) are cataloged as
  specialized scope.

## Fixture categories and ground truth

10 commits (`c0`–`c9`) with fixed fixture identity and commit dates, so every
revision SHA is reproducible across machines. `ground-truth.json` records the
expected SHAs and the deterministic analyzer output per record.

| Record | Category | What it proves |
| --- | --- | --- |
| workflow-job-addition | workflow-structure | review job + edge detected (known positive) |
| workflow-job-removal | workflow-structure | removal detected, no false additions |
| dependency-edge-addition | dependency-graph | `test->build` edge, zero job changes |
| dependency-cycle | dependency-graph | cycle detected after change, none before |
| schema-change | code-only | structural blind spot (known negative, scoped) |
| pure-refactor | code-only | rename produces zero structural change / zero false positives |
| business-logic-only-bug | code-only | known blind spot: flipped tax sign invisible to structure |
| architecture-drift | declared-vs-actual | stale diagram reports `undeclared-*` findings |
| misleading-diagram | declared-vs-actual | bogus diagram reports `claimed-*` findings |
| ui-screenshot-evidence | ui-evidence | durable screenshot pointer (below), never fabricated imagery |

False positives/negatives are reported per record via `checkRecord` verdicts;
they are never aggregated into a single score because the compared tools do
not share a scope. Reviewer time and quality are only meaningful from a
controlled study (future extension); token usage is only reported when
actually measured.

## Tools catalog

`tools-catalog.json` pins versions and licenses verified read-only via
`gh api` on 2026-12-12. Projections CLI (0.4.0, digest-pinned) and the
baseline code diff run here/in the structural-review-lab workflow. Archify PR
Action (v0.3.2, MIT), PR Lens (v0.15.0, MIT), ArchiLens (v0.19.1, license
NOASSERTION — must be resolved before any run) and action-dependency-diff
(v1.7.1, MIT) are `not-run`: they need action context, model calls, or a
license review, and are deferred to the public pilot on identical corpus
revisions. Re-verify pins before the pilot; never silently upgrade.

## UI screenshot evidence

Durable screenshots come from the offline Chromium pipeline of the
structural-review-lab (`.github/workflows/structural-review-lab.yml`,
30-day artifact retention). This corpus records the pointer, not imagery.

## Promotion and future extensions

- **Public pilot**: run the four cataloged third-party tools on the identical
  corpus revisions and record FP/FN, output sizes and runtime per tool. For
  model-inference tools, measure token usage per run before publishing any
  number.
- **Controlled reviewer study**: reviewer time and quality claims come only
  from the study, never from analyzer output.
- **Deck vs application-repo fit**: evaluate which approach fits
  Slidev/architecture decks vs application repos only after the public pilot
  produces data.
- **Promotion path**: if the pilot outgrows this repo, start as a public
  fixture suite here first; promote to an independent public research repo
  only if creation is available and justified.

## Regenerating ground truth

Only after an intentional fixture change:

```sh
node experiments/architecture-benchmark/run.mjs --write-ground-truth
git diff experiments/architecture-benchmark/ground-truth.json
```

Review the SHA/output diff, update expectations in `corpus.mjs`
(`RECORD_SPECS`/`checkRecord`) to match, and never hand-edit recorded values.