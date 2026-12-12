# Structural review artifact delivery

Pilot follow-up to #364. Projections v0.4.0, GitHub.com, December 10–11 2026.

## Reviewer path

Open the PR conversation, find the single bot comment, open the exact HTML artifact URL or inspect the PNG inline. The HTML is a single self-contained native Projections viewer (scripts, WASM, renderer, comparison data). No need to install Projections; if GitHub/browser preview cannot execute the viewer, inspect/trust the source before opening the downloaded file locally. Code review remains necessary; no-structural-change is not approval.

In this pilot the exact base/head pair is compared by CLI, not the merge commit snapshot of the upstream Action. The native Action can post one comment, snapshots and a link to a separately hosted view using hosted-url; it does not calculate the pairwise comparison in v0.4.0. See https://github.com/githubnext/projections/blob/v0.4.0/docs/setup/ci.md.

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

## Lifecycle proposal (not implemented)

1. Keep Actions single HTML and evidence ZIP for 30 days; use GitHub's retention controls, no permanent build artifacts in main. For open PRs with expired evidence, regenerate against exact current revisions. Link includes SHA pair and expiry guidance.
2. Keep one bot comment per PR. Update its links when a new current head is analyzed; do not treat stale screenshots as current evidence.
3. PNG preview refs currently accumulate Git commits. Add a dry-run inventory and allowlist of protected research/article assets, then remove only factory-owned preview refs for closed PRs after 30 days. Removing a ref is not a guarantee of physical Git object deletion. Avoid adding HTML to preview refs. Consider the native gh pr comment --attach for media with a recent CLI; test token support and retention first, since deleting the comment does not necessarily remove uploaded files.
4. Issue Artifacts are durable and versioned, no documented retention-days control; keep approved architecture, compact final summary and named links rather than overwriting multi-MB documents every push. Validate actual sandbox and size/integrity limits before wider adoption.
5. If single HTML browser preview is inadequate, evaluate an authenticated isolated hosted viewer (upstream hosted-url contract) with a 30-day TTL. No new hosting or publication for private repository evidence without an access-control review.

The review bottleneck hypothesis still needs a controlled study of comparable PRs (review time, files visited, valid findings, missed defects, evidence generation time). No measured savings claimed.
