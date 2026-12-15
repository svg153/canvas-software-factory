# Projections version policy — supported CLI versions and pack compatibility

This document defines the supported-version policy for the `projections` CLI
(githubnext/projections) as used by Canvas Software Factory, and records the
evaluation of a folder-layout Projection Pack compatible with v0.6.0. It is
referenced from [`docs/projection-packs.md`](projection-packs.md) and
[`docs/projections-pilot.md`](projections-pilot.md).

## 1. Supported CLI versions

| Version | Status                                      | Where it is bound                                                                                                                                                                                                                              | Reproducibility                                                                                                                                        |
| ------- | ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `0.4.0` | **Frozen** — historical + Phase E demo      | The pending signed `factory-demo` architecture contract (Phase E approval package) binds tool version `0.4.0` and its binary digest. The demo run completes on this pinned version; the contract is never re-signed or upgraded automatically. | Pinned binary digest `BE5BAA26…` (approval package §3). Keep reproducible.                                                                             |
| `0.5.0` | **Superseded** — historical canary evidence | Canary PR #454 and run 49047476202 (tag `cad59273…`). Evidence manifests and extraction digests from this version stay as-is.                                                                                                                  | Tag SHA + `.sha256` assets. Do not regenerate historical evidence.                                                                                     |
| `0.6.0` | **Current production**                      | `projections-pilot.yml` (producer) and `projections-pull-request.yml` (native consumer via the upstream reusable workflow).                                                                                                                    | Tag SHA `c0d19fff983fc14f23d59643c0fb99c5ca608dd9`; asset digests verified (windows `5fc2eea0…`, linux `d8a3851c…`, `dist-manifest.json` `6b7320b8…`). |

## 2. Pinning rules

- **Never reference a mutable ref** (`@main`, `@v0` without SHA) in productive
  workflows. Pin the action and any reusable workflow to the release tag's
  commit SHA, pass the explicit `version:` input, and verify asset digests.
- Upgrades are deliberate: a new supported version is added to the table above
  only after local validation of the pinned binary and the workflow wiring.
- Downstream repositories pin independently (Future Family Flow #1800,
  AcademyVerso #214). Each repo records its own last-validated version; the
  policy here does not force an upgrade on them.

## 3. Contract reproducibility

- Signed contracts (Ed25519 raw detached) bind the tool version and digests
  **per contract**. A version upgrade never re-signs or mutates an existing
  contract; a changed plan, draft or base blocks the run and requires a new
  owner approval.
- Historical fixtures, evidence manifests and digests (`intent-fixtures/`,
  canary artifacts, extraction JSONs) are never rewritten by a version bump.
- Structural rule exceptions are never silently re-recorded: rule file content
  changes require an explicit, reviewed change with new checksums.

## 4. Folder-layout pack evaluation (v0.6.0)

Current state after the layout migration (#455):

- The repo's own projections already live in the folder layout
  `.github/projections/<id>/projection.json`, which v0.6.0 discovers natively.
- `projection-packs/factory-core@0.2.0` still declares `compatibleCli:
projections 0.4.0` and its `files[]` targets are the legacy flat paths
  (`.github/projections/<id>.json`). It stays as the **legacy pack**: frozen,
  reproducible, kept for historical installs and downstream consumers that
  still target 0.4.0.

Proposal evaluated (not yet shipped): `factory-core@0.3.0`

- `compatibleCli: projections 0.6.0`, folder-layout targets
  (`.github/projections/<id>/projection.json`).
- `files[]` entries repoint target→source 1:1; checksums are recomputed only
  over unchanged content, so identical bytes keep identical digests.
- `factory-pipeline.rules.yaml` keeps its current checksum unless the rule
  content itself changes in a reviewed edit (§3).
- 0.2.0 remains published alongside it; both packs are installable, and no
  fixture or evidence manifest is regenerated.

**Decision:** evaluation recorded here; shipping `0.3.0` is deferred to a
separate change once the pack install/verify path documented in
[`docs/projection-packs.md`](projection-packs.md) is verified against
folder-layout targets and a 0.6.0 binary.

## 5. Non-goals

- No automatic version migration of pending contracts or active demos.
- No re-signing, no digest rewriting, no `enforce --record`.
- No adoption of unreleased upstream `main` features (tracked in #453):
  #799 viewer security, #1058 APNG export, #1064 discovery, #1057 unified
  revision validation, #1065 shared light/dark layout, #1078 behavioral
  evidence.
