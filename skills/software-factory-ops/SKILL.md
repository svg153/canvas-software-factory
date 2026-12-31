---
name: software-factory-ops
description: "Trigger: ejecutar work orders de Software Factory; continuar el bucle software factory; fase review de la fábrica; playbook operativo software-factory. Playbook operativo reutilizable para ejecutar el bucle Software Factory como motor cognitivo: trabajo fase por fase, review con subagentes, verificación de hallazgos contra origin/main, informe de review y cierre."
license: "MIT"
metadata:
  author: "svg153"
  version: "1.0"
# Kojo model routing
# model_tier: fast → subagentes usan Mimo V2.6 Flash (0.6 cr típico)
# judge.model_tier: strong → goal critic usa GLM 5.3 (11.5 cr)
model_tier: fast
judge:
  model_tier: strong
max_steps: 80
---

# Software Factory — Playbook operativo (cómo se trabaja de verdad)

Complementa a la skill `software-factory` (contrato del bucle). Esta skill documenta la
**metodología de ejecución** verificada en producción — la implementación de referencia
pública es [svg153/canvas-software-factory](https://github.com/svg153/canvas-software-factory):
cómo se procesan los work orders, cómo se revisan PRs, qué errores cometidos NO se deben
repetir, y cómo cerrar la sesión.

## 0. Setup y comandos básicos

- Runner: `node "<home>/.copilot/extensions/software-factory/runner/sf.mjs" <cmd> <repoPath>`.
- Comandos: `next` (tareas pendientes), `complete <repoPath> <taskId>` (exige result file
  no vacío), `status`, `pr`, `intake`, `idea`.
- El estado vive en `<repoPath>\.software-factory\`:
  - `state.json` — round/phase/status/tasks/prs/notes (NO está en la raíz del dir).
  - `results\<taskId>.md` — un resultado por tarea (el `result_file` lo da el work order).
  - `issues-draft.json` — draft consumido por la fase `issues` (mecánica, no la trabajes).
- `next` con fase vacía devuelve JSON con `advance` (avanza fase o termina round).
  Si `status: "done"` y `advanced: false` → el bucle terminó (normal al alcanzar
  `max_rounds`): informe final al usuario y cierre de la tarea.
- Estado del repo objetivo: clona a un dir temporal de trabajo (p. ej. `sf-work\<repo>`) para
  diffs/grep de SOLO LECTURA. `git fetch origin main` antes de verificar nada (los clones
  locales quedan rancios y producen hallazgos falsos).

## 1. Trabajo fase por fase

Para cada tarea de `next`: trabajar → escribir `result_file` → `complete`. En orden, sin saltar.

> **Mecánica vigente (round 4 Graph-first)**
> - **WIP=1 merge-first (#176)**: `next` emite UNA sola issue de implement; la siguiente no
>   se programa hasta que la actual esté mergeada (o con disposición autorizada registrada).
>   `wip_limit` es opt-in; el default es 1. Las tareas de feedback de PRs abiertos sí fluyen.
> - **Entrega verificada (#174)**: una dependencia solo se libera con un PR que cierra la
>   issue, mergeado en la base objetivo e integrado (`git merge-base --is-ancestor`).
>   `issue.delivery.state` ∈ `unknown|blocked|implemented|waiting|merged|failed`; solo
>   `merged` libera. API caída ⇒ `unknown` ⇒ bloquea (fail-closed).
> - **PR readiness + merge (#177)**: `sf prs <repo>` lista el PR train en orden de
>   dependencia con readiness y plan de merge; `sf merge <repo> <pr>` NO ejecuta sin
>   `--yes`/`--auto` y nunca usa `--admin`/`--no-verify`.
> - **Plan a nivel roadmap (#178)**: `sf next --dry` incluye `planning_preview` (orden,
>   olas y motivos de bloqueo) **en la fase `implement`**. Replanifica solo lo que falta;
>   no dupliques issues.
> - **Tipos nativos (#173)**: solo con `state.config.graphFirstIssueTypes` o
>   `SF_GRAPH_FIRST_ISSUE_TYPES` + capability `issueTypes` confirmada; sin flag es NOOP.
> - **Relaciones (#175)**: `relates_to`/`duplicate` son informativas; nunca alteran el DAG.

- **discover**: auditoría con evidencia `archivo:línea`, sin edits. Si hay
  `state.inventory` (intake previo), prioriza cerrar lo abierto y NO propongas recrear lo
  que ya existe.
- **Importación con estructura**: la acción `import_issues` (canvas, botón «Importar
  abiertas») vincula las issues abiertas conservando `labels`/`author`, marca las de label
  `epic` como `type: "epic"` (no claimables), resuelve el padre nativo de sub-issues
  (`GET /issues/N/parent`, best-effort) y adopta el Project vinculado del repo si el run no
  tiene uno (`project.adopted`; con varios, `project.available` para elegir en Init). Para
  repos ya organizados (épicas + Project), importa y continúa donde lo dejaron.
- **plan**: estilo GSD; 6–12 issues en el draft JSON con `id`, `title`, `body`, `labels`,
  `depends_on` (grafo real: módulos base antes que consumidores → olas sin conflictos).
  No dupliques issues abiertas (verifícalas con `gh issue list`). Para adoptar una issue
  existente, pon su `number` real; nunca `number` en issues nuevas.
- **grill**: autocrítica sin preguntar al usuario (objeción → respuesta → opción
  recomendada), audita el grafo (sin ciclos, aristas válidas) y ajusta el draft.
- **issues**: NO se trabaja. El runner ejecuta `gh issue create` + project item-add.
- **implement**: una rama `task/issue-<n>` por issue; PR con keyword **`Closes #n`**
  (siempre en inglés, ver §3); gates build/lint/tests del repo pasando; ramas apiladas
  sobre `origin/task/issue-<dep>` cuando la dependencia no esté en base. Subagentes en
  background para paralelismo, uno por issue.
- **review**: ver §2 (el grueso del valor de esta skill).

## 2. Metodología de la fase review

1. **Lanza dos subagentes en background en paralelo**: `code-review` (diffs de los PRs del
   round + verificación de tests/conflictos) y `security-review`. NO pases `model`
   (el runtime ya los fija). Usa `read_agent` solo con ids confirmados vía `list_agents`.
   Espera a que ambos terminen; lee cada informe UNA vez (no releer).
2. **Re-verifica los hallazgos de los subagentes Y los tuyos contra la base real** (§3).
   Los informes de subagentes son hipótesis hasta verificarlas.
3. **Escribe el `result_file` de la review** (p. ej. `results/r<N>-review-<taskId>.md`) en
   español con 7 secciones:
   1. Estado del repo (origin/main sha, PRs abiertos, issues abiertas, tareas del round).
   2. Hilos de review sin resolver (0 reviews / 0 comments / 0 threads → NINGUNO).
   3. Code review: veredicto por PR en tabla (PR | Issue | Veredicto | Notas), suite de
      tests sobre rama fusionada simulada, conflictos de merge, orden de merge recomendado,
      menores numerados.
   4. Security review: tabla exacta con formato de §4 + verificaciones realizadas +
      preexistentes documentados separados de los del round.
   5. Nuevas oportunidades: 4–8 issues escritas en `issues-draft.json` (reemplazando las
      consumidas del round; verificar NO duplicar contra todas las issues abiertas).
   6. Datos sensibles: scan de secretos en results/ + notas sobre `state.notes`.
   7. Veredicto **SÍ/NO continuar**, con qué trabajo justificaría un round extra si
      `max_rounds` ya se alcanzó.
4. **Actualiza `issues-draft.json`** (escribe con `Set-Content` y here-string `@' ... '@`;
   herramientas de creación de ficheros fallan si el archivo ya existe).
5. `sf.mjs complete <repoPath> <taskId>` → `sf.mjs status` para confirmar terminación.

## 3. Reglas de verificación (lecciones de producción — no repetir)

Reglas derivadas de hallazgos FALSOS detectados y corregidos en producción (historia
completa en svg153/canvas-software-factory): tres afirmaciones propias sobrevivieron
varias fases antes de verificarse contra la base real, y las tres resultaron falsas.

- **Nunca afirmes conflictos de merge sin simularlos**: usa `git merge-tree --write-tree`
  (pairwise + merge secuencial de todos los PRs del round); hunks separados por ≥3 líneas
  NO conflictúan. Ejecuta además la suite de tests sobre la rama fusionada simulada.
- **Verifica un gap contra la base real antes de reportarlo**: `git fetch origin main` y
  luego `git grep` / `git show origin/main:<file>`. «El módulo X no hace Y» puede ser
  falso si origin/main ya lo hace.
- **Comprueba referencias antes de afirmar roturas**: «eliminar el fichero/archivo Z dejaría
  imports huérfanos» exige `git grep <Z> origin/main` = 0 referencias reales.
- **Keywords de cierre de PR**: GitHub solo reconoce `Closes|Fixes|Resolves #N` en
  **inglés**. Un body con «Cierra #131» NO cierra la issue. Verifica TODOS los PRs del
  round: `gh pr view N --repo owner/repo --json body --jq ".body"` +
  `[regex]::Matches($body, "(?i)(closes|fixes|resolves)\s+#(\d+)")`. Los que fallen →
  anótalo como acción post-merge en el informe.

## 4. Tabla de seguridad (formato OBLIGATORIO)

Tras la security review, presenta los hallazgos con este formato exacto (emojis exactos):
🔴 CRITICAL · 🟠 HIGH · 🟡 MEDIUM · ⚪ LOW

```
| # | Severity | File | Lines | Vulnerability | Confidence |
|---|----------|------|-------|---------------|------------|
| 1 | ⚪ LOW | path/file.mjs | 18-45 | descripción | 3/10 |
```

Si hay hallazgos, ofrece follow-up con `ask_user` (3 opciones): "Fix highest severity
issues" / "Fix all issues" / "Commit a summary of findings" (SECURITY-REVIEW.md con
tráiler `Co-authored-by: Copilot App <223556219+Copilot@users.noreply.github.com>`).
Si el usuario no está disponible (autopilot), decide con criterio y no bloquees.

