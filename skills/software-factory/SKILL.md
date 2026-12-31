---
name: software-factory
description: >
  Ejecuta el bucle autónomo "Software Factory" sobre un repo: descubrimiento →
  plan GSD → grill-me → creación de issues + GitHub Project → implementación →
  revisión/auditoría, en rounds. Úsala cuando el usuario pida "lanza la fábrica",
  "software factory", o al recibir un prompt de arranque del canvas Software Factory.
# Kojo model routing
# model_tier: fast → subagentes usan Mimo V2.6 Flash (0.6 cr típico)
# judge.model_tier: strong → goal critic usa GLM 5.3 (11.5 cr)
model_tier: fast
judge:
  model_tier: strong
max_steps: 100
---

# Software Factory — bucle de mejora autónoma

El **runner** (`runner/sf.mjs`, instalado con la extensión `software-factory` en
`~/.copilot/extensions/software-factory/runner/sf.mjs`) mantiene el estado de la fábrica
en `<repo>/.software-factory/state.json`. Tú eres el **motor cognitivo**: ejecutas los
*work orders* que el runner emite y le devuelves los resultados.

## Contrato del bucle

1. `node <runner>/sf.mjs start <repoPath>` (si no está en running).
2. `node <runner>/sf.mjs next <repoPath>` → JSON con las tareas pendientes de la fase
   actual, cada una con su `prompt` (work order).
3. Para cada tarea pendiente, EN ORDEN:
   - Trabaja el prompt del work order contra el repo (usa subagentes cuando aporte
     parallelismo: explore para búsqueda, code-review/security-review para la fase review).
   - Escribe el resultado en el `result_file` indicado por el work order.
   - Marca `node <runner>/sf.mjs complete <repoPath> <taskId>`.
