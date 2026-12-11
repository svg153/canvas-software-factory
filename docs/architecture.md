# Architecture Guide

How the Software Factory is put together: components, data flow, and where state lives.

## Component overview

```mermaid
graph TD
    subgraph Canvas["Canvas extension (browser)"]
        UI["index.html + app.mjs<br/>(shell, SSE, dock panels)"]
        UIM["ui.mjs<br/>(board/graph/order mirroring)"]
    end

    subgraph Host["Canvas host (Copilot App)"]
        EXT["extension.mjs<br/>(canvas actions: run_intake → intake, ...)"]
    end

    subgraph Runner["Runner (Node, dependency-free)"]
        SVC["lib/service.mjs<br/>(applyAction dispatch)"]
        STATE["lib/state.mjs<br/>(PHASES, atomic state.json)"]
        GRAPH["lib/graph.mjs<br/>(waves, kanban, merge order — canonical)"]
        GH["lib/gh.mjs<br/>(gh CLI wrapper, exit-code judging)"]
        GIT["lib/git.mjs"]
        PROMPTS["lib/prompts.mjs<br/>(work orders per phase)"]
        HARNESS["lib/harnesses.mjs + lib/adapters/<br/>(headless run adapters)"]
    end

    subgraph Standalone["Standalone mode"]
        SRV["server.mjs + lib/http.mjs<br/>(HTTP API, CSRF token, SSE)"]
    end

    CLI["sf.mjs (CLI)<br/>init/next/complete/pr/idea/intake/..."]
    AGENT["Copilot agent<br/>(engine: executes work orders)"]
    SKILL["skills/software-factory/SKILL.md<br/>(loop contract)"]
    REPO["Target repo<br/>.software-factory/ (state.json, events.log, results/)"]
    GITHUB["GitHub (gh CLI)<br/>issues · PRs · Project board"]

    UI -->|"session.send (play)"| AGENT
    UI --> EXT
    EXT --> SVC
    SRV --> SVC
    SVC --> STATE
    SVC --> GRAPH
    SVC --> GH
    SVC --> GIT
    CLI --> STATE
    CLI --> GH
    CLI --> PROMPTS
    PROMPTS --> CLI
    AGENT -->|"node sf.mjs next/complete/pr"| CLI
    AGENT --> SKILL
    GH --> GITHUB
    STATE --> REPO
```

## Pieces

| Piece             | File(s)                                         | Role                                                                                                                                                                                                                                    |
| ----------------- | ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Canvas UI         | `index.html`, `app.mjs`, `ui.mjs`, `styles.css` | GitHub-Project-style panel: pipeline stepper, tasks, seeds, kanban board, dependency graph, merge order, GitHub view, intake, log, toasts. Talks to state via SSE (`/events`) and dispatches user intents as canvas actions.            |
| Canvas host       | `extension.mjs`                                 | Registers the canvas actions the App exposes (`run_intake`, `init`, `play`, `pause`, `create_project`, `sync_project`, `github_status`, `import_issues`, `autofill`, `add_idea`) and maps them onto `service.applyAction`.              |
| Action service    | `lib/service.mjs`                               | Single dispatch point (`applyAction`) shared by the canvas host and the standalone HTTP server.                                                                                                                                         |
| State machine     | `lib/state.mjs`                                 | `PHASES = discover → plan → grill → issues → implement → review`; atomic `state.json` writes (temp file + rename).                                                                                                                      |
| Graph logic       | `lib/graph.mjs`                                 | Canonical dependency resolution: Kahn wave layering with cycle breaking, claimable/blocked gating, kanban column derivation, merge order. `ui.mjs` mirrors it for the browser.                                                          |
| Work orders       | `lib/prompts.mjs`                               | Phase-specific prompts emitted by `next` (anti-injection wrapping of issue data, feedback-consumption steps, result-file paths).                                                                                                        |
| Audit ledger      | `lib/audit.mjs`                                 | Stable finding fingerprints (`axis\|file\|line\|rule`), per-axis coverage, decreasing per-round budget and convergence signal. Served to the browser as `/runner/lib/audit.mjs` so the canvas does not duplicate the derivation (#350). |
| Audit contracts   | `lib/contracts.mjs`                             | Pure per-axis audit result contract (required sections + `file:line` evidence); `complete` rejects non-conforming discover/review/axis reports (#348, [audit-convergence.md](audit-convergence.md) F3). |
| GitHub wrapper    | `lib/gh.mjs`                                    | Runs `gh` with `owner/name` validation; judges success by exit code only; issue creation with transient/deterministic failure classification and bounded retries.                                                                       |
| CLI               | `sf.mjs`                                        | The command surface documented in [`api.md`](api.md); owns the mechanical `issues` phase and wave gating of `implement`.                                                                                                                |
| Standalone server | `server.mjs`, `lib/http.mjs`                    | Serves the canvas + JSON API (`/state`, `/board`, `/graph`, `/order`, `/events`, `/action`, `/token`) with CSRF protection, for use without the Copilot App.                                                                            |
| Headless adapters | `lib/harnesses.mjs`, `lib/adapters/`            | Run the loop outside the App (see [`docs/harnesses.md`](harnesses.md)).                                                                                                                                                                 |
| Skill             | `skills/software-factory/SKILL.md`              | The contract the agent follows while executing work orders.                                                                                                                                                                             |

## Data flow

1. **Start**: `init` (CLI or canvas) creates `<repo>/.software-factory/state.json`;
   `start`/Play sets status `running`.
2. **Work orders**: the agent calls `next`; the runner emits pending tasks for the
   current phase. During `implement`, only dependency-wave-claimable issues are
   released; blocked ones appear in `blocked`.
3. **Execution**: the agent (cognitive engine) does the work, writes
   `results/<taskId>.md`, opens a PR (`Closes #n`), registers it with `pr`, consumes
   GitHub feedback, then `complete`s the task.
4. **Mechanical phases**: `issues` runs entirely in the runner (`gh issue create` +
   Project wiring); `advance` moves phases/rounds. The runner owns seed lifecycle
   transitions and retry state — the agent never edits `state.json` directly.
5. **UI sync**: the canvas subscribes to `/events` (SSE) and re-renders pipeline,
   board, graph and merge order from state; `sync_project` pushes statuses to the
   GitHub Project.

## State layout (`<repo>/.software-factory/`)

| Path                  | Content                                                                                                                                         |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `state.json`          | Atomic factory state: `round`, `phase`, `status`, `tasks`, `issues`, `seeds`, `inventory`, `audit` (finding ledger), `issue_failures`, `notes`. |
| `events.log`          | Append-only event log.                                                                                                                          |
| `issues-draft.json`   | Plan/grill output consumed by the `issues` phase.                                                                                               |
| `results/<taskId>.md` | Agent report required (non-empty) to `complete` a task.                                                                                         |
| `pending/`            | Work-order files emitted by `next`.                                                                                                             |

`.software-factory/` must be gitignored in the target repo (work orders and results
can contain repo content).

## See also

- [`docs/api.md`](api.md) — CLI and HTTP reference.
- [`docs/troubleshooting.md`](troubleshooting.md) — common errors.
- [`docs/harnesses.md`](harnesses.md) — headless harness configuration.
- [`docs/merge-order.md`](merge-order.md) — merge-order execution record per round.
- [`docs/audit-convergence.md`](audit-convergence.md) — convergence plan; F3 documents the per-axis audit contract enforced by `lib/contracts.mjs`.
- README section **Runner contract (v2 semantics)**.