## 5. Quirks de PowerShell + gh (verificados)

- `gh pr view --json body --raw` puede devolver stubs cortos → usa `--json body --jq ".body"`.
- `gh --jq` falla con operadores `and` → usa `| ConvertFrom-Json` en PowerShell.
- `"$p: texto"` en Write-Host da ParserError (`:` tras variable) → usa
  `Write-Host ("PR {0}: {1}" -f $p, $kw)` o `${p}`.
- `$matches` frágil en pipelines → usa `[regex]::Matches`.
- `&&` solo encadena nativos (git, gh, node); para PowerShell usa `;`.
- `Get-ChildItem -Include -Recurse` a veces no matchea → prefiere `git grep`/`git ls-tree`.
- Herramientas de creación de ficheros fallan si el archivo existe → para sobreescribir usa
  `Set-Content` con here-string.
- Salidas largas del runner (notes acumuladas) → trunca o selecciona campos con
  `ConvertFrom-Json | Select-Object ...`.

## 6. Cierre de sesión

1. **Limpieza de temporales**: borra dirs y ficheros de trabajo creados (`sf-work\`,
   `sf-audit\`, `tmp-*`). Conserva `.software-factory\` (estado del bucle). No toques
   dirs de estado de otras herramientas si son de la app.
2. **Informe final al usuario** en español: bucle terminado, tabla de PRs (PR | Issue |
   Veredicto | Mergeable), tabla de seguridad con emojis, orden de merge recomendado,
   acciones post-merge (p. ej. fixes de body), qué sigue (bugs abiertos, backlog, round
   manual opcional).
3. **Límites que nunca se cruzan**: no mergear PRs (decisión del usuario/policies), no
   push de artefactos de review, no leer bases privadas (p. ej. data.db) sin informar, no
   instalar ni recargar extensiones activas, el estado solo en `.software-factory/`.
4. Cierre de la tarea con resumen completo cuando todo esté verificado.

## 7. Bootstrap del bucle (prompt de arranque típico)

Cuando el canvas/usuario lance el bucle, el patrón es:

```
node "<runner>/sf.mjs" next "<repoPath>"   # obtener work orders
# por cada tarea: trabajarla → escribir result_file → complete
node "<runner>/sf.mjs" complete "<repoPath>" <taskId>
node "<runner>/sf.mjs" status "<repoPath>" # confirmar fase/round/terminación
```

Si `state.json` no existe, el runner exige `init <repoPath> --repo owner/name` antes de
continuar. Nunca uses la memoria del chat como fuente de estado.
