# Triage de deuda — Round 3 (Issue #207)

**Fecha**: 2026-12-05 · **Issue**: [#207](https://github.com/svg153/canvas-software-factory/issues/207)

## PRs grandes abiertos sin revisar (5 PRs)

| PR   | Issue                    | Decisión        | Evidencia                                                                                                                                                                | ¿Cerrado?  |
| ---- | ------------------------ | --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------- |
| #123 | #112 ESLint/Prettier     | **CLOSE**       | `eslint.config.mjs` + `.prettierrc.json` en main vía PR #154 (`01ca820`)                                                                                                 | ✅         |
| #139 | #121 auto-detección repo | **CLOSE**       | Funcionalidad en main: auto-detección en el canvas vía #111 (`87312d0`), módulo `repo-detect.mjs` en main vía #145 (`4ceb9a9`) y suite de regresión vía #183 (`d414e57`) | ✅         |
| #146 | #113 redesign UI Stitch  | **KEEP/REBASE** | Tokens MD3 (`#FFB2B7`, Outfit/Geist) y CSP fonts NO en main; el rediseño de main (#107) es otra dirección                                                                | ❌ abierto |
| #149 | #114 runtime-bugs        | **KEEP/REBASE** | `docs/runtime-bugs.md` no existe en main; `docs/troubleshooting.md` no cubre bug #134                                                                                    | ❌ abierto |
| #196 | #132 allowlist scope     | **CLOSE**       | #132 implementado en main vía `4ceb9a9` (#145): boundary en `allowlist.mjs` + `updateState`/`sameIssue` en `service.mjs`                                                 | ✅         |

## Issue #194: Sincronización linaje 4-dic

Orden de merge 17/17 confirmado en `git log origin/main` (e6ae999→d87a4bb). Quedaba solo el Project sync (mecánico). **Cerrada como completed**.

## Serie Graph-first #162–#182 (21 issues)

### Cerradas como tracking (6)

Los contenedores (epic + fases) se cierran porque sus tareas hijas (#168–#182) son las accionables y quedaron etiquetadas para round 4.

| Issue                                                    | Decisión                                     |
| -------------------------------------------------------- | -------------------------------------------- |
| #162 Epic: GitHub-native incremental delivery            | CERRADO tracking (hijas #168–#182)           |
| #163 Fase 0: GitHub capabilities y compatibility adapter | CERRADO tracking (hija #168 AVANZAR)         |
| #164 Fase 1: Native GitHub roadmap                       | CERRADO tracking (hijas #169/#170/#172/#173) |
| #165 Fase 2: Merge-first delivery                        | CERRADO tracking (hijas #171/#174/#176/#177) |
| #166 Fase 3: Graph-first Canvas y rollout                | CERRADO tracking (hijas #178/#179/#180)      |
| #167 Fase 4: Optional native enhancements                | CERRADO tracking (hijas #175/#181/#182)      |

### Candidatas a work order de round 4 — AVANZAR (15)

Se etiquetaron con `round-4-candidate` (FBCA04).

| #   | Título                                       | Evidencia clave                                               |
| --- | -------------------------------------------- | ------------------------------------------------------------- |
| 168 | Capability discovery / compatibility adapter | 0 sondas de capacidades en runner/lib                         |
| 169 | Sub-issues nativas                           | 0 referencias; jerarquía solo en state.json                   |
| 170 | Statuses nativos, Project opcional           | ~98 matches de projects en runner; planning-statuses no leído |
| 171 | Claim local + checkout                       | Solo state.json.lock (state.mjs:97)                           |
| 172 | DAG blocked-by nativo                        | 0 issue-dependencies                                          |
| 173 | Issue types y fields                         | Tipo lógico solo en metadata del body                         |
| 174 | Reconciliar PRs / merge-verified             | depSatisfied usa hechos locales                               |
| 175 | relates-to / duplicate                       | 0 referencias en runner                                       |
| 176 | WIP=1 merge-first                            | Flujo por olas sin gate merge→unlock                          |
| 177 | Feedback + merge nativo + trenes             | Base parcial `sf pr` (PR #102)                                |
| 178 | Plan incremental en skills                   | Skills planifican por batches                                 |
| 179 | Grafo/árbol vistas primarias                 | Kanban es vista principal hoy                                 |
| 180 | Migración estado legacy + E2E                | Sin version de state.json                                     |
| 181 | Boards/saved views eval                      | Preview 2026-11-23 sin evaluar                                |
| 182 | Spike Kojo goals/replay                      | Verificación = reporte no vacío; sin ADR                      |

### Obsoletas: 0

## Resumen

- **PRs cerrados**: #123, #139, #196 (3 de 5, contenido cubierto por main).
- **PRs abiertos**: #146, #149 (valiosos, requieren rebase sobre main).
- **Issue #194**: cerrada (merge 17/17 ejecutado).
- **Graph-first**: 15 candidatas round 4 (etiquetadas), 6 cerradas como tracking, 0 obsoletas.
