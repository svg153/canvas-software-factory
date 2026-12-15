# Projections pilot (issues #364 and #365)

This is the first opt-in experiment, not an integrated factory gate. Inspired by [GitHub Next](https://github.com/githubnext/projections) and the [Sulat field report](https://news.sulat.com/2026/12/10/github-next-projections/). The core runner, installer, audit ledger and merge policy are unchanged.

## Reproduce

With Node 22 and an independently verified v0.6.0 CLI (folder layout, digest-pinned in the pilot workflow):

```sh
node --test .github/projections/factory-model/extract.test.mjs
projections show -p factory-pipeline --trust
projections show -p agent-topology --trust
projections compare HEAD~1..HEAD -p factory-ci --definition-revision working-tree
```

The two custom extractors model only declared phase order and the declared harness registry. They do not model effective privileges, runtime transitions or gate bypass. Unsupported source layout fails, not silently empty. They parse source as data rather than importing application code. The built-in factory-ci projection inspects the Validate workflow.

The Actions pilot runs with no secrets and read-only contents on same-repository PRs (or explicit dispatch), records pinned CLI/revision and stores comparison artifacts. It checks repeatability and a deliberately synthetic planned-vs-built deviation. This is not a trusted review gate, never use its custom --trust path to judge arbitrary PRs. Sweep is exploratory; since v0.6.0 (#1018) `explore --sweep` exits nonzero on unknown `-p` ids, so inspect exit and output rather than assuming success.

## Native Actions producer/consumer (v0.6.0, #453 Phase B)

The pilot workflow no longer publishes previews with custom Python. Instead:

- The `native` job in `.github/workflows/projections-pilot.yml` runs the composite
  Action `githubnext/projections@c0d19fff983fc14f23d59643c0fb99c5ca608dd9` (v0.6.0,
  pinned by SHA, with `version: v0.6.0` because a SHA pin would otherwise resolve
  the CLI to the mutable `latest` release). It projects the checked-out commit and
  uploads the `projections` artifact. The job is same-repository-only, so
  `trust: true` only ever runs our own extractors and renderers (#936); fork PRs
  never reach custom renderers.
- The workflow now also runs on pushes to `main`: the base-branch run produces the
  artifact the comparison needs.
- `.github/workflows/projections-pull-request.yml` calls the upstream reusable
  workflow (`pull-request.yml`, same SHA pin) from `workflow_run`. It compares each
  PR's artifact with the base branch's, publishes images on `projections-snapshots`,
  maintains the single sticky comment, and reconciles base-run completions natively
  (#1005) — none of this is reimplemented here. It never checks out or extracts PR
  code, so it is fork-safe.
- With `html: true` (Phase C), upstream exports each changed projection as a
  self-contained interactive viewer in the `<comparison-artifact-name>-html`
  artifact; the wrapper's `viewers` job records the `html` / `html-artifact-url`
  outputs in the run summary.

Removed as upstream-equivalent: the custom `publish-preview` job (git-blob
publication + sticky comment) and the single-file `pr-ci-diff.html` artifact.
Kept as differential value: the controlled planned-vs-built single-file example,
PNG/SARIF evidence inside `projections-pilot-evidence`, repeatability checks, and
the exploratory sweep.

Signed Ed25519 contracts, the 0.4.0/0.5.0 historical evidence, and the intentDigest
wiring are untouched. The architecture contract gate keeps its v0.4.0 pin because
the contract binds the tool version and digests; re-signing is out of scope.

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
