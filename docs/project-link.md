# GitHub Project link (state.project_id)

The factory can link a **GitHub Project V2** board to a repository so the Project
gains visibility of the factory's work and the factory gains visibility of the
Project's items. The link is recorded in `state.json` as `project_id` (a Project
number like `13`, or a GraphQL node id like `PVT_kwHOAIxCX84Bp5V5`) together with
`project_owner` (the user/org/team that owns the Project; defaults to the repo owner).

## It is optional — and stays optional

Linking a Project was made **strictly optional** in #170 / PR #232 ("make Projects
optional"):

- A Project is **never created automatically**. It is only created by the explicit
  `create_project` canvas action (`gh project create` + `gh project link`).
- Project operations are **capability-gated** (`projectsV2` probe, #168): if the
  account cannot read/write Projects, the factory degrades gracefully and the link
  stays empty.
- `project_id` being empty is a valid, fully supported state. Nothing in the core
  loop requires a Project.

## What the link improves (visibility, not authority)

When `state.project_id` is set:

- **`sf intake`** also ingests Project items into `state.inventory.project`
  (`gh project item-list <project_id> --owner <project_owner>`), so `discover`/`plan`
  can see work already tracked on the board. See the `intake` row in [api.md](api.md).
- **`sync_project`** can push each issue's status to the Project's `Status` field
  (Backlog / Ready / In progress / In review / Done), giving the board a live mirror
  of factory progress.

## The Project is not the source of truth

The canonical source of truth for the factory is the **issue graph**
(`lib/graph.mjs` + `state.issues`), not the Project. The Project is a *view* that the
factory mirrors into and reads from; it never drives phase transitions, wave ordering,
or task claiming. Do not treat the Project as authoritative — treat it as a
convenience mirror that improves visibility.

## How to link and verify

1. **Link at init:** `sf.mjs init <repo> --repo owner/name --project <id-or-PVT> --project-owner <owner>`.
2. **Or link later** via the canvas `create_project` action, or set `project_id`
   directly in `.software-factory/state.json`.
3. **Verify:** run `sf.mjs intake <repo>` and confirm `inventory.project` has a
   count `> 0` (and `state.project_id` is no longer empty).

A linked Project improves visibility; it does not change how the loop runs.