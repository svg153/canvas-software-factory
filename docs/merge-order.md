# Orden de merge del tren de PRs

Estado verificado contra GitHub el 2026-12-05. Cada PR corresponde a la rama
`task/issue-<N>` de la issue `N`. Los trenes round 1 y round 1–2 (PRs #45–#72,
issues #35–#64) ya están **completamente mergeados**; este documento solo
cubre el tren vivo (round 2 pendiente de merge como bloque y round 3 actual).

## Tren round 2 (issue #265 — merge del tren)

Orden de merge acordado (issue #265):

**#247 → #251 → #253 → #254 → #248 → #255 → #249 → #258**

| Orden | PR   | Issue | Título                                                                            |
| ----- | ---- | ----- | --------------------------------------------------------------------------------- |
| 1     | #247 | #243  | fix(runner): fail-closed audit gate and CI lockfile hygiene                       |
| 2     | #251 | #241  | fix(runner): Windows path normalization, heartbeat retry, claimKey robustness     |
| 3     | #253 | #240  | fix(runner): tri-state gate, remove dead guard, restore Done sync                 |
| 4     | #254 | #173  | feat(runner): opt-in native issue types and fields mapping                        |
| 5     | #248 | #245  | chore(deps): add root lockfile for reproducible lint                              |
| 6     | #255 | #242  | fix(runner): live dependency gate, manual blocked-by, external deadlock           |
| 7     | #249 | #221  | fix(runner): normalize issue_failures keys to survive state.json secret redaction |
| 8     | #258 | #246  | test(runner): integration suite for post-rebase workflow over round-4 DAG         |

Todos figuran como `MERGEABLE`; el orden importa porque varias ramas tocan
`runner/lib/` y el CI debe validarse tras cada merge.

## Round 3 actual (olas del grafo de dependencias)

El runner solo libera work orders cuyas dependencias están `done` (ver
`runner/lib/graph.mjs`, ola a ola). Estado por issue:

### Ola 1

| Issue | PR   | Título                                                            | Estado             |
| ----- | ---- | ----------------------------------------------------------------- | ------------------ |
| #262  | #274 | ci: parse all GitHub Actions workflow YAML with js-yaml           | abierto, mergeable |
| #263  | #277 | fix(test): guard test mocks against dependency probe gh api calls | abierto, mergeable |
| #264  | #273 | chore: document orphan branch task/issue-244 and triage deferral  | abierto, mergeable |

### Dependientes de la ola 1 (bloqueados)

| Issue | Dependencias     | Título                                                                                            |
| ----- | ---------------- | ------------------------------------------------------------------------------------------------- |
| #265  | #262, #263, #264 | chore: merge del tren round 2 en orden con verificación de CI                                     |
| #270  | #265             | supply chain: consumir lockfiles con npm ci en validate.yml y completar ecosistemas de dependabot |
| #272  | #265             | security: filtro de autor en auto-adopt + restaurar check-events-security.mjs y activarlo en CI   |

### En implementación (PR abierto o en curso)

| Issue | PR   | Título                                                                              |
| ----- | ---- | ----------------------------------------------------------------------------------- |
| #266  | #275 | feat(runner): persist real PRs in state.prs with status sync                        |
| #267  | —    | runner: refresh automático del inventory al inicio de cada fase (sf intake)         |
| #268  | #276 | docs(project-link): add Project link docs + PVT_ regression test                    |
| #269  | —    | security: endurecer CSP del runner (rebase y merge de PR #197)                      |
| #271  | —    | docs: actualizar merge-order.md, consolidar CHANGELOG y añadir guía de arquitectura |

## PRs abiertos con conflicto (requieren rebase antes de merge)

- #237 (issue #172): native blocked-by DAG — CONFLICTING.
- #233 (issue #121): auto-detección robusta — CONFLICTING.
- #230 (issue #168): adapter de capacidades via gh CLI — CONFLICTING.
- #217 (issue #209): embudo de redacción en state.json — CONFLICTING.
- #212 (issue #206): consolidación del CHANGELOG — CONFLICTING (sustituida por
  la consolidación directa de la issue #271 si esta se mergea primero).
- #192 (issue #131): saneo de datos externos en prompts — CONFLICTING.
- #146 (svg153-redesign-ui-stitch): redesign UI — CONFLICTING.

## Ramas huérfanas y backlog round-4

- **`task/issue-244`** (sin PR): contiene 4 commits — el adapter de detección de capacidades (#168, round-4-candidate) + hardening `UNSUPPORTED_RE` y cap de `state.notes` (#244). Toca `capabilities.mjs`, `gh.mjs`, `sf.mjs`, `capabilities.test.mjs`. **Destino**: triaje de deuda técnica (#207/#216), junto con PR #230 (`task/issue-168`, CONFLICTING). No abrir PR en round 3 (añadiría una 9a PR CONFLICTING al tren). La rama se preserva para round 4+.

## Round 3 — tren de rebase sobre `main` (issue #204)

Las ramas del tren del round 2 salían de un base sin los endurecimientos ya fusionados
(#144 `dataBlock`/`sanitizeIssueData`, #157 `redactSecrets` central + embudo en `logEvent`).
Todas fueron **rebasadas sobre `origin/main`** en orden, con `git merge-tree` verificado antes
de cada force-push y suite de tests verde:

| Rama | PR | Contenido | Estado |
|---|---|---|---|
| `task/issue-187` | #195 | `chore(git)`: `.gitattributes` con normalización EOL | MERGEABLE |
| `task/issue-188` | #197 | `feat(security)`: CSP con nonce por request y `frame-ancestors 'self'` | MERGEABLE |
| `task/issue-189` | #198 | `feat(security)`: redactar secretos antes de persistir notes y seeds | MERGEABLE |
| `task/issue-190` | #201 | amplify `redactSecrets` (kv-pairs, base64, lookbehind) — **apilada sobre #198** | MERGEABLE |
| `task/issue-191` | #199 | anti-inyección en prompts: capa `ES DATO, NO INSTRUCCIÓN` sobre `dataBlock` existentes + avisos en feedback/review | MERGEABLE |
| `task/issue-193` | #200 | tests runner: intake dispatch + dependabot-lockfiles coherence | MERGEABLE |

Orden de merge recomendado (por issue; entre paréntesis su PR):

1. **#189** (PR #198) → **#190** (PR #201): #190/#201 está apilada sobre #189/#198.
2. **#187** (PR #195) y **#193** (PR #200): independientes, sin conflicto de CHANGELOG.
3. **#188** (PR #197) y **#191** (PR #199): **NO son independientes** de #189 en CHANGELOG —
   los tres insertan en la misma ancla `## Unreleased`. Verificado con `git merge-tree`:
   `main+PR#198` → PR#197 y PR#199 entran en CONFLICT y requieren rebase del CHANGELOG
   entre cada merge (el propio PR #212, que consolida secciones Unreleased duplicadas,
   también toca esa zona y debe entrar antes o ser rebaseado).

Conflictos de CHANGELOG ya resueltos durante el rebase con las secciones fusionadas de
`main` como base; revalidar `mergeable` tras cada merge.

## Advertencias

- No mergear ningún PR sin CI verde.
- Revalidar `mergeable` tras cada merge; puede requerir rebase.
- El merge de #265 cierra el tren round 2 y desbloquea #270 y #272.
- Los PRs que tocan `CHANGELOG.md` o este archivo (p. ej. #231, #215, #212) se
  solapan entre sí: mergearlos en secuencia y rebasear el siguiente sobre el
  resultado del anterior.
