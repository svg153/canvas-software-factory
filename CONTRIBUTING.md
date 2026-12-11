# Contributing

## Workflow

1. Open or pick an issue; work on a branch and open a PR against `main`.
2. Run the gates locally (no `npm install` is needed for the runtime gates; there are no
   runtime dependencies beyond Node 20+):
   - `npm test` in `com.github.copilot/extensions/software-factory`
   - `npm audit --audit-level=high` in `com.github.copilot/extensions/software-factory`
     (CI runs this too; that directory now ships a committed `package-lock.json`
     (#208) — do not delete it; the root E2E `package.json` intentionally stays
     lockfile-free, see "Reproducibility" below)
   - `node --check` on every `.mjs` under `com.github.copilot` and `tools`
   - `node tools/check-external-layout.mjs`
   - `pwsh -NoProfile -File tests/install-tests.ps1`
   - `git diff --check`
3. Do not version `canvas.json` in the extension tree (it is generated on install).
4. The `Validate` workflow must pass before merge.

## Pre-commit hooks (husky + lint-staged)

The repository ships a husky `pre-commit` hook that runs `lint-staged`: staged `.js`/`.mjs`/`.cjs`
files go through ESLint (`--fix`) and Prettier, and staged `.json`/`.md` files through Prettier.
The commit is **blocked** if ESLint reports errors.

To enable the hooks once per clone, install the dev dependencies at the repository root:

```sh
npm install
```

(`npm install` triggers `prepare`, which installs the husky hook. Note for git
worktrees: the hook _configuration_ (`core.hooksPath`) is shared with the main
clone, but the husky runner (`.husky/_`) is only created in the worktree where
`npm install` ran — other worktrees silently skip the hook until you run
`npm install` there too. The hook also skips gracefully, with a warning, when
dependencies are missing.)

Useful scripts:

- `npm run test:all` — run the three Node test suites in sequence from the repository root:
  the extension suite (`com.github.copilot/extensions/software-factory`), the pre-commit hook
  tests (`tests/precommit-tests.mjs`) and the desktop tests (`desktop/test/`). It mirrors the
  Node suites that the `Validate` workflow runs; `test:e2e` (Playwright) and
  `tests/install-tests.ps1` (Windows-only) stay separate so their CI step semantics do not
  change.
- `npm run lint` — run ESLint over the whole repository.
- `npm run format` / `npm run format:check` — run Prettier over the whole repository.
- `node tools/prune-task-branches.mjs` — dry-run report of stale `task/*` remote
  branches, classified as merged (ancestor of `origin/main`), orphaned, or
  protected by an open PR. Add `--apply` to delete the orphaned branches
  (branches with an open PR are never deleted; if `gh pr list` cannot be
  parsed, nothing is deleted). `--apply --include-merged` also deletes merged
  branches. Tests: `node --test tools/test/prune-task-branches.test.mjs`.

Many pre-existing files are not Prettier-clean yet: the hook reformats a file
when your commit touches it, so expect small formatting diffs in older files.
A one-time `npm run format` cleanup is a recommended follow-up. `skills/` (hashed
by the release workflow) and the GitHub issue/PR templates are excluded via
`.prettierignore`.

The hook tests live in `tests/precommit-tests.mjs` (`node --test tests/precommit-tests.mjs`
after `npm install`) and run in CI.

## Skill catalog sync

`skills/software-factory-ops/SKILL.md` is distributed through the public catalog
[svg153/skills](https://github.com/svg153/skills), where it is registered as
`CURATED_UPSTREAM` (`origin_path: skills/software-factory-ops`, pinned by
`origin_ref`, manual sync strategy). This repo is its single source of truth; the
catalog copy is a byte-identical mirror (LF line endings).

**When a merged change touches `skills/software-factory-ops/SKILL.md`:**

1. The `skill-catalog-sync-trigger` workflow (this repo) fires on the merge and
   dispatches the `canvas-skill-sync` workflow in [svg153/skills](https://github.com/svg153/skills),
   which updates the catalog copy, bumps `origin_ref`, runs the catalog validations,
   and opens a sync PR there. A human reviews and merges that PR — nothing is
   pushed to the catalog's `main` automatically.
2. The trigger needs the `CATALOG_SYNC_TOKEN` repository secret: a fine-grained PAT
   scoped to `svg153/skills` with **Actions: Read and write**. Set it once with
   `gh secret set CATALOG_SYNC_TOKEN -R svg153/canvas-software-factory`. Without the
   secret the trigger warns and exits cleanly; syncing then falls back to the steps below.
3. Manual fallback (or when the dispatch is unavailable): note the `main` commit SHA
   that changed the playbook, then in the catalog update `skills/software-factory-ops/SKILL.md`
   (the catalog enforces **LF** line endings — normalize before copying) and set
   `origin_ref` in `skills/software-factory-ops/metadata.yaml` to that SHA, run the
   catalog validations, and open a PR there.
4. Safety net: the catalog also runs `canvas-skill-sync` weekly, so any drift the
   trigger misses is still detected within a week.

## Changelog

`CHANGELOG.md` follows the Keep a Changelog convention with a canonical anchor:

- All in-development entries go under the `## [Unreleased]` anchor at the top of the
  file — never directly under a released version. This is what keeps stacked PRs from
  producing cascading merge conflicts in the CHANGELOG.
- Inside `## [Unreleased]`, use the canonical subsections, one of each, in this order:
  `### Added`, `### Changed`, `### Fixed`, `### Security`, `### Tests`.
- The convention is documented in an HTML comment at the top of `CHANGELOG.md`.

### Entries for parallel PRs (#374)

Several PRs land in parallel and all of them insert into the same `## [Unreleased]`
region, so sequential merges produce a conflict in `CHANGELOG.md` after the first one.
The entry convention below keeps those conflicts trivial to resolve:

- **One bullet per issue**, in the form `- **<description> (#<issue>)**: details`, with
  the issue number inside the bold lead segment. Each PR contributes self-contained
  bullets on independent lines.
- **Order by issue number** ascending within each subsection.
- **Region by change type**: `### Added` (new functionality), `### Changed` (behavior
  change to something existing), `### Fixed` (bug fixes), plus `### Security` and
  `### Tests`.
- **Conflict resolution**: when merging sequentially and `CHANGELOG.md` conflicts, keep
  every bullet from both sides — never drop someone else's entry — and re-sort by issue
  number if needed. The resolution is always mechanical: concatenate both bands.

## Release process

Releases are automatic once a version bump lands on `main`:

1. In a PR run `node tools/bump-version.mjs patch|minor|major` (updates `plugin.json`
   and the extension `package.json`, renames the `## [Unreleased]` anchor to
   `## vX.Y.Z` and leaves a fresh empty `## [Unreleased]` above it), then fill in the
   CHANGELOG.
2. Merge the PR. `.github/workflows/release.yml` runs `tools/check-release.mjs`
   (versions agree, CHANGELOG section exists, skill present), the tests, then creates
   the tag `vX.Y.Z` and the GitHub release (with a SHA-256 of the released `SKILL.md`).
   It can also be run manually via _Actions → Release → Run workflow_; if the tag
   already exists it does nothing.
3. Users verify an installation with `install.ps1 -Check` (detects stale version,
   skill drift or missing files) and update by re-running `install.ps1`.

## Branch protection (maintainer checklist)

Settings are not managed from code. Configure once under _Settings → Rules → Rulesets_
(or _Branches_) for `main`:

- [ ] Require a pull request before merging
- [ ] Require status checks to pass: `test` and `install` (jobs of the `Validate` workflow)
- [ ] Require branches to be up to date before merging
- [ ] Block force pushes and deletions
- [ ] Restrict direct pushes (allow only the release workflow if bumps are ever automated)

## Reproducibility

The extension declares `engines.node >= 20`. Since #208 the extension and `desktop`
ship a committed `package-lock.json` (lockfileVersion 3) so Dependabot can propose
security updates for their dependencies (`.github/dependabot.yml`, groups
`patch-updates` and `security-updates`). The root `package.json` (E2E/Playwright only)
still has no committed lockfile on purpose: CI runs `npm install` on the fly for its
disposable E2E toolchain, and the runner itself uses only Node built-ins.

## Line Endings

This repository uses .gitattributes to normalize line endings to LF (Unix-style).

**For contributors:**

- New commits will automatically use LF line endings
- Existing files have been renormalized to LF
- Git will warn about whitespace errors on Windows if your editor uses CRLF, but commits will be normalized

To check line endings of a file:
`git ls-files --eol path/to/file`
