# Structural review artifact delivery

Pilot follow-up to #364. Projections v0.4.0, GitHub.com, December 10–11 2026.

## Reviewer path

Open the PR conversation, find the single bot comment, open the exact HTML artifact URL or inspect the PNG inline. The HTML is a single self-contained native Projections viewer (scripts, WASM, renderer, comparison data). No need to install Projections; if GitHub/browser preview cannot execute the viewer, inspect/trust the source before opening the downloaded file locally. Code review remains necessary; no-structural-change is not approval.

In this pilot the exact base/head pair is compared by CLI, not the merge commit snapshot of the upstream Action. The native Action can post one comment, snapshots and a link to a separately hosted view using hosted-url; it does not calculate the pairwise comparison in v0.4.0. See https://github.com/githubnext/projections/blob/v0.4.0/docs/setup/ci.md.

### v0.6.0 native adoption (#453 Phase B + C)

Since the v0.6.0 adoption the pairwise comparison and publication are native and
upstream-first: the composite Action (pinned by SHA `c0d19fff983fc14f23d59643c0fb99c5ca608dd9`,
with `version: v0.6.0`) uploads the `projections` artifact, and the reusable
workflow pinned at the same SHA — called from `.github/workflows/projections-pull-request.yml`
via `workflow_run` — compares each PR's artifact with the base branch's,
maintains the single sticky comment, publishes images on
`projections-snapshots`, and with `html: true` exports self-contained
interactive viewers per changed projection as the
`<comparison-artifact-name>-html` artifact. Base-run reconciliation (#1005) is
native; the reusable workflow never checks out PR code, so forks are fork-safe
and custom renderers only ever run same-repository code (#936).

Removed as upstream-equivalent: the custom `publish-preview` job and the
single-file `pr-ci-diff.html` artifact. Kept as differential value: the
controlled planned-vs-built single-file example and the PNG/SARIF evidence
inside `projections-pilot-evidence`. The read-only preview-ref inventory (#422)
stays for auditing pre-existing `refs/heads/projections-preview/pr-N` refs,
which CI no longer creates.

## Evidence

- [PR #413 comment](https://github.com/svg153/canvas-software-factory/pull/413#issuecomment-7603733351), [green pilot](https://github.com/svg153/canvas-software-factory/actions/runs/48670361140).
- [Unarchived HTML](https://github.com/svg153/canvas-software-factory/actions/runs/48670361140/artifacts/16467158029), 4,931,546 bytes. Its uploaded SHA-256 and the raw v8 download agree: d16f3aef4bb9d6c11c5baee8051962d4e73f077ba8af2706dacf7de80bed9c8f.
- [Issue artifact experiment](https://github.com/svg153/canvas-software-factory/issues/364/artifacts/1): POST 201 with the same native HTML via documented issue API.
- PR #413: GET collection 200; POST with issues:write/pull-requests:read returned 403; POST with pull-requests:write returned 201 (artifact id 265135, number 1); PATCH full native HTML returned 200. No html_url returned for PR. This is API behavior, not documented native PR UI support.
- [Read-back diagnostic](https://github.com/svg153/canvas-software-factory/actions/runs/48671465416): issue and PR return identical HTML of 4,931,501 bytes and SHA-256 d54e91eb90784e54136cb11360673ff9092ede12bb0237215bffa727dd3a8413. Neither matches original byte-for-byte; newline normalization does not explain the difference. Cause not isolated; do not treat issue/PR embedded HTML as canonical evidence or claim the viewer works.
- Temporary probe workflow removed from this PR. No persistent issues:write permission introduced. The two test artifacts remain for inspection; no automatic deletion or further creation.

## Canvas evidence panel (#414)

The Canvas extension now surfaces published dry-run evidence in the single
"Revisión estructural · Projections" section instead of a second surface:

- `runner/lib/projection-evidence.mjs` (new, pure — no network/DOM/CLI) validates
  evidence URLs (https + `github.com` host only, no credentials, bounded length),
  computes freshness against a 48-hour expiring window (`current` / `expiring` /
  `expired` / `unknown`), and parses untrusted dry-run artifacts: schema version,
  40-hex base/head SHA binding, size bounds (≤1 MB), evidence URLs normalized. It
  never fabricates missing data — missing URLs are reported as gaps.
- `tools/projections-dry-run.mjs` accepts `--artifact-url`, `--png-url` and
  `--expires-at`; when provided, the artifact gains an additive `evidence` block
  (`htmlArtifactUrl`, `pngFallbackUrl`, `expiresAt`, `freshness`,
  `binding {base, head}`, `delivery: "external-link-only"`). Exit-code semantics
  from #364 are unchanged (3 = incomplete, never clear).
- The UI renders each review's evidence as **external links only**
  (`target="_blank" rel="noopener noreferrer"`), with expiry warnings
  (`CADUCADA`/expiring). `renderEvidenceArtifact(text)` renders a loaded JSON
  artifact with PR number, comparison status, SHA binding, coverage, counts,
  expiry and a security note. The downloaded HTML is never embedded, framed, or
  executed under the Canvas origin — this satisfies the Canvas CSP
  (`style-src 'self'`, no inline content) and the issue's safety requirement.

### Not verified autonomously (future extensions)

- Headless verification of the real 0.4.0 native HTML in light/dark themes,
  change/all scope and offline mode (requires a browser environment and the real
  multi-MB artifact from a green pilot run).
- Runner+CLI end-to-end against a public fixture with stale/missing/expired and
  no-change scenarios, keyboard/mobile a11y passes, and real screenshots.
- Sandboxed isolated viewer (upstream hosted-url contract,
  https://github.com/githubnext/projections#876) — must be validated before any
  in-origin rendering; until then delivery stays external-link-only.

## Artifact lifecycle and reviewer-first publication (#415 — implemented)

The lifecycle proposal below is implemented as deterministic, pure planning
code (`runner/lib/projection-lifecycle.mjs`, no network/CLI/DOM); nothing in it
deletes, comments or uploads by itself — every function returns a plan that a
human or an explicitly authorized caller must execute.

1. **Retention and stale states.** Actions HTML/ZIP keep the 30-day retention;
   `evaluateArtifactLifecycle` binds published evidence to an immutable base/head
   SHA pair and reports `current`, `stale-head` (head moved after publication),
   `stale-base`, `expired`, `missing-binding` or `unverified`. Every non-current
   state is explicitly `stale: true` — stale, expired or missing evidence never
   passes as a false clear (same semantics as the #364 exit code). For open PRs
   with expired evidence, regenerate against the exact current revisions; links
   always include the SHA pair and expiry guidance.
2. **One sticky comment.** `planStickyCommentUpdate` plans exactly one bot
   comment per PR: if a comment by the same author already carries the
   `<!-- projections-evidence -->` marker it updates it in place; only when none
   exists does it plan creation. Comments without the marker (including human
   comments) are never modified or deleted, and the body is size-bounded.
3. **Bounded managed description section.** `planManagedDescriptionUpdate`
   optionally maintains a managed block inside the PR description delimited by
   `<!-- projections-managed:start/end -->` markers: it replaces only the text
   between its own markers (append when absent) and preserves all human text
   byte-for-byte. The section is bounded (8,000 chars) and cannot smuggle
   markers.
4. **Preview ref cleanup.** The read-only inventory (#422,
   `tools/projections-preview-inventory.mjs`) classifies refs under the strict
   owned prefix `refs/heads/projections-preview/pr-N` against the protected
   allowlist (`.github/projections-preview-protected.json`), open PRs, close age
   and malformed refs. `--apply-plan` derives a reviewed deletion plan from
   candidate records only (`planPreviewApply`): without `--confirm` it stays a
   review document, SHAs and PR state must be re-verified at apply time (a race
   invalidates the record), and branch removal is never a guarantee of physical
   Git object deletion. The actual deletion step (requiring `contents: write`
   and explicit human authorization) is deliberately NOT implemented — a future
   extension. No HTML is ever added to preview refs or to git.
5. **`gh pr comment --attach` evaluation (conclusion: keep external links).**
   `gh pr comment --attach` lists only user OAuth/classic PAT credential
   sources; installation tokens (GITHUB_TOKEN in Actions) are not supported for
   attach (cli/cli#14309). Introducing a PAT into CI was rejected. Publication
   therefore stays external-link-only to Actions artifacts, and deleting a
   comment does not necessarily remove uploaded files either way.
6. **Native Issue Artifacts.** `planIssueArtifact` plans durable, versioned
   artifacts that prefer approved plans or compact links (named
   `projections-evidence-pr-<N>-v<timestamp>.md`) with strict https+github.com
   evidence URLs, SHA binding and expiry. Raw HTML bytes are never republished
   through Issue Artifacts (the #413 read-back showed embedded bytes diverge
   from the canonical artifact) and the undocumented PR artifact UI is never
   relied upon. Size/integrity limits of the native endpoint remain to be
   validated before wider adoption.
7. **Hosted viewer.** If single HTML browser preview is inadequate, evaluate an
   authenticated isolated hosted viewer (upstream hosted-url contract) with a
   30-day TTL. No new hosting or publication for private repository evidence
   without an access-control review.

Reuse is planned for future upstream consumers, not as a bespoke permanent
publisher.

### Original lifecycle proposal (kept for history)

1. Keep Actions single HTML and evidence ZIP for 30 days; use GitHub's retention controls, no permanent build artifacts in main. For open PRs with expired evidence, regenerate against exact current revisions. Link includes SHA pair and expiry guidance.
2. Keep one bot comment per PR. Update its links when a new current head is analyzed; do not treat stale screenshots as current evidence.
3. PNG preview refs currently accumulate Git commits. Add a dry-run inventory and allowlist of protected research/article assets, then remove only factory-owned preview refs for closed PRs after 30 days. Removing a ref is not a guarantee of physical Git object deletion. Avoid adding HTML to preview refs. Consider the native gh pr comment --attach for media with a recent CLI; test token support and retention first, since deleting the comment does not necessarily remove uploaded files.
4. Issue Artifacts are durable and versioned, no documented retention-days control; keep approved architecture, compact final summary and named links rather than overwriting multi-MB documents every push. Validate actual sandbox and size/integrity limits before wider adoption.
5. If single HTML browser preview is inadequate, evaluate an authenticated isolated hosted viewer (upstream hosted-url contract) with a 30-day TTL. No new hosting or publication for private repository evidence without an access-control review.

The review bottleneck hypothesis still needs a controlled study of comparable PRs (review time, files visited, valid findings, missed defects, evidence generation time). No measured savings claimed.
