<<<<<<< HEAD

# Changelog

## v0.1.8

### Changed

- **Rediseño completo del canvas Software Factory (#103–#106)**:
  - **R1 — Shell nuevo**: header con pipeline pill (indicador de fase actual), drawer de ajustes deslizable, tab Ideas para vocal ideas, dock colapsable con 6 paneles (tablero/grafo/orden/GitHub/ingesta/log) y sistema de toasts para notificaciones.
  - **R2 — Dock plegable**: panel lateral replegable con navegación por pestañas, estados vacíos mejorados (flex-column centrado con iconografía), y toasts con auto-dismiss.
  - **R3 — Dedupe de lógica**: `graph.mjs` como fuente canónica de `graphLayout`, `deriveBoard` y `mergeOrder`; `ui.mjs` y `state.mjs` re-exportan; endpoints HTTP `/board`, `/graph`, `/order` expuestos por el runner.
  - **R4 — Design tokens**: sistema de espaciado (`--space-1..5`), radios (`--radius-sm/md/lg/xl/full`) y gaps (`--gap-sm/md/lg`) aplicados en ~15 selectores; dark mode y `prefers-reduced-motion` ya cubiertos por tokens previos.
- **CSS extraído a archivo externo** (`styles.css`): 17 KB de estilos con 91 referencias a tokens, llaves balanceadas 163/163.
- **Validación**: 197/197 tests verdes (`node --test runner/test/`), preview verificado con Playwright (carga OK, sin errores de consola).

## Unreleased

### Security

- **CSP reforzada en el servidor local (#188)**: `script-src` pasa a nonce por request
  (`'nonce-…'`; se elimina `'unsafe-inline'` de scripts y los inline reciben el nonce al
  servir `/`), y `frame-ancestors` se restringe de `*` a `'self'`.
  `style-src 'unsafe-inline'` se conserva JUSTIFICADO por escrito: `index.html` usa
  atributos inline `style=""`.
- **events.log sin secretos (#119)**: auditoría de todos los puntos de escritura
  (único embudo `logEvent()` en `runner/lib/state.mjs`); `gh.mjs` y `service.mjs` no
  loggean y el runner no maneja tokens (auth gestionada por el `gh` CLI). Nueva
  redacción `redactSecrets()` aplicada en `logEvent` y antes de truncar la idea en
  `sf.mjs` (tokens GitHub clásico/fine-grained, Slack, AWS, Google, Anthropic, npm,
  JWT, Bearer, pares clave-valor genéricos como `api_key=`/`password=`, y bloques PEM
  completos incl. truncados), con delimitadores de lookbehind para tokens pegados a
  separadores; test en `runner/test/logging-redaction.test.mjs` y documentación en
  `docs/logging.md` (incl. exposición residual conocida en `state.json`).

### Added

- **PRs reales en `state.prs` con sync de status (#266)**: `sf pr` ahora enriquece la
  entrada persistida consultando `gh pr view <n> --json state,mergedAt,headRefName`
  (best-effort, sin abortar si `gh` falla): guarda `head` (branch de trabajo) y
  `status` (`open`/`merged`/`closed` vía nuevo `getPrStatus`/`prStatusFromGh` en
  `runner/lib/gh.mjs`). `sf next` sincroniza los PRs abiertos al inicio de cada task
  (`syncPrStatuses`: consultas fuera del lock, escritura atómica vía `updateState` con
  `status`/`status_synced_at`/`head`) y los PRs merged/closed dejan de contar como
  pendientes, así la fase implement avanza a review en vez de exigir feedback de un PR
  ya cerrado (`isClosedPr` en `runner/lib/state.mjs`). `syncProjectStatuses` gana la
  option `allowClosingStatuses` (default `true`) para controlar si el board puede
  recibir `Done` (movido desde d4). Todo best-effort y sin tocar `--dry-run`: la
  preview no consulta `gh` ni muta state. Tests en
  `runner/test/pr-status.test.mjs` (6 casos, incluido merge/closed simulados y pureza
  de dry-run).
- Documentación de usuario y operador (#117): `docs/api.md` (comandos del runner CLI,
  servidor HTTP, autenticación, endpoints y acciones), `docs/architecture.md` (diagrama de
  componentes, flujo de datos y layout del estado `.software-factory/`) y
  `docs/troubleshooting.md` (fallos comunes del runner, HTTP y tests). El README enlaza
  ahora los cinco documentos de `docs/` en una nueva sección "Documentation".
- Sync del checkout principal al inicio de cada round (svg153/copilot-model-router#325):
  `advance()` (review→discover) ejecuta `fetch` + `reset --hard origin/<default>` sobre el
  checkout principal del repo objetivo vía nuevo helper `syncMainCheckout()` en
  `runner/lib/git.mjs`. Loguea SHA antes/después (events.log y stderr), hace stash del
  estado sucio rastreado (nunca untracked: `.software-factory/` sobrevive al sync),
  rechaza linked worktrees, y degrada a warning sin abortar el bucle si falta `origin` o
  falla `fetch`/`reset`. `--dry-run` no ejecuta git: anuncia `sync.planned` en la preview.
  Tests en `runner/test/round-sync.test.mjs` (9 casos con repos git temporales offline).

### Fixed

- **Validación del mapeo task↔issue↔PR (#324)**: la fase implement puede quedar
  asociada a un PR que cierra una issue distinta de la que declara la tarea (round 15:
  task r15-implement-275 → PR #314 mapeado a #306 cuando el PR cerraba #308), y el merge
  cerraría la issue equivocada. Nuevo helper puro `runner/lib/mapping.mjs`
  (`extractClosingIssueNumbers` / `taskIssueNumber` / `validateTaskPrMapping`) que compara
  la issue declarada por la tarea con los keywords `Closes #N` del body del PR. `sf pr`
  (`cmdPr`) lee el body best-effort vía `getPrBody` y, si detecta contradicción, registra
  `mapping_warning` en el PR, lo loggea como `AVISO` en `events.log` y lo añade al `notice`
  de salida; `feedbackPrompt` propaga el aviso al work order de feedback para que el agente
  confirme la issue real antes de cerrar nada. Sin cambios de contrato: si no hay body o no
  hay keyword de cierre no se inventa ningún mismatch. Tests en
  `runner/test/task-issue-mapping.test.mjs`.

- **Suite E2E de auto-detección sin repo explícito (#122)**: 5 tests Playwright
  (`tests/e2e/auto-detect.spec.ts`) que arrancan el servidor standalone SIN `--repo`
  (el repo por defecto es el cwd de la sesión) y verifican: el canvas abre sin `?repo=`
  y muestra la carpeta auto-detectada, `autofill` deriva `owner/repo` del remote
  origin, «Iniciar fábrica» funciona, se puede agregar una idea (seed) y `run_intake`
  degrada con nota contra un repo fake. Screenshots en `artifacts/e2e/`.

- **Pre-commit hooks con husky + lint-staged (#118)**: hook `pre-commit` que ejecuta
  `lint-staged` sobre los archivos staged (ESLint `--fix` + Prettier para `.js/.mjs/.cjs`,
  Prettier para `.json/.md`); el commit se bloquea si ESLint reporta errores. Se instala
  con `npm install` (script `prepare`) en la raíz del repo. Config de ESLint (flat config)
  y Prettier en la raíz; `npm run lint` / `npm run format` disponibles. Tests del hook en
  `tests/precommit-tests.mjs` (CI: paso "Run pre-commit hook tests"). Se corrigieron 5
  errores ESLint preexistentes en el código del runner.

- **Suite E2E del canvas Software Factory (#116)**: 3 tests Playwright que arrancan el
  servidor standalone en un repo temporal (`git init` + remote fake) y verifican en un
  navegador real: (1) carga del canvas sin errores de consola/página, (2) auto-detección
  del repo desde `origin`, (3) flujo init → idea → intake vía UI y runner. Se ejecutan en
  CI con `npx playwright test` (paso "Run canvas E2E tests" de `validate.yml`), con
  screenshots subidos como artefacto. Root `package.json` nuevo (solo
  `@playwright/test`, sin lockfile por política del repo).
- **Skills instalables por skills.sh y APM**: `skills/software-factory/` y
  `skills/software-factory-ops/` ahora incluyen `apm.yml`, por lo que ambas skills
  pueden instalarse sin el canvas vía `npx skills add svg153/canvas-software-factory`
  o `apm install <repo>/skills/<nombre> --target agent-skills`. El README documenta
  la nueva Opción D (solo skills). `tools/bump-version.mjs` aún no reescribe las
  versiones de `apm.yml`; mantenerlas sincronizadas a mano al liberar.

### Tests

- **Cobertura desktop Tauri ampliada (#120)**: nuevos `desktop/test/sidecar-paths.test.mjs`
  (DEFAULT_SERVER existe y resuelve al runner standalone, DEFAULT_PORT, boundaries de
  `sidecarUrl`, `buildSidecarArgs` con override de `allowRepo` y puertos inválidos,
  precedencia flags > env en `parseCliArgs`) y `desktop/test/tauri-integration.test.mjs`
  (puerto consistente entre `tauri.conf.json`, `main.rs` y el sidecar; contrato de args
  del spawn Rust espeja `buildSidecarArgs`; spawn real del entrypoint standalone con
  puerto efímero y verificación HTTP). Suite desktop: 18/18; CI ya descubre los archivos
  con `node --test desktop/test/`.

### Fixed

- **Panel mostraba «Sin carpeta asignada» sin `?repo=` (#122)**: `showRepoPath` en
  `app.mjs` decidía con el parámetro `repo` de la URL en vez de la ruta resuelta por el
  servidor. Ahora prioriza `state.repo_path` (la carpeta de `state.json`, disponible
  tras `init`) y en su defecto usa `state.repo` (la ruta resuelta por el servidor en el
  fallback `missing`, el cwd de la sesión sin `?repo=`). Muestra «Carpeta local: <ruta>»
  tanto antes como después de iniciar la fábrica.

- **Acción `run_intake` en el servidor HTTP autónomo (#116)**: el UI del canvas envía
  `run_intake` pero `service.applyAction` solo aceptaba `intake`; en el canvas el mapa de
  `extension.mjs` lo reescribía, pero el servidor standalone pasaba el nombre crudo y
  devolvía `sf_unknown_action`. Ahora `applyAction` acepta ambos nombres.
- Fallos de creación de issues reintentables (#27): `createIssuesFromDraft` clasifica cada
  error como transitorio (rate limit, 5xx, red) o determinista y guarda `transient`,
  `attempts` y `last_at` en `state.issue_failures`. Los transitorios se reintentan hasta
  3 veces (con reinicio de intentos tras 24 h); los deterministas se siguen saltando de
  forma permanente. Además, la fase `issues` queda bloqueada (`preview.blocked =
{reason: "issue_creation_retry"}`) si todavía hay fallos reintenables, de modo que el
  bucle no avanza a `implement` con 0 issues creados; al agotar o no quedar fallos, la
  fase avanza registrando el resultado.

### Changed

- `PHASES` con fuente de verdad única (#32): el runner ya importaba el `PHASES` exportado
  por `runner/lib/state.mjs`; la copia local de `ui.mjs` queda declarada como vigilada y
  dos tests en `runner/test/ui-gaps.test.mjs` fallan si diverge del orden autoritativo o
  si reaparecen copias extra en `extension.mjs`/`app.mjs`.

### Added

- Bucle de feedback de PRs abiertos (#33): nuevo comando `sf pr <url|número> [--task ID]`
  registra PRs en `state.prs` (idempotente por número, enlaza con la tarea implement si
  existe) y `sf next` emite mientras el PR siga abierto un work order «Feedback PR #N»
  dentro de la fase `implement`: el agente lee la revisión del PR (o la deja si no hay),
  aplica los cambios de `main`, empuja, y los puntos fuera de alcance se acumulan en
  `issues-draft.json` con label `deferred-feedback`. Un pase por PR y ronda (loop guard
  vía `pendingPrs`); sin PRs registrados `sf next` se comporta igual que antes.
- Ronda 2 de mejoras UI/UX del canvas (#98): persistencia en `localStorage` de la
  configuración, la pestaña activa y el estado de la tarjeta de arranque (se restauran al
  abrir y la carpeta guardada se aplica sola); sincronización de la pestaña con el hash de
  la URL (`#tab=board`); atajos globales `1-4` (pestañas), `Ctrl+Enter` (aplicar/arrancar)
  y `Esc` (plegar ajustes); filtro único en la barra de pestañas que recorta Tablero y
  Orden y atenúa el Grafo; barra de progreso de tareas de la fase actual sobre el pipeline;
  marcas de tiempo relativas («hace 2 min») en el registro con botón «Limpiar» y
  auto-scroll inteligente; spinner `busy` en el botón de acción durante la petición y
  banner de error con botón ✕ y autocierre a los 8 s.

### Changed

- Canvas panel redesigned to match the awesome-copilot reference canvases (#85): host-theme
  variables with light/dark fallback, live status dot and per-state counters in the header,
  pipeline phases as a connected stepper, task rows as cards, and the log as a timestamped
  feed. Accessibility: `aria-live` regions, `focus-visible` outlines, `prefers-reduced-motion`,
  state dots distinguished by color _and_ shape. Action buttons now disable while a request is
  in flight and init validates the `owner/repo` format. DOM ids and action payloads unchanged.

## v0.1.7

### Added

- Flujo por olas: el runner ya no emite todos los work orders de `implement` de golpe;
  solo libera issues cuyas dependencias están `done` (evita conflictos al mezclar).
  Nuevo módulo canónico `runner/lib/graph.mjs` (refs por id o número, ruptura de
  ciclos, olas topológicas, columnas del tablero) con `blocked` visible en `sf next`.
- `depends_on` en el draft de plan: cada issue lleva `id` + `depends_on`, persistidos
  y normalizados a números reales de issue al crearlos (`gh.mjs` / `rebuildGraph`).
- Tablero kanban estilo GitHub Project en el canvas: pestañas «Tablero | Grafo | Orden
  de merge». El grafo se dibuja en SVG por olas (de arriba a abajo); el tablero replica
  las columnas Backlog/Todo/In Progress/In Review/Done.
- Crear/sincronizar el GitHub Project desde el canvas (botones «Crear tablero» y
  «Sincronizar»): `gh project create` idempotente + `syncProjectStatuses` vía acciones
  nuevas `create_project` / `sync_project` (runner service + extension).

### Changed

- Prompts y contrato (SKILL.md/README): plan debe emitir grafo de dependencias, grill
  lo audita (ciclos/refs huérfanos), implement solo toca issues liberados por el runner
  y encadena ramas sobre el base de su ola.
- Cerrar la fase `implement` anota las issues bloqueadas restantes en `state.notes`
  sin impedir el avance, igual que las fallidas.

### Tests

- Nuevos: `graph.test.mjs` (12), `board-ui.test.mjs` (4), `wave-gating.test.mjs` (e2e
  de liberación ola a ola). Suite completa: 156 extensión + 8 desktop.

## v0.1.6

### Added

- Sección «GitHub — trabajo existente» (#90): el panel ahora puede listar las issues y PRs
  abiertos reales del repo (`gh issue list` / `gh pr list`), no solo lo que hay en el
  `state.json` del run actual. Botón «Actualizar GitHub» (solo lectura) con dos columnas:
  issues (nº, título, labels) y PRs (nº, título, draft/conflictos/estado de checks).
- Botón «Importar abiertas»: vincula las issues abiertas de GitHub a `state.issues` para que
  la fase issues no las duplique (`createIssuesFromDraft` ya deduce contra el estado vía
  `sameIssue`). Solo persiste si hay novedades; cada issue importada queda marcada
  `imported: true`.
- Nuevas acciones runner/extension: `github_status` y `import_issues`, registradas también
  como acciones del canvas.

### Fixed

- `getGithubStatus` es blando: si `gh` falla en una de las dos listas (auth, rate limit),
  la otra se muestra igualmente y el fallo parcial se devuelve como `note` recortada.
  Los errores de importación se traducen a un mensaje fijo (no se filtra el estado interno).

### Changed

- `gh.mjs`: validación de slug unificada en `assertRepoSlug` (la compartían
  `projectsV2Args` a mano y ahora los comandos `issue/pr list`).

## v0.1.5

### Fixed

- Init sobre un repo con estado existente mostraba solo `⚠ sf_solicitud_fallida` (#88):
  el runner aborta con «Ya existe estado… usa --force» pero ese mensaje se perdía. Ahora
  la rama init de `extension.mjs` captura el fallo y, si pide `--force`, devuelve un aviso
  accionable (`needs_force`); si no, lanza `sf_init_fallo` con el detalle del runner.
- `http.mjs` difunde el `code` y `message` de los errores intencionales (CanvasError), pero
  mantiene el código genérico sin mensaje para errores crudos (no se filtran rutas internas).
- Nuevo checkbox «Forzar reinicio» junto a Init: añade `--force` al runner (`initRunnerArgs` +
  `createInitPayload`, que solo incluye `force` cuando está marcado para no alterar el contrato).

### Changed

- `app.mjs` registra `⚠ <code>: <message>` y, ante `needs_force`, sugiere marcar «Forzar reinicio».

## v0.1.4

### Fixed

- «Detectar»/autofill del Project (#83): la consulta GraphQL pedía `owner { login }`
  directamente sobre `ProjectV2Owner`, que es una unión (`User | Organization | Team`)
  sin ese campo; GitHub respondía `undefinedField` y `gh` fallaba. Ahora `login` se
  pide con inline fragments (`... on User`, `... on Organization`), como exige la API.

## v0.1.3

### Added

- Autofill de `owner/repo` (#82): al pulsar «Usar repo» (o el botón «Detectar»), el
  servidor deriva el identificador GitHub del workspace con `git remote get-url origin`
  (https, ssh y scp-form) y rellena el campo; no pisa ediciones manuales.
- Detección del Project vinculado (#83): acción `autofill` consulta GraphQL
  `projectsV2` vía `gh api` y rellena «Project board ID» y «Project owner» si hay un
  único Project; lista las opciones si hay varios; registra el motivo si no hay o
  falla la API.
- Botón «Detectar» en la barra Configurar para lanzar el autofill bajo demanda.

### Changed

- El campo Project se rotula ahora «Project board ID (opc.)» con tooltip que explica
  que es el número de la URL del board (`.../projects/5` → 5) o el id `PVT_xxx` (#84).
  La clave del payload (`project`) no cambia.

## v0.1.2

### Fixed

- Canvas Init appeared dead: the extension host is not bound to any chat session, so
  the panel had no real repo. The panel now has a **Repo field** ("Usar repo") that
  accepts any absolute path that is a git workspace; non-git paths are rejected
  (`sf_repo_no_permitido`) and the previous repo is kept on failure.
- `/state` errors are reported in the panel log instead of failing silently.
- Writes are guarded to git workspaces only (`repoIsGitWorkspace`), avoiding stray
  `.software-factory/` directories.
- Clearer init labels: "Project nº" (number of the GitHub Project) vs "projectOwner"
  (owner/org of that Project, defaults to the repo owner) with tooltips.

### Added

- Release workflow (`release.yml`), `tools/check-release.mjs` and `tools/bump-version.mjs`.
- `install.ps1 -Check` detects stale installations (version, files, skill drift).
- SECURITY, CONTRIBUTING, CODEOWNERS, issue/PR templates; `engines.node >=20`.
- **User idea injection ("vocal ideas").** The canvas now has an idea box and a
  `add_idea` action, and the runner a `idea <repo> "<text>"` command. An idea is
  stored as a _seed_ (`state.seeds`, `status: new`) that does not start its own
  round; the next `plan` phase decomposes it into 1+ issues (label `user-idea`,
  `origin: user`) that flow through grill → issues → Project → implement → review
  exactly like the audit issues. The runner owns the seed lifecycle in `advance()`
  (`new → planned` leaving plan, `planned → triaged` leaving grill) with a
  `created_at` cutoff guard so an idea added after the current plan was emitted
  waits for the next round's plan. `planPrompt`/`grillPrompt`, the canvas UI
  (seeds panel), the `software-factory` skill and the README document the flow.
  Covered by 7 new regression tests.
- **Repo intake (continue a half-done repo).** A new `intake <repo>` runner command and
  `run_intake` canvas action call `readRepoInventory`, which reads the repo's open
  issues, open PRs and (when configured) Project items via `gh` into `state.inventory`.
  It is read-only and resilient: each failing source degrades to `[]` with a note and
  never throws, so intake can't break the loop. The round-1 `discover` and `plan` work
  orders consume the inventory to fold the roadmap around already-open work and to avoid
  recreating existing issues. `createIssuesFromDraft` now **adopts** a draft item that
  carries a real numeric `number`: it records the issue in `state.issues` (flagged
  `adopted: true`) and adds it to the Project _without_ calling `gh issue create`,
  de-duplicating by title and number, and only previews under `--dry`. The canvas shows
  an "Ingestar repo" button and an inventory panel. Covered by 11 new regression tests.

## v0.1.1

### Fixed

- Consolidated the fixes from #1 (PRs #5 and #6): factory cycle regressions, CSRF
  protection on `/action`, validated installer, unique dry-run numbering across rounds,
  safe contracts for dry-run, `init`, failed tasks, `complete` and `gh`.
- `SF_FAKE_GH` removed from production; `dry` is only required where implemented.
- The layout checker validates against the vendored Agent Plugins 1.0.0 schema and no
  longer claims full conformance; schema audit is instance-independent and only ENOENT
  counts as absence.
- Vendored schema ships its Apache-2.0 license and third-party notice.

### Added

- New Agent Plugins 1.0 layout with a namespaced extension
  (`com.github.copilot/extensions/software-factory`).
- `--dry` flag for the runner.
- `--project-owner` option for `init` (Project owned by a different owner).

### Changed

- Version bumped to `0.1.1` in `plugin.json` and the extension `package.json`.
- README «Option C» now references the `v0.1.1` tag.

## v0.1.0

- Initial release: canvas extension, runner and skill.
  \=======

# Changelog

<!--
CHANGELOG convention (#224):
- All in-development entries go under the `## [Unreleased]` anchor at the top of the file.
- Inside `## [Unreleased]`, use the canonical subsections, one of each, in this order:
  ### Added, ### Changed, ### Fixed, ### Security, ### Tests.
- When releasing, `node tools/bump-version.mjs <bump>` inserts the new version stub right
  after the Unreleased block.
-->

## [Unreleased]

### Added

- Documentación de usuario y operador (#117): `docs/api.md` (comandos del runner CLI,
  servidor HTTP, autenticación, endpoints y acciones), `docs/architecture.md` (diagrama de
  componentes, flujo de datos y layout del estado `.software-factory/`) y
  `docs/troubleshooting.md` (fallos comunes del runner, HTTP y tests). El README enlaza
  ahora los cinco documentos de `docs/` en una nueva sección "Documentation".
- Sync del checkout principal al inicio de cada round (svg153/copilot-model-router#325):
  `advance()` (review→discover) ejecuta `fetch` + `reset --hard origin/<default>` sobre el
  checkout principal del repo objetivo vía nuevo helper `syncMainCheckout()` en
  `runner/lib/git.mjs`. Loguea SHA antes/después (events.log y stderr), hace stash del
  estado sucio rastreado (nunca untracked: `.software-factory/` sobrevive al sync),
  rechaza linked worktrees, y degrada a warning sin abortar el bucle si falta `origin` o
  falla `fetch`/`reset`. `--dry-run` no ejecuta git: anuncia `sync.planned` en la preview.
  Tests en `runner/test/round-sync.test.mjs` (9 casos con repos git temporales offline).
- **Keyword de cierre exigible en el body del PR (svg153/copilot-model-router#369)**: GitHub
  solo cierra una issue al hacer merge si el body trae `Closes|Fixes|Resolves` seguido de una
  referencia con número, y en el round 4 dos PRs lo incumplieron (`Closes #` de placeholder en
  csf#252 y `Implements ...` en csf#256), dejando issues que hubo que cerrar a mano. Nuevos
  helpers puros en `runner/lib/mapping.mjs` (`analyzeClosingKeywords` / `hasValidClosingKeyword`
  / `closingKeywordWarning`) que aceptan `#N`, la forma cualificada cross-repo `owner/repo#N` y
  la URL del issue, y distinguen el placeholder sin número de un verbo no reconocido. `sf pr`
  (`cmdPr`) reutiliza la lectura del body de #324 y, si no hay ningún cierre válido, persiste
  `close_keyword_warning` en el PR, loggea `AVISO` en `events.log`, lo añade al `notice` y
  `feedbackPrompt` lo propaga al work order de feedback con la corrección concreta
  (`gh pr edit ... --body-file`). Por defecto no bloquea (misma convención que #324); el flag
  `--require-close-keyword` convierte el aviso en fallo de `sf pr` (exit 1) antes de mutar el
  estado. Si el body no se puede leer no se afirma nada. Tests en
  `runner/test/pr-close-keyword.test.mjs`.

- Bucle de feedback de PRs abiertos (#33): nuevo comando `sf pr <url|número> [--task ID]`
  registra PRs en `state.prs` (idempotente por número, enlaza con la tarea implement si
  existe) y `sf next` emite mientras el PR siga abierto un work order «Feedback PR #N»
  dentro de la fase `implement`: el agente lee la revisión del PR (o la deja si no hay),
  aplica los cambios de `main`, empuja, y los puntos fuera de alcance se acumulan en
  `issues-draft.json` con label `deferred-feedback`. Un pase por PR y ronda (loop guard
  vía `pendingPrs`); sin PRs registrados `sf next` se comporta igual que antes.
- Ronda 2 de mejoras UI/UX del canvas (#98): persistencia en `localStorage` de la
  configuración, la pestaña activa y el estado de la tarjeta de arranque (se restauran al
  abrir y la carpeta guardada se aplica sola); sincronización de la pestaña con el hash de
  la URL (`#tab=board`); atajos globales `1-4` (pestañas), `Ctrl+Enter` (aplicar/arrancar)
  y `Esc` (plegar ajustes); filtro único en la barra de pestañas que recorta Tablero y
  Orden y atenúa el Grafo; barra de progreso de tareas de la fase actual sobre el pipeline;
  marcas de tiempo relativas («hace 2 min») en el registro con botón «Limpiar» y
  auto-scroll inteligente; spinner `busy` en el botón de acción durante la petición y
  banner de error con botón ✕ y autocierre a los 8 s.
- **Skills instalables por skills.sh y APM**: `skills/software-factory/` y
  `skills/software-factory-ops/` ahora incluyen `apm.yml`, por lo que ambas skills
  pueden instalarse sin el canvas vía `npx skills add svg153/canvas-software-factory`
  o `apm install <repo>/skills/<nombre> --target agent-skills`. El README documenta
  la nueva Opción D (solo skills). `tools/bump-version.mjs` aún no reescribe las
  versiones de `apm.yml`; mantenerlas sincronizadas a mano al liberar.

- **Docs (#271)**: `docs/merge-order.md` reescrito contra el estado real de GitHub
  (orden de merge del tren round 2 y olas del round 3, PRs con conflictos pendientes);
  `CHANGELOG.md` consolidado siguiendo la convención de ancla `## [Unreleased]` de #224
  (una sola sección por tipo: Added → Changed → Fixed → Security → Tests); y sección
  «Factory loop» en `docs/architecture.md` (fases del bucle, formato de work orders y
  rol de `state.json`). `tools/bump-version.mjs` inserta ahora el stub de versión después
  del bloque Unreleased cuando existe el ancla.

### Changed

- `PHASES` con fuente de verdad única (#32): el runner ya importaba el `PHASES` exportado
  por `runner/lib/state.mjs`; la copia local de `ui.mjs` queda declarada como vigilada y
  dos tests en `runner/test/ui-gaps.test.mjs` fallan si diverge del orden autoritativo o
  si reaparecen copias extra en `extension.mjs`/`app.mjs`.

- Canvas panel redesigned to match the awesome-copilot reference canvases (#85): host-theme
  variables with light/dark fallback, live status dot and per-state counters in the header,
  pipeline phases as a connected stepper, task rows as cards, and the log as a timestamped
  feed. Accessibility: `aria-live` regions, `focus-visible` outlines, `prefers-reduced-motion`,
  state dots distinguished by color _and_ shape. Action buttons now disable while a request is
  in flight and init validates the `owner/repo` format. DOM ids and action payloads unchanged.

### Fixed

- **Validación del mapeo task↔issue↔PR (#324)**: la fase implement puede quedar
  asociada a un PR que cierra una issue distinta de la que declara la tarea (round 15:
  task r15-implement-275 → PR #314 mapeado a #306 cuando el PR cerraba #308), y el merge
  cerraría la issue equivocada. Nuevo helper puro `runner/lib/mapping.mjs`
  (`extractClosingIssueNumbers` / `taskIssueNumber` / `validateTaskPrMapping`) que compara
  la issue declarada por la tarea con los keywords `Closes #N` del body del PR. `sf pr`
  (`cmdPr`) lee el body best-effort vía `getPrBody` y, si detecta contradicción, registra
  `mapping_warning` en el PR, lo loggea como `AVISO` en `events.log` y lo añade al `notice`
  de salida; `feedbackPrompt` propaga el aviso al work order de feedback para que el agente
  confirme la issue real antes de cerrar nada. Sin cambios de contrato: si no hay body o no
  hay keyword de cierre no se inventa ningún mismatch. Tests en
  `runner/test/task-issue-mapping.test.mjs`.

- **Suite E2E de auto-detección sin repo explícito (#122)**: 5 tests Playwright
  (`tests/e2e/auto-detect.spec.ts`) que arrancan el servidor standalone SIN `--repo`
  (el repo por defecto es el cwd de la sesión) y verifican: el canvas abre sin `?repo=`
  y muestra la carpeta auto-detectada, `autofill` deriva `owner/repo` del remote
  origin, «Iniciar fábrica» funciona, se puede agregar una idea (seed) y `run_intake`
  degrada con nota contra un repo fake. Screenshots en `artifacts/e2e/`.

- **Pre-commit hooks con husky + lint-staged (#118)**: hook `pre-commit` que ejecuta
  `lint-staged` sobre los archivos staged (ESLint `--fix` + Prettier para `.js/.mjs/.cjs`,
  Prettier para `.json/.md`); el commit se bloquea si ESLint reporta errores. Se instala
  con `npm install` (script `prepare`) en la raíz del repo. Config de ESLint (flat config)
  y Prettier en la raíz; `npm run lint` / `npm run format` disponibles. Tests del hook en
  `tests/precommit-tests.mjs` (CI: paso "Run pre-commit hook tests"). Se corrigieron 5
  errores ESLint preexistentes en el código del runner.

- **Suite E2E del canvas Software Factory (#116)**: 3 tests Playwright que arrancan el
  servidor standalone en un repo temporal (`git init` + remote fake) y verifican en un
  navegador real: (1) carga del canvas sin errores de consola/página, (2) auto-detección
  del repo desde `origin`, (3) flujo init → idea → intake vía UI y runner. Se ejecutan en
  CI con `npx playwright test` (paso "Run canvas E2E tests" de `validate.yml`), con
  screenshots subidos como artefacto. Root `package.json` nuevo (solo
  `@playwright/test`, sin lockfile por política del repo).
- **Panel mostraba «Sin carpeta asignada» sin `?repo=` (#122)**: `showRepoPath` en
  `app.mjs` decidía con el parámetro `repo` de la URL en vez de la ruta resuelta por el
  servidor. Ahora prioriza `state.repo_path` (la carpeta de `state.json`, disponible
  tras `init`) y en su defecto usa `state.repo` (la ruta resuelta por el servidor en el
  fallback `missing`, el cwd de la sesión sin `?repo=`). Muestra «Carpeta local: <ruta>»
  tanto antes como después de iniciar la fábrica.

- **Acción `run_intake` en el servidor HTTP autónomo (#116)**: el UI del canvas envía
  `run_intake` pero `service.applyAction` solo aceptaba `intake`; en el canvas el mapa de
  `extension.mjs` lo reescribía, pero el servidor standalone pasaba el nombre crudo y
  devolvía `sf_unknown_action`. Ahora `applyAction` acepta ambos nombres.
- Fallos de creación de issues reintentables (#27): `createIssuesFromDraft` clasifica cada
  error como transitorio (rate limit, 5xx, red) o determinista y guarda `transient`,
  `attempts` y `last_at` en `state.issue_failures`. Los transitorios se reintentan hasta
  3 veces (con reinicio de intentos tras 24 h); los deterministas se siguen saltando de
  forma permanente. Además, la fase `issues` queda bloqueada (`preview.blocked =
{reason: "issue_creation_retry"}`) si todavía hay fallos reintenables, de modo que el
  bucle no avanza a `implement` con 0 issues creados; al agotar o no quedar fallos, la
  fase avanza registrando el resultado.

### Security

- **events.log sin secretos (#119)**: auditoría de todos los puntos de escritura
  (único embudo `logEvent()` en `runner/lib/state.mjs`); `gh.mjs` y `service.mjs` no
  loggean y el runner no maneja tokens (auth gestionada por el `gh` CLI). Nueva
  redacción `redactSecrets()` aplicada en `logEvent` y antes de truncar la idea en
  `sf.mjs` (tokens GitHub clásico/fine-grained, Slack, AWS, Google, Anthropic, npm,
  JWT, Bearer, pares clave-valor genéricos como `api_key=`/`password=`, y bloques PEM
  completos incl. truncados), con delimitadores de lookbehind para tokens pegados a
  separadores; test en `runner/test/logging-redaction.test.mjs` y documentación en
  `docs/logging.md` (incl. exposición residual conocida en `state.json`).

### Tests

- **Cobertura desktop Tauri ampliada (#120)**: nuevos `desktop/test/sidecar-paths.test.mjs`
  (DEFAULT_SERVER existe y resuelve al runner standalone, DEFAULT_PORT, boundaries de
  `sidecarUrl`, `buildSidecarArgs` con override de `allowRepo` y puertos inválidos,
  precedencia flags > env en `parseCliArgs`) y `desktop/test/tauri-integration.test.mjs`
  (puerto consistente entre `tauri.conf.json`, `main.rs` y el sidecar; contrato de args
  del spawn Rust espeja `buildSidecarArgs`; spawn real del entrypoint standalone con
  puerto efímero y verificación HTTP). Suite desktop: 18/18; CI ya descubre los archivos
  con `node --test desktop/test/`.

## v0.1.8

### Changed

- **Rediseño completo del canvas Software Factory (#103–#106)**:
  - **R1 — Shell nuevo**: header con pipeline pill (indicador de fase actual), drawer de ajustes deslizable, tab Ideas para vocal ideas, dock colapsable con 6 paneles (tablero/grafo/orden/GitHub/ingesta/log) y sistema de toasts para notificaciones.
  - **R2 — Dock plegable**: panel lateral replegable con navegación por pestañas, estados vacíos mejorados (flex-column centrado con iconografía), y toasts con auto-dismiss.
  - **R3 — Dedupe de lógica**: `graph.mjs` como fuente canónica de `graphLayout`, `deriveBoard` y `mergeOrder`; `ui.mjs` y `state.mjs` re-exportan; endpoints HTTP `/board`, `/graph`, `/order` expuestos por el runner.
  - **R4 — Design tokens**: sistema de espaciado (`--space-1..5`), radios (`--radius-sm/md/lg/xl/full`) y gaps (`--gap-sm/md/lg`) aplicados en ~15 selectores; dark mode y `prefers-reduced-motion` ya cubiertos por tokens previos.
- **CSS extraído a archivo externo** (`styles.css`): 17 KB de estilos con 91 referencias a tokens, llaves balanceadas 163/163.
- **Validación**: 197/197 tests verdes (`node --test runner/test/`), preview verificado con Playwright (carga OK, sin errores de consola).

## v0.1.7

### Added

- Flujo por olas: el runner ya no emite todos los work orders de `implement` de golpe;
  solo libera issues cuyas dependencias están `done` (evita conflictos al mezclar).
  Nuevo módulo canónico `runner/lib/graph.mjs` (refs por id o número, ruptura de
  ciclos, olas topológicas, columnas del tablero) con `blocked` visible en `sf next`.
- `depends_on` en el draft de plan: cada issue lleva `id` + `depends_on`, persistidos
  y normalizados a números reales de issue al crearlos (`gh.mjs` / `rebuildGraph`).
- Tablero kanban estilo GitHub Project en el canvas: pestañas «Tablero | Grafo | Orden
  de merge». El grafo se dibuja en SVG por olas (de arriba a abajo); el tablero replica
  las columnas Backlog/Todo/In Progress/In Review/Done.
- Crear/sincronizar el GitHub Project desde el canvas (botones «Crear tablero» y
  «Sincronizar»): `gh project create` idempotente + `syncProjectStatuses` vía acciones
  nuevas `create_project` / `sync_project` (runner service + extension).

### Changed

- Prompts y contrato (SKILL.md/README): plan debe emitir grafo de dependencias, grill
  lo audita (ciclos/refs huérfanos), implement solo toca issues liberados por el runner
  y encadena ramas sobre el base de su ola.
- Cerrar la fase `implement` anota las issues bloqueadas restantes en `state.notes`
  sin impedir el avance, igual que las fallidas.

### Tests

- Nuevos: `graph.test.mjs` (12), `board-ui.test.mjs` (4), `wave-gating.test.mjs` (e2e
  de liberación ola a ola). Suite completa: 156 extensión + 8 desktop.

## v0.1.6

### Added

- Sección «GitHub — trabajo existente» (#90): el panel ahora puede listar las issues y PRs
  abiertos reales del repo (`gh issue list` / `gh pr list`), no solo lo que hay en el
  `state.json` del run actual. Botón «Actualizar GitHub» (solo lectura) con dos columnas:
  issues (nº, título, labels) y PRs (nº, título, draft/conflictos/estado de checks).
- Botón «Importar abiertas»: vincula las issues abiertas de GitHub a `state.issues` para que
  la fase issues no las duplique (`createIssuesFromDraft` ya deduce contra el estado vía
  `sameIssue`). Solo persiste si hay novedades; cada issue importada queda marcada
  `imported: true`.
- Nuevas acciones runner/extension: `github_status` y `import_issues`, registradas también
  como acciones del canvas.

### Fixed

- `getGithubStatus` es blando: si `gh` falla en una de las dos listas (auth, rate limit),
  la otra se muestra igualmente y el fallo parcial se devuelve como `note` recortada.
  Los errores de importación se traducen a un mensaje fijo (no se filtra el estado interno).

### Changed

- `gh.mjs`: validación de slug unificada en `assertRepoSlug` (la compartían
  `projectsV2Args` a mano y ahora los comandos `issue/pr list`).

## v0.1.5

### Fixed

- Init sobre un repo con estado existente mostraba solo `⚠ sf_solicitud_fallida` (#88):
  el runner aborta con «Ya existe estado… usa --force» pero ese mensaje se perdía. Ahora
  la rama init de `extension.mjs` captura el fallo y, si pide `--force`, devuelve un aviso
  accionable (`needs_force`); si no, lanza `sf_init_fallo` con el detalle del runner.
- `http.mjs` difunde el `code` y `message` de los errores intencionales (CanvasError), pero
  mantiene el código genérico sin mensaje para errores crudos (no se filtran rutas internas).
- Nuevo checkbox «Forzar reinicio» junto a Init: añade `--force` al runner (`initRunnerArgs` +
  `createInitPayload`, que solo incluye `force` cuando está marcado para no alterar el contrato).

### Changed

- `app.mjs` registra `⚠ <code>: <message>` y, ante `needs_force`, sugiere marcar «Forzar reinicio».

## v0.1.4

### Fixed

- «Detectar»/autofill del Project (#83): la consulta GraphQL pedía `owner { login }`
  directamente sobre `ProjectV2Owner`, que es una unión (`User | Organization | Team`)
  sin ese campo; GitHub respondía `undefinedField` y `gh` fallaba. Ahora `login` se
  pide con inline fragments (`... on User`, `... on Organization`), como exige la API.

## v0.1.3

### Added

- Autofill de `owner/repo` (#82): al pulsar «Usar repo» (o el botón «Detectar»), el
  servidor deriva el identificador GitHub del workspace con `git remote get-url origin`
  (https, ssh y scp-form) y rellena el campo; no pisa ediciones manuales.
- Detección del Project vinculado (#83): acción `autofill` consulta GraphQL
  `projectsV2` vía `gh api` y rellena «Project board ID» y «Project owner» si hay un
  único Project; lista las opciones si hay varios; registra el motivo si no hay o
  falla la API.
- Botón «Detectar» en la barra Configurar para lanzar el autofill bajo demanda.

### Changed

- El campo Project se rotula ahora «Project board ID (opc.)» con tooltip que explica
  que es el número de la URL del board (`.../projects/5` → 5) o el id `PVT_xxx` (#84).
  La clave del payload (`project`) no cambia.

## v0.1.2

### Fixed

- Canvas Init appeared dead: the extension host is not bound to any chat session, so
  the panel had no real repo. The panel now has a **Repo field** ("Usar repo") that
  accepts any absolute path that is a git workspace; non-git paths are rejected
  (`sf_repo_no_permitido`) and the previous repo is kept on failure.
- `/state` errors are reported in the panel log instead of failing silently.
- Writes are guarded to git workspaces only (`repoIsGitWorkspace`), avoiding stray
  `.software-factory/` directories.
- Clearer init labels: "Project nº" (number of the GitHub Project) vs "projectOwner"
  (owner/org of that Project, defaults to the repo owner) with tooltips.

### Added

- Release workflow (`release.yml`), `tools/check-release.mjs` and `tools/bump-version.mjs`.
- `install.ps1 -Check` detects stale installations (version, files, skill drift).
- SECURITY, CONTRIBUTING, CODEOWNERS, issue/PR templates; `engines.node >=20`.
- **User idea injection ("vocal ideas").** The canvas now has an idea box and a
  `add_idea` action, and the runner a `idea <repo> "<text>"` command. An idea is
  stored as a _seed_ (`state.seeds`, `status: new`) that does not start its own
  round; the next `plan` phase decomposes it into 1+ issues (label `user-idea`,
  `origin: user`) that flow through grill → issues → Project → implement → review
  exactly like the audit issues. The runner owns the seed lifecycle in `advance()`
  (`new → planned` leaving plan, `planned → triaged` leaving grill) with a
  `created_at` cutoff guard so an idea added after the current plan was emitted
  waits for the next round's plan. `planPrompt`/`grillPrompt`, the canvas UI
  (seeds panel), the `software-factory` skill and the README document the flow.
  Covered by 7 new regression tests.
- **Repo intake (continue a half-done repo).** A new `intake <repo>` runner command and
  `run_intake` canvas action call `readRepoInventory`, which reads the repo's open
  issues, open PRs and (when configured) Project items via `gh` into `state.inventory`.
  It is read-only and resilient: each failing source degrades to `[]` with a note and
  never throws, so intake can't break the loop. The round-1 `discover` and `plan` work
  orders consume the inventory to fold the roadmap around already-open work and to avoid
  recreating existing issues. `createIssuesFromDraft` now **adopts** a draft item that
  carries a real numeric `number`: it records the issue in `state.issues` (flagged
  `adopted: true`) and adds it to the Project _without_ calling `gh issue create`,
  de-duplicating by title and number, and only previews under `--dry`. The canvas shows
  an "Ingestar repo" button and an inventory panel. Covered by 11 new regression tests.

## v0.1.1

### Fixed

- Consolidated the fixes from #1 (PRs #5 and #6): factory cycle regressions, CSRF
  protection on `/action`, validated installer, unique dry-run numbering across rounds,
  safe contracts for dry-run, `init`, failed tasks, `complete` and `gh`.
- `SF_FAKE_GH` removed from production; `dry` is only required where implemented.
- The layout checker validates against the vendored Agent Plugins 1.0.0 schema and no
  longer claims full conformance; schema audit is instance-independent and only ENOENT
  counts as absence.
- Vendored schema ships its Apache-2.0 license and third-party notice.

### Added

- New Agent Plugins 1.0 layout with a namespaced extension
  (`com.github.copilot/extensions/software-factory`).
- `--dry` flag for the runner.
- `--project-owner` option for `init` (Project owned by a different owner).

### Changed

- Version bumped to `0.1.1` in `plugin.json` and the extension `package.json`.
- README «Option C» now references the `v0.1.1` tag.

## v0.1.0

- Initial release: canvas extension, runner and skill.

> > > > > > > e1eb171 (docs: consolidate CHANGELOG, refresh merge-order, document factory loop (#271))
