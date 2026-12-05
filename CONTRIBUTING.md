# Contributing

## Workflow

1. Open or pick an issue; work on a branch and open a PR against `main`.
2. Run the gates locally (no `npm install` is needed for the runtime gates; there are no
   runtime dependencies beyond Node 20+):
   - `npm test` in `com.github.copilot/extensions/software-factory`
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

- `npm run lint` — run ESLint over the whole repository.
- `npm run format` / `npm run format:check` — run Prettier over the whole repository.

Many pre-existing files are not Prettier-clean yet: the hook reformats a file
when your commit touches it, so expect small formatting diffs in older files.
A one-time `npm run format` cleanup is a recommended follow-up. `skills/` (hashed
by the release workflow) and the GitHub issue/PR templates are excluded via
`.prettierignore`.

The hook tests live in `tests/precommit-tests.mjs` (`node --test tests/precommit-tests.mjs`
after `npm install`) and run in CI.

## Release process

Releases are automatic once a version bump lands on `main`:

1. In a PR run `node tools/bump-version.mjs patch|minor|major` (updates `plugin.json`
   and the extension `package.json`, adds a CHANGELOG stub), then fill in the CHANGELOG.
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

The extension declares `engines.node >= 20`. No `package-lock.json` is committed on
purpose: the only dependency (`@github/copilot-sdk`) is pinned to an exact version and
the runner itself uses only Node built-ins. CI therefore runs `npm test` without an
install step.
