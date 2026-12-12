# Troubleshooting

Common errors and how to fix them.

## Runner CLI

### `init` refuses: state already exists

`init` never overwrites silently. If `<repo>/.software-factory/state.json` exists
(even corrupt), it exits 1 with the current progress.

- **Continue** where you left off: just run `next`/`status`.
- **Reset deliberately**: `node sf.mjs init <repo> --force` (destructive — deletes
  rounds, tasks and issue records; GitHub issues/PRs are untouched).

### `complete` exits 1: missing or empty result file

Closing a task as `done` requires `.software-factory/results/<taskId>.md` to exist
**and be non-empty**. Write the agent report first, then `complete`. Explicit
alternatives: `--force` (close without report) or `--fail` (mark failed).

### `sf_unknown_action` (HTTP `/action`)

The action name is not recognized by `lib/service.mjs`. Inside the canvas host,
`extension.mjs` maps UI names (`run_intake` → `intake`); the standalone server
receives raw names. If you see this error, your installed runner copy is likely
stale — reinstall (`install.ps1` or `node tools/sf-install.mjs --harness ...`) and
retry. `node tools/sf-install.mjs --harness <x> --check` prints `STALE: <path>` for
installed files that drifted from the repo.

### `issues` phase stuck / blocked with `issue_creation_retry`

`createIssuesFromDraft` classifies failures: transient (rate limit, 5xx, network)
are retried up to 3 times (attempts reset after 24 h); deterministic failures are
skipped permanently. While transient failures remain, `state.preview.blocked` keeps
the phase from advancing. Check `state.issue_failures`, fix the cause
(`gh auth status`, rate limit window), and re-run `issues`.

### `gh` permission errors

The runner judges `gh` by exit code only. If issue/Project creation fails on
permissions, the failure is recorded on the task — use `complete --fail` and keep
going; the phase advances without it. Verify with `gh auth status` and that the
account can create issues and add Project items (a Project owned by another user
needs `--project-owner <owner>`).

## HTTP server / canvas

### `401`/`403` `sf_csrf_token_invalido`

State endpoints require the CSRF token: `GET /token` (no auth), then send
`x-sf-token: <token>` on `/state`, `/board`, `/graph`, `/order`, `/action`.
For `GET /events` (SSE, which cannot send headers), first call
`POST /events-ticket` with `x-sf-token: <token>`; it returns a short-lived
(15 min) ticket, then open the stream as `GET /events?ticket=<ticket>`.
The old `?token=<token>` fallback on `GET /events` has been **removed** (#395):
it kept the token in browser history and local logs. `GET /events?token=...`
now returns `401`; use `POST /events-ticket` + `?ticket=` instead.
An invalid `?ticket=` returns `401` `sf_csrf_token_invalido` without falling
back to the token.

### Canvas opens without a repo

The extension host is not bound to a chat session, so the panel starts empty. Type
the **absolute path** of your git workspace in the "Repo" field and press "Usar repo".
The panel auto-detects `owner/repo` from `git remote origin`. A repo without an
`origin` remote cannot be autodetected — add one or use the intake/actions manually.

### Port already in use (standalone)

`node server.mjs --port 0` picks a free port automatically and prints it on stdout.

## Tests and CI

### `tests/install-tests.ps1` fails: stale old-repo URL

The check scans tracked-ish sources for the repository's previous name (before it was
renamed to `svg153/canvas-software-factory`). Local runtime state
(`.software-factory/state.json`, gitignored) can legitimately contain the old string
inside issue bodies — the script excludes `node_modules`, `.git` and
`.software-factory`. If it still fails, the hit is in a tracked file: fix or remove it.

### `git diff --check` fails with trailing whitespace on Windows

Usually CRLF line endings: `\r` at end of added lines counts as trailing whitespace.
Normalize new/edited files to LF before committing (the repo has no `.gitattributes`;
`core.autocrlf` is expected to be off).

### E2E tests fail locally