4. Repite 2–3. Cuando la fase se vacía, el runner avanza solo a la siguiente:
   - `issues` es mecánica: el runner ejecuta `gh issue create` + `gh project item-add`
     con `<repo>/.software-factory/issues-draft.json` y resuelve las dependencias
     (`depends_on`) a números reales guardando el grafo en `state.issues`. NO la trabajes tú.
     Si el Project pertenece a un owner distinto del repo, inicializa con `--project-owner <owner>`.
   - `implement` se emite **por olas de dependencias** y con **WIP=1 (merge-first)**:
     `next` te da UNA issue reclamable a la vez; el resto (incluidas las de olas futuras)
     aparece en `blocked`. No adelantés trabajo: la siguiente issue no se programa hasta
     que la actual esté **entregada**. Una dependencia solo cuenta como cumplida cuando su
     PR está **mergeado en la base objetivo y verificado** (#174); una tarea local `done`
     no libera dependientes.
   - Tras `review`, el runner abre el siguiente round o termina (`max_rounds`).
5. Nunca saltes `grill`: el plan debe autocrítica antes de crear issues.
6. **Board GitHub**: si el repo no tiene Project, el canvas (o `sf.mjs` vía acción
   `create_project`) crea un board kanban con `gh project create` y lo enlaza. La acción
   `sync_project` empuja el estado de cada issue al campo Status (Backlog/Todo/In
   Progress/In Review/Done). Puedes lanzarla cuando quieras desde el panel.
7. **Ideas del usuario**: el canvas (acción `add_idea`) o `node <runner>/sf.mjs idea <repo> "texto"`
   guardan una semilla en `state.seeds`. No la trabajes a parte: se materializa en la fase `plan`
   del round que corresponda y recorre el mismo flujo (grill → issues → Project → implement →
   review). El `status` de la semilla (`new → planned → triaged`) lo mueve el runner, no tú.
7. **Ingesta del repo (continuar un repo "a medias")**: `node <runner>/sf.mjs intake <repo>` (o el
   canvas, acción `run_intake`) lee con `gh` el trabajo YA abierto —issues abiertas, PRs abiertas e
   items del Project— y lo guarda en `state.inventory`. Es de SOLO LECTURA y resiliente (una fuente
   que falla se degrada a `[]` con nota; nunca rompe el bucle). Ejecútala al arrancar un round 1
   sobre un repo que ya tenga issues/PRs. Con inventario, `discover` y `plan` lo consumen: el
   roadmap prioriza cerrar/avanzar lo abierto y **no recrea issues existentes**. Para CONTINUAR una
   issue ya creada, escribe en el draft un ítem con su `number` real (`{ "title", "body", "number": 123 }`):
   la fase `issues` la **adopta** (la registra en `state.issues` sin llamar a `gh issue create`) y
   `implement` la toma como tarea. NUNCA pongas `number` en issues nuevas.
8. **Repo ya organizado (importar con estructura)**: si el repo ya tiene issues ordenadas
   (épicas por label, sub-issues nativas) y/o un Project vinculado, usa la acción `import_issues`
   (canvas, botón «Importar abiertas»). Conserva `labels` y `author`, marca las
   issues con label `epic` como `type: "epic"` (no claimables), resuelve el padre nativo de cada
   sub-issue (`GET /issues/N/parent`, best-effort: un fallo puntual deja la issue plana) y, si el
   run no tiene Project y el repo tiene exactamente uno vinculado, lo **adopta**
   (`project_id`/`project_pvt_id`/`project_url`/`project_owner`); con varios, te los lista en
   `project.available` para elegir en Init. Devuelve `{imported, open, epics, linked}`. Así el
   canvas muestra el árbol tal cual está ordenado y continúas donde lo dejaste sin recrear nada.

## Reglas por fase

- **discover**: 10 debilidades priorizadas con evidencia archivo:línea. Rápido, sin edits.
  Si `state.inventory` existe (ingesta previa), ten en cuenta el trabajo abierto: prioriza
  cerrar/avanzar PRs sin revisar e issues a medio hacer además de las nuevas debilidades.
  Registra cada debilidad con `node <runner>/sf.mjs audit <repo> record --axis <eje>
  --file <archivo:línea> --severity P1|P2|P3 --rule "<regla>"`. Si responde `known`, ya
  estaba registrada: NO la conviertas en issue nueva. El canvas muestra esa cobertura y la
  señal de convergencia en el panel **Convergencia**.
- **plan**: estilo GSD (Goal → Spec → Deliverables) **a nivel roadmap**, no por lotes de
  implementación: epic → fase → hoja. olas wave1 quick wins / wave2 estructural /
  wave3 deuda+seguridad. 6–12 issues en el draft JSON, criterios de aceptación medibles.
  Cada issue del draft lleva `id` (slug único, p. ej. `w1-auth`) y `depends_on` (lista de
  `id`s de issues que deben implementarse ANTES; usa `[]` si no hay dependencias). Modela
  el grafo de verdad: shared modules/migraciones van antes que sus consumidores; así la
  implementación será por olas y sin conflictos de merge en cascada.
  **Replan incremental**: al continuar un repo a medias, planifica solo lo que FALTA.
  La jerarquía se materializa primero y las aristas después; el orden se previsualiza
  (`sf next --dry` incluye `planning_preview` **durante la fase `implement`**) antes de
  arrancar. Honra el corte de
  semillas (`seedsAfterCutoff`): una idea añadida a mitad de round espera al próximo plan.
  Con `state.inventory`, NO dupliques títulos de issues ya abiertas; para continuar una issue
  existente añade su `number` real al ítem del draft (la fase issues la adopta sin recrearla).
  Las dependencias externas se reportan como bloqueo: no se auto-adoptan ni cambian de prioridad.
  Si hay **semillas de usuario pendientes** (`state.seeds` con `status:"new"`), el work order
  las lista: descompón CADA idea en 1 o más issues del draft con label `user-idea` y campos
  extra `origin:"user"` + `seed_id` (prioritarias sobre la auditoría). El runner marca la semilla
  como `planned` solo si ya existía cuando se emitió el plan; una idea añadida a mitad de round
  espera al próximo plan.
- **grill**: contéstote tú mismo el debate (estilo grill-me): objeción → respuesta →
  **opción recomendada** y aplica el ajuste al draft. No preguntes al usuario. Audita
  además el **grafo de dependencias**: sin ciclos, sin aristas a issues inexistentes,
  orden topológico coherente con las olas del plan. Las issues
  `user-idea` se trían con el mismo criterio que las de auditoría: **pueden pasar o tacharse**,
  no tienen pase automático. El runner marca `planned → triaged` al cerrar la fase.
- **implement**: SOLO la issue que el runner te entregue (WIP=1 merge-first; las
  bloqueadas no aparecen). Una rama `task/issue-<n>` **desde la base objetivo refrescada**
  por issue (NO apiles PRs por defecto), PR con `Closes #n`, gates de
  build/lint/tests del repo pasando. Tras abrir el PR, regístralo con `sf pr`.
  El merge es manual por defecto (o auto-merge nativo opt-in, nunca `--admin`);
  `sf prs` muestra readiness y el orden del PR train.
- **review**: subagente code-review + security-review sobre los PRs del round; añade
  nuevas oportunidades al draft para el siguiente round; veredicto SÍ/NO continuar.
  Registra cada oportunidad con `sf audit record` antes de proponerla: `known` significa
  que ya se vio en un round anterior y no debe reabrir trabajo.

## Seguridad y límites

- Máximo `max_rounds` rounds; `pause` del canvas = deja de reclutar tareas al terminar la actual.
- No hagas merge sin que el repo lo permita; abre PR y deja que las policies decidan.
- Si `gh` falla por permisos, registra el fallo en la tarea con `--fail` y sigue con las demás.
- El estado vive SOLO en `.software-factory/` del repo; no uses memoria del chat como fuente.
- El `.gitignore` de este repo no cubre otros repos: antes de commitear en el repo
  objetivo, asegúrate de que su `.gitignore` incluye `.software-factory/` (los
  work orders y resultados los escribe un agente y pueden contener contenido del repo).
