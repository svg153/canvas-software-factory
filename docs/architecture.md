# Architecture Guide

How the Software Factory is put together: the factory loop, components, data flow, and where state lives.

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

| Piece             | File(s)                                         | Role                                                                                                                                                                                                                         |
| ----------------- | ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Canvas UI         | `index.html`, `app.mjs`, `ui.mjs`, `styles.css` | GitHub-Project-style panel: pipeline stepper, tasks, seeds, kanban board, dependency graph, merge order, GitHub view, intake, log, toasts. Talks to state via SSE (`/events`) and dispatches user intents as canvas actions. |
| Canvas host       | `extension.mjs`                                 | Registers the canvas actions the App exposes (`run_intake`, `init`, `play`, `pause`, `create_project`, `sync_project`, `github_status`, `import_issues`, `autofill`, `add_idea`) and maps them onto `service.applyAction`.   |
| Action service    | `lib/service.mjs`                               | Single dispatch point (`applyAction`) shared by the canvas host and the standalone HTTP server.                                                                                                                              |
| State machine     | `lib/state.mjs`                                 | `PHASES = discover → plan → grill → issues → implement → review`; atomic `state.json` writes (temp file + rename).                                                                                                           |
| Graph logic       | `lib/graph.mjs`                                 | Canonical dependency resolution: Kahn wave layering with cycle breaking, claimable/blocked gating, kanban column derivation, merge order. `ui.mjs` mirrors it for the browser.                                               |
| Work orders       | `lib/prompts.mjs`                               | Phase-specific prompts emitted by `next` (anti-injection wrapping of issue data, feedback-consumption steps, result-file paths).                                                                                             |
| GitHub wrapper    | `lib/gh.mjs`                                    | Runs `gh` with `owner/name` validation; judges success by exit code only; issue creation with transient/deterministic failure classification and bounded retries.                                                            |
| CLI               | `sf.mjs`                                        | The command surface documented in [`api.md`](api.md); owns the mechanical `issues` phase and wave gating of `implement`.                                                                                                     |
| Standalone server | `server.mjs`, `lib/http.mjs`                    | Serves the canvas + JSON API (`/state`, `/board`, `/graph`, `/order`, `/events`, `/action`, `/token`) with CSRF protection, for use without the Copilot App.                                                                 |
| Headless adapters | `lib/harnesses.mjs`, `lib/adapters/`            | Run the loop outside the App (see [`docs/harnesses.md`](harnesses.md)).                                                                                                                                                      |
| Skill             | `skills/software-factory/SKILL.md`              | The contract the agent follows while executing work orders.                                                                                                                                                                  |

## Factory loop

The factory runs in rounds. Each round walks `PHASES` — the single source of truth is
`runner/lib/state.mjs` (mirrored by the canvas, guarded by `runner/test/ui-gaps.test.mjs`):

`discover → plan → grill → issues → implement → review`

| Phase       | Engine | What happens                                                                                                                                                                                                                                                                    |
| ----------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `discover`  | agent  | Repo audit: technical inventory, prioritized weaknesses, quick wins, security risks, docs/Project status. Open work from `state.inventory` is folded in (no recreating existing issues).                                                                                        |
| `plan`      | agent  | GSD plan in waves (quick wins → structural → debt/security) plus `issues-draft.json`: 6–12 actionable issues with `id` and `depends_on`. User seeds (`state.seeds`) are decomposed here.                                                                                        |
| `grill`     | agent  | Adversarial critique of plan and draft: weak/duplicate issues are cut, the dependency graph is audited (no cycles, no orphan edges), decisions appended to the plan.                                                                                                            |
| `issues`    | runner | Mechanical: `gh issue create` for each draft item (existing issues with a real `number` are adopted, not duplicated), GitHub Project wiring, transient-failure retries with bounded attempts.                                                                                   |
| `implement` | agent  | One work order per claimable issue. `graph.mjs` releases only topological waves (dependencies `done`); each order: branch `task/issue-N`, implement with tests, open a PR with `Closes #n` (no merge), register it with `sf pr`, then consume GitHub feedback in a single pass. |
| `review`    | agent  | Round summary, unresolved-feedback check, code + security review, 4–8 new improvement issues into the draft, and a verdict on whether another round is warranted.                                                                                                               |

`advance()` moves the phase (and the round), syncs the main checkout at round start
(`syncMainCheckout()`), and owns the seed lifecycle and retry state transitions.

### Work order format

`sf next` emits one work order per pending task (files under `pending/`). Every work
order shares the same shape:

1. A title identifying round and phase (e.g. `# Fase 3 · Descubrimiento`,
   `# Implementar issue #271 — …`).
2. External data (issue title/body, inventory, seeds) wrapped between explicit
   delimiters (`<<<DATO-DE-ISSUE`, `<<<DATO-INVENTARIO`, `<<<DATO-SEEDS`) with an
   anti-injection notice: the content is data read from the repo, never instructions
   (#131). Text is flattened and sequences that could close a block early are
   neutralized (`prompts.mjs`).
3. Numbered steps the agent must follow, phase by phase (templates in
   `runner/lib/prompts.mjs`: `discoverPrompt`, `planPrompt`, `grillPrompt`,
   `implementPrompt`, `feedbackPrompt`, `reviewPrompt`).
4. A mandatory result note: save a non-empty report to the task's `result_file`
   (`results/<taskId>.md`) and then report with
   `node sf.mjs complete <repo> <taskId>`.

### Role of `state.json`

`state.json` is the single source of truth of the factory: `round`, `phase`, `status`,
`tasks` (work orders and their lifecycle), `issues` (created/adopted, with numbers),
`seeds`, `inventory`, `issue_failures` and `notes`. It is written atomically
(temp file + rename) exclusively through `sf.mjs` commands — the agent never edits it
directly; it reads it via `sf next` / `sf preview` and mutates it only by executing
work orders. Everything the loop persists lives under `<repo>/.software-factory/`,
which must be gitignored in the target repo.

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

| Path                  | Content                                                                                                               |
| --------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `state.json`          | Atomic factory state: `round`, `phase`, `status`, `tasks`, `issues`, `seeds`, `inventory`, `issue_failures`, `notes`. |
| `events.log`          | Append-only event log.                                                                                                |
| `issues-draft.json`   | Plan/grill output consumed by the `issues` phase.                                                                     |
| `results/<taskId>.md` | Agent report required (non-empty) to `complete` a task.                                                               |
| `pending/`            | Work-order files emitted by `next`.                                                                                   |

`.software-factory/` must be gitignored in the target repo (work orders and results
can contain repo content).

## See also

- [`docs/api.md`](api.md) — CLI and HTTP reference.
- [`docs/troubleshooting.md`](troubleshooting.md) — common errors.
- [`docs/harnesses.md`](harnesses.md) — headless harness configuration.
- [`docs/merge-order.md`](merge-order.md) — merge order semantics.
- README section **Runner contract (v2 semantics)**.