The Playwright suite (`npx playwright test`, root `package.json`) starts the
standalone server in a temporary repo. Requirements: Node 20+, `npx playwright
install chromium` once. Tests run with `workers: 1` and share server state in
`beforeAll` — do not parallelize manually.

### CI caches: what is cached, how to read hits/misses, how to force regeneration

GitHub Actions caches two artifacts in this repo (issue #402):

**What is cached today**

- **Root npm cache** — `actions/setup-node` with `cache: npm`, keyed by the root
  `package-lock.json`. Present in `.github/workflows/validate.yml` (both the
  `test` and `install` jobs) and `.github/workflows/release.yml`. The extension
  tree (`com.github.copilot/extensions/software-factory`) has its own lockfile
  but is **not** cached.
- **Playwright browsers** — `actions/cache@v4` in `validate.yml`, caching
  `~/.cache/ms-playwright` with key
  `playwright-<os>-node20-<package-lock hash>-<validate.yml hash>` and a
  `restore-keys` fallback that matches the lockfile hash alone. Changing
  `validate.yml` therefore invalidates the exact key but still restores via the
  fallback prefix.
- Other workflows (`projections-pilot`, `architecture-contract-runner`,
  `structural-review-lab`, `changelog-overlap`, `projections-preview-inventory`,
  `codeql`, `skill-catalog-sync-trigger`) do **not** use `cache:` — their
  `setup-node`/dependency steps download fresh every run.

**How a cache-hit vs cache-miss looks in the logs**

- `setup-node`: a hit prints `Cache restored from key: npm-...` (or
  `Cache restored from a previous attempt`); a miss prints
  `Cache Not Found` in the same step. On a miss, `npm ci` downloads every
  package (noticeably slower).
- `actions/cache` (Playwright step): a hit prints `Cache restored from key:
  playwright-...`; a miss prints `Cache not found for input keys:`. On a miss,
  `npx playwright install --with-deps chromium` downloads the browser
  (~1–2 min extra) before the E2E step runs.

If E2E or install steps fail right after a `package-lock.json` change, the first
run is expected to miss both caches — wait for the run to complete before
diagnosing a real regression.

**Why forks and branches do not share caches**

Actions caches are scoped per repository *and* branch: an entry can only be
restored from the branch/ref that created it, or from the default branch. A
fork PR or feature branch can read caches created on the default branch of the
base repository, but never caches written by other forks or other branches, and
a fork's own writes stay isolated to its PR ref. Practical consequence: the
first run after a lockfile change always misses on non-default branches until
the change lands on `main`.

**How to force regeneration**

- Caches expire automatically after 7 days without access; no action needed for
  normal drift.
- To force a fresh entry, change the key: a new `package-lock.json` or any edit
  to `.github/workflows/validate.yml` bumps the hashed key (and you can add a
  manual suffix like `-v2` to the `key:` line for an immediate, deliberate
  invalidation).
- To purge, delete the entries from the repository's *Actions → Caches* page (or
  via the Actions cache API); the next run will miss and re-create them.
- Locally: `npm cache clean --force` for the npm cache, and delete
  `~/.cache/ms-playwright` (or `npx playwright uninstall --all` on Windows) for
  the browsers.

## Factory loop behavior (not bugs)

- **`implement` shows `blocked` issues**: expected. Issues are released in
  dependency waves; blocked ones appear only after their `depends_on` complete.
- **A `--fail` task never re-appears**: failures surface in `next` (`failed: [...]`),
  `status` (`tasks_failed`), `state.notes` and `events.log` — never silently hidden.
- **An idea added mid-round stays `new`**: the seed cutoff guard only consumes seeds
  created before the current `plan` work order; later ideas ride the next round.
- **One factory per repo, one process at a time**: atomic writes protect against
  crashes, not concurrent lost updates.

## See also

- [`docs/api.md`](api.md) — CLI/HTTP reference.
- [`docs/architecture.md`](architecture.md) — components and state layout.
- README section **Limitations (verified, not promised)**.