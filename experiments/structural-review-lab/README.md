# Structural review lab

Public reproducible baseline for #419, #414 and #418. The fixtures are synthetic and do not contain application/customer data. No inference, paid provider or external GitHub App. This is a lab, not a required merge check.

- `run.mjs`: construct real Git revisions with a workflow job added, removed, and an intentionally incorrect business logic change invisible to the workflow projection. Record exact revisions, files and line counts, structural changes, elapsed time and JSON bytes. Native Projections v0.4.0, digest-pinned in workflow.
- `browser.mjs`: adapt upstream MIT browser-test pattern to our own generated native HTML. Offline Chromium, sandbox attribute, actual visible renderer and scope controls, two themes, screenshots. Local browser test, not authenticated GitHub artifact preview.
- CI additionally invokes the factory adapter with actual PR metadata and CLI, and compares three historical merged commits. Definition pinned to current working tree for historical research, not a trusted gate. No reviewer time or token savings inferred from these measurements.

Next experiments: compare on the identical fixtures with Archify PR Action (declared map), ArchiLens (inferred static), PR Lens (inferred LLM), e18e dependency diff (specialized), then controlled reviewer study. Maintain expected blind spots, no overall score without comparable scope. See #419.
