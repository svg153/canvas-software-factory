# API Reference

Technical reference for the two public surfaces of the Software Factory runner:
the **CLI** (`runner/sf.mjs`) and the **standalone HTTP server** (`runner/server.mjs`).

Paths below are relative to the plugin tree
`com.github.copilot/extensions/software-factory/`. The installed copies live under
`~/.copilot/extensions/software-factory/` (or the harness-specific location chosen by
`tools/sf-install.mjs`).

## CLI — `sf.mjs`

```
node sf.mjs <command> <repoPath> [args...]
```

`repoPath` is the absolute path of the target git repository. All state lives in
`<repoPath>/.software-factory/` (`state.json`, `events.log`, `results/`, work orders).

| Command    | Args                                                                                                                                                                   | Description                                                                                                                                                                                                                                                                                           |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `init`     | `[--force]`                                                                                                                                                            | Creates `.software-factory/state.json` for round 1, phase `discover`. Refuses (exit 1) if a state file already exists; `--force` is the explicit destructive reset.                                                                                                                                   |
| `start`    | —                                                                                                                                                                      | Sets factory status to `running`.                                                                                                                                                                                                                                                                     |
| `pause`    | —                                                                                                                                                                      | Sets status to `paused`: no new work orders are recruited after the current task.                                                                                                                                                                                                                     |
| `status`   | —                                                                                                                                                                      | Prints current round, phase, status, task counts and notes as JSON.                                                                                                                                                                                                                                   |
| `audit`    | `[show]` · `record --axis <eje> --file <archivo[:línea]> [--severity P1\|P2\|P3] [--rule <regla>] [--issue N]` · `update --fp <huella> --status fixed\|wontfix\|known` | Audit ledger (#350). `record` stores a stable fingerprint `axis\|file\|line\|rule` and returns `new`, `known` or `regressed`; `known` findings must not become new issues. `show` returns per-axis coverage, the decreasing per-round budget and the convergence signal consumed by the canvas panel. |
| `next`     | `[--dry]`                                                                                                                                                              | Emits the pending work orders of the current phase as JSON: claimable `tasks` plus a `blocked` list (issues whose dependencies are not done yet) during `implement`. `--dry` returns an in-memory preview and never writes.                                                                           |
| `resume`   | `[--dry]`                                                                                                                                                              | Read-only continuation manifest (#347): round/phase, open issues grouped by audit axis, ledger coverage and gaps, remaining budget, open PRs and the next work order. `--json` prints the manifest; otherwise a paste-ready continuation prompt that flags covered axes so a handoff does not re-audit them. Never writes state. |
| `complete` | `<taskId> [--force\|--fail]`                                                                                                                                           | Marks a work order done. Requires `results/<taskId>.md` to exist **and be non-empty** (write the report first); `--force` closes without it; `--fail` marks the task failed (never re-claimed; the phase keeps going).                                                                                |
| `pr`       | `<taskId> <url>`                                                                                                                                                       | Registers the PR opened for a task. Required so PR feedback (reviews/comments/threads) can be consumed before the task closes.                                                                                                                                                                        |
| `prs`      | `[--dry]`                                                                                                                                                              | Prints the open PR train ordered by dependency wave with readiness (`merged`, `closed`, `draft`, `conflict`, `behind`, `waiting_checks`, `waiting_review`, `ready`, `unknown`), blocking reason, merge plan and safe-rebase hint. Read-only; `--dry` skips the gh reads.                              |
| `merge`    | `<pr> [--yes\|--auto] [--squash\|--rebase] [--no-delete-branch]`                                                                                                       | Plans a merge for a `ready` PR (always with an explicit `--repo`; never `--admin`/`--no-verify`). Without `--yes`/`--auto` it only prints the command. `--auto` uses native auto-merge (or set `state.auto_merge`).                                                                                   |
| `migrate`  | `[--dry] [--yes]`                                                                                                                                                      | Versioned state migration. `--dry` prints the plan; without `--yes` nothing is written; `--yes` writes a redacted `state.json.bak-<ts>` (mode 0600) and applies the v2 schema. Idempotent and non-destructive.                                                                                        |
| `claim`    | `<key> [--owner O] [--ttl S]`                                                                                                                                          | Acquires an exclusive local claim (`issue-<n>` or `task-<id>`) so two processes cannot run the same work. Denial exits 3. `--dry` previews without acquiring.                                                                                                                                         |
| `renew`    | `<key> --attempt <token> [--ttl S]`                                                                                                                                    | Renews the TTL (heartbeat) of a held claim. The token invalidates stale holders.                                                                                                                                                                                                                      |
| `release`  | `<key> --attempt <token>`                                                                                                                                              | Releases a held claim (also released on shutdown). A superseded attempt cannot release the new holder's claim.                                                                                                                                                                                        |
| `claims`   | —                                                                                                                                                                      | Lists active claims (read-only).                                                                                                                                                                                                                                                                      |
| `idea`     | `"<text>"`                                                                                                                                                             | Appends a user seed to `state.seeds` (`status: new`). The next `plan` phase decomposes it into issues (label `user-idea`, `origin: user`). Never starts a round by itself.                                                                                                                            |
| `intake`   | —                                                                                                                                                                      | Read-only repo ingestion: `gh issue list` / `gh pr list` (open, ≤200) and Project items (when configured) stored in `state.inventory`. Resilient: a failing source degrades to `[]` with a note. `discover`/`plan` use it to continue open work and avoid duplicate issues.                           |
| `issues`   | `[--dry]`                                                                                                                                                              | Mechanical phase execution: `gh issue create` from `.software-factory/issues-draft.json` + `gh project item-add` + dependency wiring. Draft items carrying a real numeric `number` are **adopted** (recorded without creating). `--dry` previews only.                                                |
| `advance`  | `[--dry]`                                                                                                                                                              | Moves the factory to the next phase (and round). `--dry` returns the transition that would happen.                                                                                                                                                                                                    |
| `serve`    | —                                                                                                                                                                      | Starts the standalone HTTP server (see below; delegates to `server.mjs`).                                                                                                                                                                                                                             |

> **GitHub Project link**: When `state.project_id` is set (numeric or `PVT_` node ID),
> `sf intake` also ingests Project items into `state.inventory.project`.
> See [`docs/project-link.md`](project-link.md) for how to link and verify.

### Simulation rules

- `--dry` and `--dry-run` are accepted **only** by `next`, `resume`, `advance`, `issues`, `claim`,
  `claims`, `prs` and `migrate`.
  Every other command rejects the flag with exit 2 before writing anything.
- Dry runs never call `gh`, never touch `state.json`/`events.log`, and preview issues
  are numbered from 901 upward so they cannot collide with real issues.
- `implement` is **merge-first WIP=1**: `next` emits one issue at a time, and a dependency
  only counts as satisfied when its PR is merged into the target base and verified
  (`issue.delivery.state === "merged"`). API failures degrade to `unknown`, which blocks.

## HTTP server — `server.mjs`

```
node server.mjs [--repo <path>] [--port N] [--allow-repo <path>]... [--allow-host <host>]...
```

Serves the canvas UI plus a small JSON API. `--port 0` picks a free port (the chosen
port is printed on stdout). All state endpoints require the CSRF token.

### Authentication

| Endpoint                                                                                                                                               | Auth                                                                             |
| ------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------- |
| `GET /` , `GET /ui.mjs`, `GET /app.mjs`, `GET /styles.css`, `GET /runner/lib/graph.mjs`, `GET /runner/lib/sub-issues.mjs`, `GET /runner/lib/views.mjs` | none (static assets)                                                             |
| `GET /token`                                                                                                                                           | none — returns the CSRF token for the session                                    |
| `POST /events-ticket`                                                                                                                                  | header `x-sf-token: <token>` — issues a short-lived ticket for `GET /events` (see below) |
| `GET /state`, `GET /board`, `GET /graph`, `GET /order`, `GET /events`, `POST /action`                                                                  | header `x-sf-token: <token>` (or `?ticket=<ticket>` query param on `GET /events` for SSE) |

A missing/invalid token yields `401` (`sf_csrf_token_invalido` on non-`/action` paths)
or `403` on `/action`.

### SSE tickets (`POST /events-ticket`)

`EventSource` cannot send headers, so instead of putting the instance token in the
query string the canvas exchanges it for a short-lived ticket:

```
POST /events-ticket
Header: x-sf-token: <token>

→ 200 { "ticket": "<ticket>", "expires_in": 900 }
```

- **TTL**: 15 minutes (`expires_in` is in seconds). Tickets are multi-use within
  the TTL so `EventSource` can retry the same URL; they expire on their own and
  are purged when a new one is issued.
- Use the ticket as the only credential for the stream: `GET /events?ticket=<ticket>`.
  When `?ticket=` is present it is the only credential accepted — an invalid ticket
  does not fall back to the token.
- Tickets only open `/events` (read-only); they do not depend on a specific repo.
- The legacy `?token=` fallback on `GET /events` has been **removed** (#395):
  `GET /events?token=<valid>` returns `401` `sf_csrf_token_invalido`. Use
  `POST /events-ticket` + `?ticket=` (or the `x-sf-token` header).

### Endpoints

| Endpoint  | Method | Description                                                                          |
| --------- | ------ | ------------------------------------------------------------------------------------ |
| `/state`  | GET    | Full factory state JSON (round, phase, status, tasks, issues, seeds, inventory).     |
| `/board`  | GET    | Kanban columns derived from state (`graph.mjs` is the canonical source).             |
| `/graph`  | GET    | Dependency graph laid out wave-by-wave (Kahn layering with cycle breaking).          |
| `/order`  | GET    | Recommended merge order derived from the dependency graph.                           |
| `/events` | GET    | Server-Sent Events stream of state changes (ticket via `?ticket=`; legacy `?token=` removed → `401`). |
| `/events-ticket` | POST | Exchanges the CSRF token (`x-sf-token`) for a short-lived (15 min) ticket that authorizes `GET /events?ticket=`. |
| `/action` | POST   | Executes a factory action; body is JSON `{ "actionName": "...", "input": { ... } }`. |

### Actions (`POST /action`)

Accepted by `lib/service.mjs` (`applyAction`):

| Action           | Aliases / notes                                                                                                                                                                                      |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `get_state`      | Returns current state.                                                                                                                                                                               |
| `play`           | Sets status `running`.                                                                                                                                                                               |
| `pause`          | Sets status `paused`.                                                                                                                                                                                |
| `init`           | Same semantics as CLI `init` (`force` param for the destructive reset).                                                                                                                              |
| `autofill`       | Fills repo/owner/project fields from `git remote origin` + `gh`.                                                                                                                                     |
| `idea`           | `add_idea` — appends a user seed.                                                                                                                                                                    |
| `intake`         | `run_intake` — read-only repo inventory. The canvas exposes the action under the name `run_intake`; `extension.mjs` maps it to `intake` inside the canvas host and `applyAction` accepts both names. |
| `github_status`  | Live `gh` auth/repo status for the panel.                                                                                                                                                            |
| `import_issues`  | Pulls open issues into the board view, preserving structure: keeps `labels`/`author`, marks issues with an `epic` label as `type: "epic"`, resolves native sub-issue parentage (`GET /issues/N/parent`, best-effort), and adopts the repo's linked Project when the run has none (reports `project.adopted` / `project.available`). Returns `{imported, open, epics, linked}`. |
| `next`           | Emits claimable work orders.                                                                                                                                                                         |
| `resume`         | Read-only continuation manifest (#347); the canvas «Copiar continuación» button copies the paste-ready prompt to the clipboard.                                                                    |
| `create_project` | `gh project create` when the repo has no linked Project, then links it.                                                                                                                              |
| `sync_project`   | Pushes each issue's status to the Project (Backlog/Todo/In Progress/In Review/Done).                                                                                                                 |

## See also

- [`docs/architecture.md`](architecture.md) — component diagram and data flow.
- [`docs/troubleshooting.md`](troubleshooting.md) — common errors and fixes.
- README section **Runner contract (v2 semantics)** — the behavioral guarantees
  (atomic state writes, retry classification, seed cutoff guard, adoption, etc.).
