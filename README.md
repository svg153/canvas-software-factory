# Architecture cycle: immutable research evidence

Selected verified artifacts from public synthetic experiments, not a production attestation.

## Sources
- PR #423 head fea067babdfb9d56f12dfb9c550440ebfb5a4a94; staged plan d7e44a12afc625395b1143948bcd64075eb726af; [run](https://github.com/svg153/canvas-software-factory/actions/runs/48693228294). See lab/receipt.json for exact hypotheses, frozen input hashes, corrections, outcomes and limitations.
- PR #425 head bedd2763f6fdd089c16ee23a2f001f79bd9d0edb; [run](https://github.com/svg153/canvas-software-factory/actions/runs/48701354946). Screenshots from real Chromium, 1044 x 805. Test key, not human approval. Baseline 2 entities/1 relationship, target 3/2; expected delta 2. Original ZIP digest verified before inspection.
- [Transfer run](https://github.com/svg153/canvas-software-factory/actions/runs/48902545724) verifies SHA-256 per file before transfer. Manifest records Git blob identities and SHA-256. No production/customer data. No secrets or key files.

## Observed controls
| Case | Topology / structural rules | Behavior |
|---|---|---|
| Baseline pricing | existing architecture | 2/4 tests pass (new requirement absent) |
| Built | expected 4 changes delivered; 0 deviations; no rule finding | 4/4 pass |
| Drift | 1 unauthorized direct import, one rule warning | 4/4 pass |
| Logic-only | 0 topology deviations, no rule finding | 2/4 pass |
| Altered plan | rejected | not applicable |
| Unsigned fixture | gate blocked | not applicable |
| Signed with generated test key | gate permits advance | not human approval |
| Modified plan | gate blocked | not applicable |

## Reproduction
Check out exact source commits above and run workflows from those commits. Use Projections v0.4.0, checksum pinned in the source workflows. The browser test is tools/architecture-contract-native.mjs with ARCHITECTURE_BROWSER_TEST=1 and locked Playwright dependencies; pricing lab is experiments/architecture-driven-lab. To recreate an interactive artifact use the pinned CLI `projections show --from lab/planned-vs-drift.json --html drift.html` in the fixture context, as supported by upstream saved-document renderer. Outputs can vary in timestamps and tool metadata. Do not equate synthetic fixture metadata with live GitHub PR metadata, or tests with all runtime behavior.

Original screenshots and JSON/SARIF retained here, not the multi-MB HTML or full raw logs. Original Actions artifacts expire; this dedicated branch is explicitly reserved for research evidence, not a disposable PR preview branch. Keep branch reachable. All findings limited to these cases.
