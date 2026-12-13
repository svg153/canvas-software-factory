# Projections pilot (issues #364 and #365)

This is the first opt-in experiment, not an integrated factory gate. Inspired by [GitHub Next](https://github.com/githubnext/projections) and the [Sulat field report](https://news.sulat.com/2026/12/10/github-next-projections/). The core runner, installer, audit ledger and merge policy are unchanged.

## Reproduce

With Node 22 and an independently verified v0.5.0 CLI (folder layout, digest-pinned in the pilot workflow):
```sh
node --test .github/projections/factory-model/extract.test.mjs
projections show -p factory-pipeline --trust
projections show -p agent-topology --trust
projections compare HEAD~1..HEAD -p factory-ci --definition-revision working-tree
```

The two custom extractors model only declared phase order and the declared harness registry. They do not model effective privileges, runtime transitions or gate bypass. Unsupported source layout fails, not silently empty. They parse source as data rather than importing application code. The built-in factory-ci projection inspects the Validate workflow.

The Actions pilot runs with no secrets and read-only contents on same-repository PRs (or explicit dispatch), records pinned CLI/revision and stores comparison artifacts. It checks repeatability and a deliberately synthetic planned-vs-built deviation. This is not a trusted review gate, never use its custom --trust path to judge arbitrary PRs. Sweep is exploratory; inspect exit and output rather than assuming success.

## Remaining work

Split into child issues (kept open as future extensions of the base layer):

- #414: Canvas native viewer for comparison documents.
- #415: Evidence artifact lifecycle (retention, cleanup, size bounds).
- #416: Discover, Plan/Grill integration in work orders.
- #417: Versioned pack distribution via sf-install (install/upgrade/conflict detection).
- #418: MCP vs cached JSON comparison, historical PR coverage and resource use benchmark.
- #419: Benchmark corpus of meaningful historical positive/negative cases (synthetic expected deviations only test the comparison mechanism, not a benchmark).
- #421: Upstream drafts/feedback for gaps found during pilots.
- #365: Custom projection packs, native enforce rules and exception policy.
- Decision record and one-real-PR dry-run harness: delivered with #364 (see `docs/projections-go-no-go.md` and `tools/projections-dry-run.mjs`).
- Release SHA digest taken from the AcademyVerso pilot PR #218; verify against upstream release metadata before production rollout. No claims of CLI test success until a run is green.

No new LLM calls. No mandatory check, no auto-merge.
