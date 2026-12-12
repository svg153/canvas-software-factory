# Upstream feedback record: native expiring HTML comparisons and first-class PR evidence artifacts (#421)

Status: **BOTH SUBMISSIONS PUBLISHED** (2026-12-12). This document is the canonical
tracker for the upstream feedback prepared under #421. It records the actual
publication URLs, the cross-links already embedded in each post, and the tracking
plan. Nothing here implies maintainer acceptance; it records only what we submitted
and where.

Builds on the projections chain already merged in main: `tools/projections-dry-run.mjs`
with the `projections-dry-run/v1` artifact and the external-link-only, CSP-safe
evidence block (#364), `runner/lib/projection-evidence.mjs` (#414), and the
`docs/projections-*.md` notes.

## Destination A: GitHub Next Projections

- Target: comment on <https://github.com/githubnext/projections/issues/876>
  (maintainer design update separating producers from a `workflow_run` consumer,
  an isolated render job and a privileged publisher; the PNG proposal was not
  duplicated).
- **Published:** <https://github.com/githubnext/projections/issues/876#issuecomment-7655507823>
  (2026-12-12, as `svg153`, via `POST /repos/githubnext/projections/issues/876/comments`).
- Content: tested Projections v0.4.0 end to end in a public repo
  (`projections show --from pr-ci-diff.json --html pr-ci-diff.html`,
  `actions/upload-artifact@v7` with `archive: false`, 30-day retention,
  `actions/download-artifact@v8` recovered the original 4,931,546 bytes and a
  matching SHA-256). Requested an opt-in `comparison-html` style input for the
  proposed reusable consumer: export/upload each changed projection's standalone
  HTML, exact authenticated artifact URLs and expiry in the sticky comment,
  bounded count and size, explicit missing/obsolete/expired states, read-only
  isolated rendering, publisher consuming only validated metadata.
- Evidence cited in the post:
  - <https://github.com/svg153/canvas-software-factory/pull/413#issuecomment-7603733351>
  - <https://github.com/svg153/canvas-software-factory/actions/runs/48670361140>
  - <https://blog.github.com/changelog/2026-02-26-github-actions-now-supports-uploading-and-downloading-non-zipped-artifacts/>

## Destination B: GitHub Community

- Target: the GA feedback discussion
  <https://github.com/orgs/community/discussions/214991>; post once there, link
  from the PR overview discussion (#212186) only if useful.
- **Published:** <https://github.com/community/community/discussions/214991#discussioncomment-20345150>
  (2026-12-12, as `svg153`, via the `addDiscussionComment` GraphQL mutation on
  node `D_kwDOEfmk4M4Ar3F2`; GitHub redirects the org URL to
  `community/community`).
- Content: request for first-class Artifacts on pull requests (overview panel,
  permanent per-version links, evidence bound to base/head or tested merge SHA
  with staleness marking, safe full-screen preview of static HTML/PNG/video/test
  reports with isolation and documented sanitization rules, retention/deletion
  controls with explicit promotion, agent/CI creation with reviewer verification
  and no implied approval). Reports the observed Issue Artifacts API behavior
  strictly as observed behavior, never as official support.
- Evidence cited in the post:
  - <https://github.com/svg153/canvas-software-factory/issues/364/artifacts/1>
  - <https://github.com/svg153/canvas-software-factory/actions/runs/48670959612>
  - <https://github.com/svg153/canvas-software-factory/actions/runs/48671062361>
  - <https://github.com/svg153/canvas-software-factory/actions/runs/48671465416>

## Cross-link and completion checklist

- [x] Submit A (comment on #876); actual URL recorded above.
- [x] Submit B in the GA feedback discussion; actual comment URL recorded above.
- [x] Cross-reference actual URLs in both directions after publication: the two
  posts already reference each other — Destination A links the PR-artifacts
  opportunity (and issue #364 evidence), Destination B links the
  githubnext/projections#876 consumer proposal.
- [x] Blog article 3 (PR #59) and research follow-up (#61): **deviation, recorded
  deliberately.** In this repository those numbers do not resolve to the blog/research
  artifacts the checklist assumed (#59 is the closed harness-integration issue,
  #61 is the closed `sf-run` timeout issue). The links were therefore not injected
  anywhere; this document plus the #421 issue comment are the in-repo record. If the
  blog article and research follow-up land later, add both actual URLs here. No post
  implies submission before confirmation — both posts above are confirmed published.
- [ ] Track response and prefer upstream implementation over maintaining duplicate
  publishers: open follow-up task (see next section).

## Tracking plan (extension, depends on upstream)

The remaining work depends on external upstream response and cannot be completed in
this repo:

1. Watch githubnext/projections#876 and community discussion 214991 for maintainer
   response (a scheduled automation can poll both and report; not created yet to
   avoid duplicate watchers).
2. If the reusable consumer lands `comparison-html`-style support, prefer adopting it
   over maintaining any duplicate HTML publisher; the current factory path stays
   external-link-only (Issue Artifacts and sticky-comment links) until then.
3. Do not treat the Issue Artifacts PR read-back anomaly (45-byte delta, no
   `html_url`) as a supported path; keep `planIssueArtifact` conservative.

## Submission mechanics (for reproducibility)

- Destination A: `gh api repos/githubnext/projections/issues/876/comments -X POST
  -F body=@file` with the `repo`-scoped token. The earlier connector HTTP 403 noted
  in #421 did not recur via the CLI.
- Destination B: GraphQL `addDiscussionComment` with the discussion node id scraped
  from the discussion page (`D_...` id). Org-level discussion comments are not
  reachable through the repository-scoped REST API.