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

| Command    | Args                                       | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ---------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `init`     | `[--force]`                                | Creates `.software-factory/state.json` for round 1, phase `discover`. Refuses (exit 1) if a state file already exists; `--force` is the explicit destructive reset.                                                                                                                                                                                                                                                                                                                                                                              |
| `start`    | —                                          | Sets factory status to `running`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `pause`    | —                                          | Sets status to `paused`: no new work orders are recruited after the current task.                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `status`   | —                                          | Prints current round, phase, status, task counts and notes as JSON.                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `next`     | `[--dry]`                                  | Emits the pending work orders of the current phase as JSON: claimable `tasks` plus a `blocked` list (issues whose dependencies are not done yet) during `implement`. `--dry` returns an in-memory preview and never writes.                                                                                                                                                                                                                                                                                                                      |
| `complete` | `<taskId> [--force\|--fail]`               | Marks a work order done. Requires `results/<taskId>.md` to exist **and be non-empty** (write the report first); `--force` closes without it; `--fail` marks the task failed (never re-claimed; the phase keeps going).                                                                                                                                                                                                                                                                                                                           |
| `pr`       | `<taskId> <url> [--require-close-keyword]` | Registers the PR opened for a task. Required so PR feedback (reviews/comments/threads) can be consumed before the task closes. Reads the PR body and warns when it has **no GitHub closing keyword** (`Closes`/`Fixes`/`Resolves` + `#N`, `owner/repo#N` or the issue URL) — such a PR never closes its issue on merge; the warning is stored as `close_keyword_warning` and surfaced in the feedback work order (#369). `--require-close-keyword` turns that warning into a failure (exit 1, nothing recorded). Body unreadable ⇒ no assertion. |
| `idea`     | `"<text>"`                                 | Appends a user seed to `state.seeds` (`status: new`). The next `plan` phase decomposes it into issues (label `user-idea`, `origin: user`). Never starts a round by itself.                                                                                                                                                                                                                                                                                                                                                                       |
| `intake`   | —                                          | Read-only repo ingestion: `gh issue list` / `gh pr list` (open, ≤200) and Project items (when configured) stored in `state.inventory`. Resilient: a failing source degrades to `[]` with a note. `discover`/`plan` use it to continue open work and avoid duplicate issues.                                                                                                                                                                                                                                                                      |
| `issues`   | `[--dry]`                                  | Mechanical phase execution: `gh issue create` from `.software-factory/issues-draft.json` + `gh project item-add` + dependency wiring. Draft items carrying a real numeric `number` are **adopted** (recorded without creating). `--dry` previews only.                                                                                                                                                                                                                                                                                           |
| `advance`  | `[--dry]`                                  | Moves the factory to the next phase (and round). `--dry` returns the transition that would happen.                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `serve`    | —                                          | Starts the standalone HTTP server (see below; delegates to `server.mjs`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |

> **GitHub Project link**: When `state.project_id` is set (numeric or `PVT_` node ID),
> `sf intake` also ingests Project items into `state.inventory.project`.
> See [`docs/project-link.md`](project-link.md) for how to link and verify.

### Simulation rules

- `--dry` and `--dry-run` are accepted **only** by `next`, `advance` and `issues`.
  Every other command rejects the flag with exit 2 before writing anything.
- Dry runs never call `gh`, never touch `state.json`/`events.log`, and preview issues
  are numbered from 901 upward so they cannot collide with real issues.

## HTTP server — `server.mjs`

```
node server.mjs [--repo <path>] [--port N] [--allow-repo <path>]... [--allow-host <host>]...
```

Serves the canvas UI plus a small JSON API. `--port 0` picks a free port (the chosen
port is printed on stdout). All state endpoints require the CSRF token.

### Authentication

| Endpoint                                                                                | Auth                                                                             |
| --------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `GET /` , `GET /ui.mjs`, `GET /app.mjs`, `GET /styles.css`, `GET /runner/lib/graph.mjs` | none (static assets)                                                             |
| `GET /token`                                                                            | none — returns the CSRF token for the session                                    |
| `GET /state`, `GET /board`, `GET /graph`, `GET /order`, `GET /events`, `POST /action`   | header `x-sf-token: <token>` (or `?token=` query param on `GET /events` for SSE) |

A missing/invalid token yields `401` (`sf_csrf_token_invalido` on non-`/action` paths)
or `403` on `/action`.

### Endpoints

| Endpoint  | Method | Description                                                                      |
| --------- | ------ | -------------------------------------------------------------------------------- |
| `/state`  | GET    | Full factory state JSON (round, phase, status, tasks, issues, seeds, inventory). |
| `/board`  | GET    | Kanban columns derived from state (`graph.mjs` is the canonical source).         |
| `/graph`  | GET    | Dependency graph laid out wave-by-wave (Kahn layering with cycle breaking).      |
| `/order`  | GET    | Recommended merge order derived from the dependency graph.                       |
| `/events` | GET    | Server-Sent Events stream of state changes (token via header or `?token=`).      |
| `/action` | POST   | Executes a factory action; body is JSON `{ action, ...params }`.                 |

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
| `import_issues`  | Pulls open issues into the board view.                                                                                                                                                               |
| `next`           | Emits claimable work orders.                                                                                                                                                                         |
| `create_project` | `gh project create` when the repo has no linked Project, then links it.                                                                                                                              |
| `sync_project`   | Pushes each issue's status to the Project (Backlog/Todo/In Progress/In Review/Done).                                                                                                                 |

## See also

- [`docs/architecture.md`](architecture.md) — component diagram and data flow.
- [`docs/troubleshooting.md`](troubleshooting.md) — common errors and fixes.
- README section **Runner contract (v2 semantics)** — the behavioral guarantees
  (atomic state writes, retry classification, seed cutoff guard, adoption, etc.).
