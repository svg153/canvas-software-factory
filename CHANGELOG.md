# Changelog

<!--
Convención CHANGELOG (estilo Keep a Changelog, issue #224):
  - `## [Unreleased]` es el ancla canónica: va siempre justo debajo del título y
    por encima de la última versión publicada.
  - Toda entrada nueva en desarrollo se añade bajo `## [Unreleased]`, nunca bajo
    una versión publicada — así los PRs apilados no generan conflictos de merge
    en cascada sobre este archivo.
  - Subsecciones canónicas, en este orden y una sola vez cada una:
    `### Added`, `### Changed`, `### Fixed`, `### Security`, `### Tests`.
  - Al liberar: `node tools/bump-version.mjs patch|minor|major` renombra el ancla
    al nuevo `## vX.Y.Z` y deja un `## [Unreleased]` vacío en la parte superior.
-->

## [Unreleased]

### Fixed

- **Closed GitHub issues no longer get re-dispatched (#482)**: `unclaimedIssues`
  lacked an open/closed gate, so an issue closed on GitHub whose delivery
  evidence was stale or missing (`blocked`, `failed`, or absent) stayed
  claimable and the runner kept emitting `implement` work orders for it.
  `classifyDelivery` now persists `issueState` (the issue's GitHub state) into
  the delivery evidence, `unclaimedIssues` skips issues with
  `delivery.issueState === "closed"`, and `refreshDeliveryEvidence` accepts
  `extraNumbers` so claimable issues that no task references also get their
  evidence refreshed on the first `sf next` call. Regression tests in
  `runner/test/issue-482.test.mjs`.
- **`audit` accepts both argument orders (#453 Phase E demo)**: work orders have
  historically emitted `sf audit record <repo> --axis …` (subcommand before the
  repo path) while the CLI parser only accepted the canonical `sf audit <repo>
record …`. Agents following the emitted work order hit the usage error and
  could not record findings. The parser now normalizes subcommand-first audit
  invocations (`record|show|summary|update`) to the canonical order; behavior
  for existing calls is unchanged. Regression test covers both orders,
  cross-order ledger visibility, and dedupe.
- **BOM tolerance for agent-written architecture JSON (#453 Phase E demo)**:
  the Grill agent wrote `architecture-r1.target.json` with a UTF-8 BOM and
  `architecture prepare` failed with "Unexpected token '\uFEFF'". The
  architecture seal now strips a leading BOM at the JSON parse boundary for
  the target request and issue draft (unit test included). Digests stay bound
  to the exact raw bytes, so post-signature replay validation is unchanged.
  Binary inputs (raw Ed25519 signature, public key) are not touched.

### Added

- **Aprobación del contrato por identidad de plataforma (ADR 0008, opción B)**:
  `sf.mjs architecture approve` escribe un registro `sf-architecture-approval/v1`
  que ancla `{repo, round, contractDigest, approver {login, id}, approvedAt}` al
  digest exacto del contrato, resolviendo la identidad autenticada vía
  `gh api user` y exigiendo allowlist `SF_APPROVAL_ALLOWED_LOGINS` (fail-closed).
  Cada lectura revalida digest e identidad en vivo; la ruta Ed25519 existente queda
  intacta y con precedence. Nuevo estado de inspección `platform-approved`.
  Documentado en `docs/architecture-contract-runner.md` y ADR 0008.
- **Projections version policy (`docs/projections-version-policy.md`)**:
  supported-CLI-version policy (0.4.0 frozen for the signed Phase E contract,
  0.5.0 superseded historical canary, 0.6.0 current production pinned by tag
  SHA and asset digests), pinning and contract-reproducibility rules, and the
  folder-layout Projection Pack evaluation (legacy `factory-core@0.2.0` kept;
  `0.3.0` proposal deferred to a separate change). Referenced from
  `docs/projection-packs.md`. Refs #453.
- **ADR 0008 — identidad de aprobación de contratos (#472)**: nuevo
  `docs/adr/0008-contract-approval-identity.md`. Documenta la problemática del par de
  claves Ed25519 local como identidad de aprobación del contrato `sf-architecture-contract/v1`
  (posesión ≠ identidad, escalado inviable, evidencia de fricción en la Fase E de #453)
  y compara tres soluciones: mantener el keypair local (fallback offline/bootstrap),
  aprobación con identidad de plataforma anclada al digest del contrato (review APPROVE /
  environment approval rule verificada vía `gh api`), y commits firmados GPG/SSH como
  refuerzo de no-repudio. Propuesta: conservar el anclaje de digests y delegar la
  identidad a la plataforma. Solo documentación; sin cambios de runner.
- **Native Projections producer/consumer and HTML viewers via v0.6.0 (#453, Phases B and C)**:
  the pilot workflow now pins `githubnext/projections` at tag `v0.6.0`
  (commit `c0d19fff983fc14f23d59643c0fb99c5ca608dd9`, linux-amd64 digest
  `sha256:d8a3851c…`) everywhere the CLI is pinned. A new `native` job runs the
  composite Action (`trust: true`, same-repository runs only) and the new
  `projections-pull-request.yml` wrapper calls the upstream reusable workflow at
  the same SHA with `html: true`, so comparisons, the sticky comment, snapshot
  publication, base-run reconciliation (#1005) and the per-projection interactive
  HTML viewers are all native and upstream-maintained. The runner's pinned-CLI
  resolver accepts 0.6.0 for the `.github/projections/<id>/` folder layout
  (candidate `gh-projections-060`); signed v0.4.0 contract gates, the
  structural-review-lab fixtures and historical 0.4.0/0.5.0 evidence keep their
  original pins because contracts bind tool version and digests.
- **Approval deadlock fix for the intent-bound architecture contract (#457)**:
  the Grill seal flow now proposes the intent plan first
  (`sf.mjs architecture intent --objective <text> [--head <sha>]`), persists it
  as `intent.json` (`sf-architecture-intent/v1`) and seals the unsigned contract
  against the _recomputed_ digest of that persisted payload. A bare
  `--intent-digest` with no persisted plan is rejected; a supplied
  `--intent-plan` whose recomputed `planDigest` differs from the persisted
  proposal is rejected instead of silently replacing it. At verification time
  (`architecture status` / `review`) the gate recomputes the intent digest from
  the actual persisted bytes: tampering after signing flips the gate to
  `inputs-changed` and re-blocks the transition. Covered by new unit tests and
  a real-CLI transition test through the external approval checkpoint; no
  second approval mechanism is introduced and owner signing stays external.

- **Reconciliación del contrato arquitectónico con la intención aprobada (#453 Fase D)**:
  el contrato firmado `sf-architecture-contract/v1` acepta ahora el campo opcional
  `intentDigest` (digest de la intención estructural aprobada en Grill,
  `sf-structural-intent-plan/v1`), cableado vía `sf.mjs architecture prepare
--intent-digest <planDigest>` o `SF_ARCHITECTURE_INTENT_DIGEST`. Retrocompatible:
  los contratos ya firmados sin `intentDigest` siguen verificando (campo
  ausente-legal; presente debe ser sha256 de 64 hex). El runner nunca deriva ni
  firma la aprobación de intención: sigue siendo externa y del owner (#427 intacto).
  `projection-intent.mjs` estrena `discoverIntentCandidates`, que deriva candidatos
  advisory acotados del historial real de rounds en `state.json`
  (`state.projections`, fuente `state.json:projections`, nunca auto-seleccionados),
  y los prompts de fase llevan la intención aprobada: Discover lista los candidatos
  con su procedencia, Grill instruye sellar el contrato con `--intent-digest`
  exigiendo re-aprobación si la intención cambia, y Review reporta las distinciones
  de revisiones. `architecture.mjs` estrena `revisionDistinctions` y el bloque
  `revisions` en `reviewArchitecture`: contrato base/HEAD ≠ commit de integración
  probado por CI (`merge_commit_sha`) ≠ su primer padre, digest de cada definición
  y extracción, y comparaciones esperado vs observado, todo advisory. Tests:
  `runner/test/issue-453.test.mjs` (6 casos).
- **Benchmark reproducible de architecture-review y corpus de evidencia (#419)**:
  nueva suite pública de fixtures deterministas en `experiments/architecture-benchmark/`
  (`corpus.mjs` + `run.mjs` + `demo.mjs`): corpus Git de 10 commits (`c0`–`c9`) con
  identidad y fechas fijas que hacen reproducibles todos los SHAs entre máquinas;
  9 categorías de fixture (adición/eliminación de job de workflow, arista de
  dependencia, ciclo de dependencias, cambio de schema, refactor puro, bug solo de
  lógica de negocio, drift de arquitectura, diagrama engañoso) más el registro de
  evidencia de capturas UI que apunta al pipeline Chromium offline de
  structural-review-lab (nunca imágenes fabricadas). Analizadores deterministas
  (jobs/aristas/ciclos de workflow, diff de dependencias, grafo de módulos y
  hallazgos directionales `claimed-*`/`undeclared-*` separando arquitectura
  declarada vs inferida y herramientas especializadas vs amplias) con verdicts
  por registro y falsos positivos/negativos reportados individualmente, jamás
  agregados en un score. `ground-truth.json` versionado con SHAs y salidas
  esperadas; `run.mjs` reconstruye el corpus, verifica reproducibilidad
  fail-closed y escribe `artifacts/architecture-benchmark/evidence-manifest.json`
  (coste cero: solo node+git, sin red ni LLM; tokens solo si se miden).
  `tools-catalog.json` fija versiones y licencias verificadas read-only vía
  gh api el 2026-12-12 (Projections CLI 0.4.0 digest-pinned, Archify PR Action
  v0.3.2 MIT, PR Lens v0.15.0 MIT, ArchiLens v0.19.1 licencia NOASSERTION pendiente
  de resolver, action-dependency-diff v1.7.1 MIT); las herramientas de terceros
  quedan `not-run` y diferidas al piloto público sobre las mismas revisiones.
  Workflow `architecture-benchmark.yml` (artifact 30 días) y test
  `runner/test/issue-419.test.mjs` que verifica SHAs, ground truth y analizadores.

- **Projections: shared extraction cache vs native MCP benchmark (#418)**:
  nueva librería pura `runner/lib/projection-cache.mjs` (sin red/CLI/trust/secrets) con
  claves SHA-256 ligadas a SHAs exactos de repo, digest de definición/extractor, versión
  pinneada del CLI y config relevante; validación fail-closed que rechaza payloads con
  aspecto de secreto (`ghp_`, `github_pat_`, `sk-`, `AKIA…`, bloques de clave privada,
  `access_token`/`api_key`/`password`, `Bearer …`); escritura atómica (temp + rename),
  límites (256 KB/entrada, 200 entradas/directorio), TTL explícito (24 h por defecto) y
  `probeNativeCache` de solo lectura que reporta procedencia `described`/`unknown` sin
  jamais inventar resultados. `tools/projections-cache-compare.mjs` añade el harness de
  comparación en la misma tarea: Path A `shared-cache` (lookup ligado a clave; sólo
  resultados conclusivos se cachean) vs Path B `native-mcp` (extracción fresca con el CLI
  pinneado); allowlist de binarios de solo lectura (`projections`, `gh-projections`, `git`;
  `gh` restringido a lecturas GET), `--stub` offline reproducible con fixtures, métricas de
  wall time, hit/stale/failure rates y bytes de contexto, telemetría de tokens/coste sólo si
  el fixture la provee (si falta: `null`/`unknown`, nunca cero), artefacto acotado
  `projections-cache-compare/v1` (≤1 MB) y exit 3 cuando la evidencia es incompleta.
  Advisory only: jamás autoridad de merge. Docs:
  `docs/projections-cache-benchmark.md`. Tests:
  `runner/test/issue-418.test.mjs` (claves, TTL, pruning, secretos rechazados, escritura
  atómica, allowlist, stub end-to-end, exit 3 por evidencia incompleta).
- **Upstream feedback publicada: comparaciones HTML expirativas y PR evidence
  artifacts (#421)**: nuevo registro canónico `docs/upstream-feedback-421.md` con
  los dos envíos ya publicados (verificado por API): comentario en
  githubnext/projections#876 pidiendo un input opt-in de HTML standalone por
  projection para el consumidor reusable, y comentario en la discusión GA de
  GitHub Community pidiendo Artifacts de primera clase en PRs. Incluye URLs
  reales, cross-referencias bidireccionales ya embebidas en ambos posts,
  mecánica de envío reproducible y plan de tracking (extensión futura según
  respuesta upstream). Desviación documentada: las referencias "blog article 3
  (PR #59)" y "research follow-up (#61)" no resuelven a esos artefactos en este
  repo, por lo que no se inyectaron enlaces en ninguno.
- **Projections: ciclo de vida del artefacto y publicación reviewer-first (#415)**:
  nueva librería pura `runner/lib/projection-lifecycle.mjs` (sin red/CLI/DOM) con
  `evaluateArtifactLifecycle` (evidencia ligada a par SHA inmutable; estados
  explícitos `current`/`stale-head`/`stale-base`/`expired`/`missing-binding`/
  `unverified`, nunca un falso "clear"), `planStickyCommentUpdate` (un único
  comentario sticky por PR con marcador, actualizado in situ, jamás toca comentarios
  ajenos), `planManagedDescriptionUpdate` (sección gestionada acotada en la
  descripción del PR que solo reemplaza su propio bloque de marcadores y conserva el
  texto humano), `planIssueArtifact` (plan de Issue Artifacts nativos versionados y
  compactos: enlaces https+github.com validados, binding SHA, caducidad; nunca bytes
  HTML crudos ni la UI no documentada de PRs) y `planPreviewApply` (plan de borrado
  revisado derivado solo de candidatos del inventario #422; sin confirmación explícita
  es solo documento de revisión; la eliminación de refs no garantiza borrado físico).
  `tools/projections-preview-inventory.mjs` añade `--apply-plan [--confirm]` (sigue
  sin borrar nada). Evaluación `gh pr comment --attach`: solo listas credenciales de
  usuario (OAuth/PAT clásico), sin soporte de installation tokens (cli/cli#14309); se
  rechaza introducir PAT en CI y la publicación se mantiene external-link-only.
  Docs: `docs/projections-review-artifacts.md` con la sección de lifecycle
  implementada. Tests: `runner/test/issue-415.test.mjs` (stale/expired/race, binding
  ausente, sticky comment crear/actualizar, sección gestionada acotada, issue artifact
  versionado sin contenido ejecutable, apply plan con salvaguardas, paginación y
  límites). Extensión futura: el paso de borrado real (requiere `contents: write` y
  autorización humana explícita) y la validación de límites de tamaño/integridad de
  Issue Artifacts.

- **Projection packs factory-owned con instalador aditivo opt-in (#365)**: nuevo
  catálogo versionado `projection-packs/factory-core/pack.json` (esquema
  `projection-pack/v1`: packId, versión semver, CLI compatible, IDs de las dos
  projections P0 `factory-pipeline` y `agent-topology`, rutas destino + sha256,
  perfil, clase de trust, procedencia y licencia) e instalador
  `tools/projection-pack.mjs` con `plan`/`install`/`rollback`: aditivo (nunca
  sobrescribe; los ficheros del usuario que difieren se reportan como conflicto y
  se dejan intactos), idempotente, atómico, offline, fail-closed (rechaza
  traversal, rutas absolutas, symlinks, checksums inválidos, targets duplicados y
  > 1 MB) y sin ejecutar nunca contenido del pack ni del repo destino; marcador de
  > versión `.github/projections/.projection-pack.json` con checksums por fichero
  > para rollback explícito. ADR `docs/adr/0007-projection-pack-distribution.md`
  > (copia aditiva versionada vs ficheros repo-local vs registry externo no
  > verificado; herramienta vs pack) y `docs/projection-packs.md` (flujo, autoría
  > de packs de terceros, extensiones futuras: segundo repo de validación,
  > `projections enforce`, sf-install #417, renderer custom). Tests:
  > `runner/test/issue-365.test.mjs` (manifiesto real verificado, plan
  > determinista, instalación idempotente, conflicto con fichero de usuario,
  > rollback selectivo, packs maliciosos rechazados, detección de fase cambiada y
  > arista de harness privilegiada, fallo explícito ante source no parseable).
- **Distribución de projection packs vía sf-install (#417)**: el instalador
  canónico `tools/sf-install.mjs` acepta `--repo DIR` con `--projection-pack` /
  `--projection-pack-rollback` y `--pack-dir DIR` para distribuir el pack
  `factory-core` (sube a 0.2.0) sobre el mismo contrato `projection-pack/v1`:
  dry-run aditivo que no escribe nada, instalación fail-closed offline (sin red,
  sin ejecutar contenido del pack, sin fork upstream y sin otorgar trust) y
  rollback que solo borra ficheros del pack no modificados por el usuario; las
  operaciones de pack funcionan sin `--harness` y combinables con él. Nuevo
  comando `update` in situ en `tools/projection-pack.mjs` (reemplaza ficheros
  del pack no editados por el usuario de forma atómica, conserva conflictos y
  ficheros eliminados del pack como `retained`; sin marcador degrada a install).
  El manifiesto declara ahora `portable: true`, `coverage: "declared-only"`,
  `renderer: "graph"` por projection (fallback nativo; renderer custom solo es
  metadato opcional) y `rules[]` pinnadas por checksum — entra
  `factory-pipeline.rules.yaml` en el pack (4 ficheros). Docs:
  `docs/projection-packs.md` (sección de distribución sf-install) y addendum en
  `docs/adr/0007`. Tests: `runner/test/issue-417.test.mjs` (fixture cross-repo,
  update in situ con conflictos/retained, dry-run sin escrituras, distribución
  end-to-end vía sf-install en Windows/Linux portable, superficies opcionales
  fail-closed y garantía de sin-`child_process`/sin-red).

**`sf resume`: manifiesto de continuación (#347)**: nuevo comando determinista y de
solo lectura que emite el estado durable del round en una sola pantalla: round/fase,
issues abiertas agrupadas por eje de auditoría (`audit:<eje>`), cobertura y huecos del
ledger, presupuesto de hallazgos, PRs abiertos y siguiente work order. `--json` devuelve
el manifiesto; sin flag, un prompt de continuación listo para pegar que marca los ejes
ya cubiertos para NO re-auditarlos tras un handoff. El canvas expone el botón
«Copiar continuación» (acción `resume`) que copia ese texto al portapapeles.

- **Panel de evidencia de Projections en Canvas (#414)**: la sección
  «Revisión estructural · Projections» ahora muestra evidencia dry-run publicada
  por CI como **enlaces externos** validados (`target="_blank"
rel="noopener noreferrer"`) — URL del artefacto HTML interactivo (un clic), PNG
  de respaldo, estado de comparación, cobertura, y aviso de caducidad
  (`CADUCADA`/expirando en una ventana de 48 h). Nueva lib pura
  `runner/lib/projection-evidence.mjs` (validación de URLs https+github.com,
  frescura, y parseo defensivo de artefactos no confiables con binding SHA
  base/head de 40 hex y tope de 1 MB) y flags `--artifact-url/--png-url/--expires-at`
  en `tools/projections-dry-run.mjs` que emiten un bloque `evidence` aditivo con
  `delivery: "external-link-only"`. El HTML descargado nunca se incrusta ni se
  ejecuta bajo el origen de Canvas (compatible con la CSP del repo); el visor
  aislado sandboxed queda como extensión futura ligada a
  githubnext/projections#876. El panel también permite cargar un artefacto JSON
  dry-run desde disco para inspección. Tests: `runner/test/issue-414.test.mjs`
  (12 casos: rechazo de URLs inseguras, límites de frescura, parseo de
  artefactos, binding SHA en dry-run y render seguro).

- **Dry-run harness y decisión go/no-go de Projections (#364)**: nueva herramienta
  `tools/projections-dry-run.mjs` que produce un artefacto de evidencia estructural
  acotado (`projections-dry-run/v1`, advisory-only, ≤1 MB) para UN PR real, con modo
  stub determinista offline y modo live; exit 0 solo con evidencia concluyente y
  exit 3 ante evidencia incompleta (proveedor ausente, documento malformado,
  timeout, head obsoleto) para que nunca se lea como «clear». `projections.mjs`
  añade ventana de ejecución acotable (`clampTimeoutMs`, 1–150 s, por defecto 25 s) y
  clasifica timeouts como incomplete explícitos. Docs:
  `docs/projections-go-no-go.md` (decisión GO advisory / NO-GO gating con medición
  overhead/cobertura contra el PR real #438) y sección «Remaining work» de
  `docs/projections-pilot.md` actualizada con los hijos #414–#421/#365. Tests:
  `runner/test/issue-364.test.mjs` (fixtures deterministas, proveedor ausente,
  timeout, stale head, dedupe, sin `--trust`/instalaciones, gate opt-in intacto).
  **Docs: cachés de CI documentadas (#402)**: nueva subsección «CI caches» en
  `docs/troubleshooting.md` (Tests and CI) verificada contra los workflows
  reales: qué se cachea hoy (npm raíz vía `cache: npm` en setup-node en
  `validate.yml`/`release.yml`; navegadores Playwright vía `actions/cache@v4`
  en `validate.yml`), cómo se ve un cache-hit/miss en los logs de cada acción,
  por qué los forks y ramas no comparten cachés (scoping por repo+rama) y pasos
  para forzar regeneración (expiración a 7 días, bump de key, purga desde
  Actions → Caches, limpieza local npm/Playwright).
- **Docs: ticket SSE para `/events` (#393)**: `docs/api.md` documenta `POST /events-ticket` (request, response y TTL de 15 min) y el parametro `?ticket=` para la ruta `GET /events` (fallback `?token=` marcado como deprecado); `docs/troubleshooting.md` describe el flujo de ticket y senala el fallback `?token=` como deprecado. Verificado contra `runner/lib/http.mjs` (#381).
- **Guard de convergencia y presupuesto decreciente de hallazgos (#349)**: `advance`
  expone `converged`/`reason`/`budget_remaining` en toda su salida y para la fábrica
  (`status: done`) cuando el round en curso no aporta hallazgos materiales (P1/P2)
  nuevos, sin abrir otra ronda de descubrimiento. `init --audit-budget N` fija un
  override del presupuesto por round; `createIssuesFromDraft` no materializa más
  issues nuevas que el tope del round (el resto se pospone con nota en `state.notes`).
  Re-auditar un eje ya cubierto por el ledger exige `--force-audit --reason`
  (exit 2, sin tocar el estado). `sf status` expone `converged`/`reason`/
  `budget_remaining` en top-level. Tests: `convergence-guard-349.test.mjs`.
- **Política de `state.notes` del runner (#362)**: nuevo `runner/lib/notes-policy.mjs`
  con dedupe de entradas `project add failed for #N: ...` idénticas (los reintentos
  del bucle ya no inflan las notas), rotación acotada a las 120 líneas más recientes
  preservando SIEMPRE las notas de bloqueo (`bloqueada/blocked/blocker`), y limpieza
  bajo demanda. La política se aplica al escribir `state.json` (`writeStateUnlocked`,
  sin mutar el estado en memoria del caller) y en `logAndAdd` no se vuelve a anotar
  una entrada project-add ya presente. Nuevo comando `sf notes <repo> [--clean]`
  para inspeccionar y limpiar notas. Tests: `runner/test/notes-policy.test.mjs` (10).
- **Secret scanning bloqueante en CI (#338)**: `tools/check-secrets-diff.mjs` escanea
  las líneas añadidas del diff del PR usando los `SECRET_PATTERNS` de
  `runner/lib/state.mjs` (`redactSecrets`, fuente única de patrones) y hace fallar el
  gate (exit 1, sin `continue-on-error`) con mensaje accionable si detecta credenciales.
  Gate cableado en `validate.yml` solo para eventos `pull_request` (base ref vía env,
  `contents: read` heredado). Exentos: `tools/test/**` (secretos fakes legítimos).
  Self-test incluido: `tools/test/check-secrets-diff.test.mjs` (falso negativo, falso
  positivo, exención y exit codes del CLI).
- **Convergencia de auditorías en el canvas (#350/#349)**: ledger `state.audit` con huella
  estable `eje|archivo|línea|regla`, CLI `sf audit record|show|update` (un hallazgo repetido
  devuelve `known` y no genera trabajo nuevo) y panel **Convergencia** en el canvas con
  presupuesto decreciente por round, cobertura por eje y últimos hallazgos. Los prompts de
  `discover`/`review` registran cada hallazgo en el ledger.
- **`docs/audit-convergence.md`**: análisis de por qué los bucles de auditoría abiertos no
  convergen, con las causas mapeadas al runner (`prompts.mjs`, `sf.mjs`, `state.mjs`) y
  cuatro propuestas (ledger, presupuesto, contrato de evidencia y `sf resume`) agrupadas en
  el epic #352.
- **Serie Graph-first round 4 (#173–#182)**: entrega verificada, WIP=1 y vistas primarias.
  - **Evidencia de entrega (#174)**: `lib/delivery.mjs` clasifica cada issue como
    `unknown | blocked | implemented | waiting | merged | failed` a partir de las
    referencias de cierre de GitHub, la base objetivo y la integración del commit de
    merge (`git merge-base --is-ancestor`, válido para merge/squash/rebase). Solo
    `merged` libera dependientes; un fallo de API es `unknown` y bloquea (fail-closed).
    Las tareas no-code se satisfacen con cierre `completed` explícito.
  - **WIP=1 merge-first (#176)**: `next` emite una sola issue de implement a la vez
    (`wip_limit` opt-in) y no abre trabajo nuevo mientras haya una entrega en curso; el
    feedback de PRs abiertos sigue fluyendo. Sin PRs apilados por defecto.
  - **Readiness y política de merge (#177)**: `lib/pr-readiness.mjs` clasifica cada PR
    (`merged | closed | draft | conflict | behind | waiting_checks | waiting_review |
ready | unknown`), ordena el PR train por ola y planifica el merge con `--repo`
    explícito. Nuevos comandos `sf prs` y `sf merge` (plan por defecto; `--yes` manual,
    `--auto` auto-merge nativo opt-in; nunca `--admin`/`--no-verify`). Rebase solo de
    ramas propias con `--force-with-lease`.
  - **Relaciones no bloqueantes (#175)**: `lib/relations.mjs` normaliza
    `relates_to`/`duplicate` con `scheduling: false`; nunca alteran el DAG ni liberan
    dependencias. `sf status` expone `nonblocking_relations`.
  - **Issue types y fields nativos (#173)**: `lib/issue-metadata.mjs` con gate de opt-in
    (`state.config.graphFirstIssueTypes` / `SF_GRAPH_FIRST_ISSUE_TYPES`) y capability
    tri-estado; mapeo Epic/Phase/Task/Spike con fallback Feature/Task; los valores de
    campos restringidos no se exponen. Con el flag, la creación usa `--type`.
  - **Plan a nivel roadmap (#178)**: `lib/planning.mjs` (`previewPlanOrder`,
    `partitionReplan`, `seedsAfterCutoff`); `sf next --dry` incluye `planning_preview`
    en la fase `implement` (orden, olas y motivos de bloqueo por evidencia).
  - **Migración de estado versionada (#180)**: `lib/state-migration.mjs` + `sf migrate`
    (`--dry` plan, `--yes` backup 0600 y migración). Idempotente y no destructiva:
    nunca borra issues/tareas/seeds/PRs ni cambia status/phase/round.
  - **Vistas primarias de grafo (#179)**: `lib/views.mjs` (`issueTree`, `criticalPath`
    por número de nodos, `nextActions`, `leafProgress`); el canvas muestra resumen
    accionable (en curso, siguiente, bloqueos con evidencia, hojas entregadas), árbol
    de épicas y resaltado del camino crítico.
- **ADR 0001 y 0002** (`docs/adr/`): retención del Kanban interno como vista secundaria
  frente a repository boards nativos, y rechazo de la adopción obligatoria de
  Kojo (upstream pinneado, sin runtime/coste nuevo) con un fixture puro de contrato de
  resultado como follow-up opcional.

- Renderizado progresivo en el canvas (#292): las listas grandes ya no pintan todo
  de un golpe. Pipeline de issues, master-detail, tablero kanban, olas, orden de
  merge e inventario muestran una ventana inicial acotada (15/15/12/8/20/20) con
  botón «Ver más (X restantes)» que expande client-side sin refetch. Además el
  truncado del inventario a 200 items ya no es silencioso: `readRepoInventory`
  anota en `inv.notes` cuando una fuente alcanza el límite y el canvas muestra
  ese aviso.

- Documentación de usuario y operador (#117): `docs/api.md` (comandos del runner CLI,
  servidor HTTP, autenticación, endpoints y acciones), `docs/architecture.md` (diagrama de
  componentes, flujo de datos y layout del estado `.software-factory/`) y
  `docs/troubleshooting.md` (fallos comunes del runner, HTTP y tests). El README enlaza
  ahora los cinco documentos de `docs/` en una nueva sección "Documentation".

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
- **Projections: intención estructural aprobada end-to-end (#416)**: nuevo módulo puro
  `runner/lib/projection-intent.mjs` que integra Discover → Plan → Grill → Implement →
  Review sobre el mismo intent aprobado, sin segundo orquestador: descubrimiento acotado
  de candidatos (history ≤20 rondas, ≤3 candidatos, nada auto-seleccionado), plan con
  digest SHA-256 canónico sobre `graph/v0`/`dag/v0`/`architecture/v0` y alcance de
  invariantes, grill con aprobación explícita del owner ligada al digest exacto (plan
  reescrito = `digest-mismatch` + `stale`, sin auto-rewrite), evidencia acotada de
  work-order más plan compacto versionado de Issue Artifact (vía `planIssueArtifact`,
  #415), comparación current-vs-planned (delta requerido) y planned-vs-built (veredicto)
  con chequeo exhaustivo de invariantes y puntos ciegos semánticos declarados, y review
  advisor-only (digest exacto + binding base/head + reglas confiables; la autoridad de
  merge sigue siendo externa). Cinco fixtures públicos en
  `.github/projections/intent-fixtures/` (intent aprobado, cambio estructural
  inesperado, punto ciego semántico, regla negativa, plan obsoleto) sin LLM, con tests
  en `runner/test/issue-416.test.mjs` y documentación en `docs/projections-intent.md`.

### Changed

- **Publish-preview replaced by the native pipeline (#453, Phase B)**: the custom
  Python `publish-preview` job (git-blob publication + sticky comment) and the
  single-file `pr-ci-diff.html` artifact were removed from
  `projections-pilot.yml`; upstream `compare`/`comment` via the reusable workflow
  now own comparison, sticky comment and snapshot publication. Differential
  evidence is kept: the controlled planned-vs-built single-file example, PNGs and
  SARIF inside `projections-pilot-evidence`, repeatability checks and the
  exploratory sweep (updated for the v0.6.0 nonzero exit on unknown `-p` ids,
  #1018). The pilot workflow also runs on pushes to `main` so base runs produce
  the artifact the comparison needs.

- **Layout por carpeta de Projections v0.5.0, lado factory (FASE A de #453)**: las
  definitions del repo factory se migran del layout plano
  (`.github/projections/<id>.json`) al layout por carpeta de Projections 0.5.0
  (`.github/projections/<id>/projection.json`, con `rules.yaml` junto a la
  definition) mediante `projections migrate` del CLI v0.5.0 (digest-pinned;
  checksums verificados contra la release oficial `v0.5.0`). El pack
  `factory-core@0.2.0` actualiza solo sus rutas `source`; los `target` instalados
  y sus sha256 siguen planos y legibles por el CLI 0.4.0 que declara
  `compatibleCli` (bytes idénticos, misma versión de pack). El workflow del pilot
  pinnea el CLI v0.5.0 (`10a70abe…dd6c1`) y su sweep usa los candidatos por
  defecto (`explore --sweep`, que en 0.5.0 explora candidatos por extractor en vez
  de `-p <id>`); `structural-review-lab` añade el mismo CLI v0.5.0 pinneado para
  la comparativa histórica contra las definitions del repo y mantiene 0.4.0 en sus
  fixtures reproducibles. Los contratos Ed25519 firmados
  (`sf-architecture-contract/v1`, gate `projections 0.4.0` del runner sobre repos
  destino) y las evidencias históricas 0.4.0 quedan intactos; no se ejecutó
  `enforce --record` ni se re-registró ninguna excepción.

- **Docs: cierre del epic #352 (convergencia de auditorías)**: `docs/audit-convergence.md`
  marca los criterios del epic como cubiertos con referencia a los PRs ya mergeados
  (#366 ledger #350, #433 guard de convergencia #349, #363 contrato por eje #348,
  #441 `sf resume` #347), actualiza la sección «Estado de implementación» (F2 completa)
  y añade una sección de cierre con el mapeo criterio→evidencia (sub-issues enlazadas,
  orden #350→#349, parada por convergencia con motivo en `advance`). Sin cambios de código.

- **Subset de `material-symbols-outlined` (~4 MB → ~20 KB) (#387)**: el woff2 variable del canvas solo necesitaba los 24 glifos (ligaturas) usados por `index.html`. Se regeneró el subset con `fontTools` (Subsetter sobre los codepoints de entrada + inyección de la tabla GSUB/`liga` mínima), conservando nombre de archivo, firma `wOF2`, ejes variables (`wght`/`FILL`/`GRAD`/`opsz`) y el serving con `Content-Type: font/woff2` del runner. Verificado: los 24 iconos renderizan como glifos reales en el navegador con el subset. Al añadir un icono nuevo hay que regenerar el subset (ver comentario en `fonts.css`).

- **`sf next` deja de tardar ~45 s con cientos de issues (#331)**: el comando central del
  bucle hacía una llamada `gh` **en serie** por PR abierto (`syncPrStatuses`) y por objetivo de
  dependencia (`refreshDeliveryEvidence`): ~75 subprocesos de 0,5–0,8 s por invocación, mientras
  el mismo cálculo con `--dry` tardaba 98 ms. Ahora `lib/pool.mjs` ejecuta ambas fases con
  concurrencia acotada (8) y la evidencia de entrega se reutiliza durante 90 s
  (`SF_DELIVERY_TTL_MS`, `0` la desactiva). La caché no puede cambiar de fase con evidencia
  rancia: si no queda trabajo reclamable y se saltó alguna lectura, `next` repite la
  reconciliación **sin caché** antes de decidir. Medido con 500 issues: 53,3 s / 45,0 s /
  39,8 s → 10,5 s en frío y 1,2 s en las siguientes.

- **La cola de decisiones del Centro deja de llenarse de no-decisiones (#329)**: cada issue
  bloqueada por dependencia generaba su propia tarjeta, así que con 180 bloqueadas la cola se
  llenaba de ruido mecánico y las decisiones reales (fallos, PRs en revisión) quedaban fuera de
  la ventana de 8. Ahora el bloqueo se agrega en una tarjeta (`Bloqueado · N issue(s)`, con tres
  números de muestra y puntero a «Olas y merge») y las decisiones reales siguen siendo
  individuales. Además la cola pasa a rejilla adaptable (2–3 tarjetas por fila) en vez de una
  columna: medido con 500 issues, 953 px → 170 px y el pipeline vuelve a la primera pantalla.

- **El filtro del grafo localiza el resultado (#327)**: al atenuar en vez de ocultar (decisión
  de #179 para no perder la forma del DAG), con 500 issues el nodo coincidente podía quedar a
  6.700 px del borde superior sin ninguna señal. Ahora `#graphStats` muestra
  `N de M coincidencias` (o `sin coincidencias para «q»`) y `#graph` se desplaza a la primera
  coincidencia **solo cuando cambia el filtro**, para no pelear con el scroll del usuario en
  cada tick SSE.

- **Escala del grafo y reparto del espacio con cientos de issues (#321)**: con 500 issues
  el SVG medía `100010 × 86` (una sola fila, 66× el ancho de la ventana) y, al abrir una
  pestaña del dock, `main#views` quedaba oculta pero conservaba su `flex:1`, dejando ~430 px
  de zona muerta.
  - `graphLayout(state, { maxCols })` envuelve cada ola en filas de como máximo `maxCols`
    nodos; `colsForWidth(px)` deriva las columnas del ancho real disponible para que el SVG
    quepa sin escalar el texto de los nodos.
  - `#graph` tiene su propio viewport (`overflow:auto; max-height:62vh`): con 500 nodos el
    DAG mide 11.374 px de alto y así la cabecera, los chips y la próxima acción siguen
    visibles al recorrerlo.
  - El dock es el panel principal cuando la pestaña activa es suya: `#views` se oculta y el
    panel se ancla con `top: var(--dock-top)` / `bottom: 20px` (+428 px de área útil).
    `--dock-top` se recalcula tras cada render, al plegar el drawer de ajustes y al
    redimensionar, en lugar de fijarse una vez.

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

- **Windows-only test failures in architecture tests and install-tests
  (follow-up of #453)**: `runner/test/architecture.test.mjs` (and the
  `tools/architecture-contract-native.mjs` helper) resolved the CLI `file://` URL
  with `decodeURIComponent(cli.pathname)`, which yields `/C:/...` on Windows and
  produced `MODULE_NOT_FOUND` in tests 3 and 15; both now use `fileURLToPath()`
  from `node:url` (equivalent on POSIX). The `sf-install: rutas por arnes` test in
  `tests/install-tests.ps1` imported `sf-install.mjs` via a cwd-relative specifier,
  so running the suite from any directory other than the repo root made node fail,
  `$out` stayed null and `.Replace()` threw; the test now imports the module by
  absolute file URL, runs from a foreign cwd (temp dir) to prove cwd-independence,
  and asserts the exit code before parsing the output. Architecture suite: 14 pass /
  0 fail on Windows; install-tests: 28/28 from repo root and from the runner dir.

- **Projection ID discovery path in architecture work orders (#453 Phase E
  demo)**: Plan and Grill work orders required "the ID of an existing static
  projection" but never told the agent how to discover one. On a target repo
  without repo-local definitions the agent failed closed, wrote no target and
  no report, and the Grill task failed. `architecturePlanNote` now ships the
  discovery commands (`projections list --revision <base> --json` — the CLI
  rejects a positional `<base>` —, `projections extractor list`,
  `projections show <base> -p <id> --definition-revision <base> --json
--no-cache`) with a unit test covering both work orders. A second demo run
  showed the agent prefixing the pinned CLI with an unrelated harness binary
  (`unknown command "projections"`); the note now pins the `projections`
  binary itself (`projections --version` must report `projections 0.4.0`,
  never invoked as another CLI's subcommand), asserted by the same test.
- **Check `reproducible` del structural-review-lab y gate de secrets #338
  bloqueaban la CI sobre el layout por carpeta (seguimiento de #453)**: el
  adapter advisory (`runner/lib/projections.mjs`) ahora detecta el layout del
  checkout (`detectProjectionLayout`) y pinnea el CLI que le corresponde
  (folder ⇒ 0.5.0 vía `gh-projections-050`, flat ⇒ 0.4.0), fail-closed si el
  CLI pinneado no está; el default de producción sigue en 0.4.0 (contrato
  Ed25519 firmado y política advisory intactos). Cubierto por 3 tests nuevos en
  `runner/test/projections.test.mjs`. Además, el job `test` de `validate.yml`
  pasa a `fetch-depth: 0`: con el clon shallow por defecto el gate bloqueante
  de secret scanning (#338) no encontraba merge base y fallaba con exit 128 en
  todos los eventos pull_request; el gate sigue bloqueante y ahora escanea el
  diff real. Limpieza de eslint (código muerto, sin cambios de comportamiento)
  en 8 archivos (Refs #456).

- **Atribución de anchors de inserciones al final de sección en
  `changelog-overlap.mjs` (#394)**: `changedOldLinesFromPatch` empujaba las
  inserciones (+) a la oldLine de la posición de inserción, de modo que una
  inserción al final de una sección (justo antes del `###` siguiente) se
  atribuyen al anchor de la sección equivocada (falso negativo informativo en
  el reporte de solapamiento). Ahora las inserciones se anclan a la línea old
  precedente (`oldLine - 1`), atribuyéndolas a la sección correcta; cubierto
  por `tools/test/changelog-overlap.test.mjs`.

- **Canvas mudo tras reiniciar el runner: el actionToken ya se refresca al recibir 401
  (#392)**: el runner regenera el actionToken en cada arranque (`runner/lib/http.mjs`),
  así que el token que el canvas pidió en el boot quedaba obsoleto: `/state`, `/action` y
  `POST /events-ticket` respondían 401 y el panel no volvía a pedir el token (quedaba sin
  eventos hasta recargar a mano). `app.mjs` centraliza las llamadas autenticadas en
  `authFetch`: ante un 401 re-fetch de `/token` y un único reintento (misma política
  acotada que el reconnect de `/events` de #381, sin bucles). Tests en
  `runner/test/ui-gaps.test.mjs` (401 → refetch → retry en `/state` y `/action`, y
  acotación del reintento).

- **Placeholder `{{csp-nonce}}` inexistente en la CSP desktop (#385)**: el ADR-0003 y
  `tauri.conf.json` afirmaban que Tauri rellenaba `{{csp-nonce}}` por página en runtime;
  verificado contra la documentación oficial y el código de Tauri v2 que ese placeholder no
  existe (el mecanismo real —hashes y tokens `__TAURI_SCRIPT_NONCE__` inyectados en
  build-time, nonces aleatorios añadidos a la CSP servida en runtime por asset— no requiere
  placeholders en la CSP del usuario). Se elimina el nonce literal inerte de `script-src`,
  se corrige la redacción del ADR con fuentes citadas y se blinda la regresión en
  `desktop/test/desktop.test.mjs`.

- **Comentario rancio del tally en `cmdSyncDeps` (#384)**: el comentario en `runner/sf.mjs`
  afirmaba que los fallos caen bajo la key `error` (singular), pero el tally de
  `lib/dependencies.mjs` inicializa `errors` (plural). Comentario corregido para
  reflejar el campo real; la logica `(t.error || 0) + (t.errors || 0)` no cambia.

- **Pestañas sin semántica ARIA (#325)**: `#tabs` y `#docktabs` declaraban `role="tablist"`
  pero sus botones no eran `role="tab"`: un lector de pantalla anunciaba «pestañas» sin
  ninguna, sin estado de selección ni relación con el panel, y el tabset solo era navegable
  con los atajos 1–5. Ahora los 8 botones declaran `role="tab"`, `id`, `aria-controls`,
  `aria-selected` y roving `tabindex`; los 8 paneles son `role="tabpanel"` con
  `aria-labelledby`, y `←`/`→`/`Home`/`End` cambian de pestaña con activación automática.

- **Aviso pre-flight contradiciendo la carpeta asignada (#323)**: con el servidor lanzado con
  `--repo` (o abierto sin `?repo=`), la cabecera mostraba `Carpeta local: …` mientras el aviso
  superior seguía pidiendo «Asigna la carpeta del workspace…». `repo` solo se asignaba en
  `applyRepoPath()`, así que `loadRepo()` pintaba la ruta resuelta pero nunca refrescaba el
  aviso. Ahora se rastrea la carpeta resuelta por el servidor (`state.repo_path`) y el texto
  describe las consecuencias reales del arranque.

- **Dock sin panel y sin espacio muerto (#321)**: con una vista principal activa y el dock
  abierto, las seis secciones del panel estaban ocultas y `#dock-body` se pintaba como una
  caja vacía de 49 px flotando bajo el contenido; además, con una pestaña del dock activa la
  vista principal vacía seguía reservando su alto. Ahora el cuerpo del panel solo existe si
  la pestaña activa es del dock (`.dock.panel-open`) y, en una vista principal, el botón del
  dock abre su última pestaña usada (`sf.docktab`) en vez de mostrar un hueco.

- **Detección de deriva de la instalación (PR #319)**: al reinstalar la extensión a mano
  aparecieron tres huecos reales:
  - `install.ps1 -Check` solo buscaba ficheros **faltantes**, así que un módulo obsoleto
    (`debug-allow.mjs`, retirado del repo hace tiempo) sobrevivía mientras el check decía
    «sincronizada». Ahora reporta obsoletos (sin contar `node_modules`, `artifacts/`,
    `.software-factory/` ni los marcadores) y explica cómo retirarlos.
  - `install.ps1` no borraba nada por diseño, así que la deriva no podía auto-repararse:
    ahora mantiene `.sf-shipped.json` y retira **solo** lo que instaló antes y ya no
    existe en el origen, dejando intactos los ficheros del usuario.
  - `sf-install.mjs --check` trataba la falta de marcador como «no instalado» aunque
    todos los ficheros coincidieran (el caso tras `install.ps1`, que no escribe ese
    marcador); ahora verifica por huellas y lo indica.
  - `docs/harnesses.md` documenta los dos layouts (canvas de la app vs runner dentro del
    skill) y qué verificador corresponde a cada uno.

- **Escala, robustez y accesibilidad del canvas (PRs #316 y #317)**, detectado
  probando un repo real de 300 issues en el navegador:
  - Un `depends_on` no-array (estado editado a mano o legacy) lanzaba
    `number 1 is not iterable` y tumbaba el grafo, el tablero y `sf next`, dejando el
    panel en blanco. Nuevo `asDepList()` en `graph.mjs` lo normaliza al vuelo.
  - El árbol de épicas pintaba todos los nodos en cada evento SSE: ahora se aplana y
    pagina con `renderPaged` (40 + «Ver más»), con tope de profundidad.
  - `nextActions`/`blockedReasonOf` construyen el índice una vez (≤2 ms con 1000 issues)
    y el motivo de bloqueo refleja `dep_state` nativo (cyclic/removed/external…) en vez
    de mostrar la issue «bloqueada» sin explicación.
  - `ui.mjs`/`app.mjs` se servían sin `Cache-Control: no-store`: el navegador
    conservaba la UI antigua tras actualizar.
  - Un fallo de render dejaba el panel en blanco; ahora el banner `#renderError` explica
    el problema y sugiere `sf migrate`.
  - `sf migrate` no reparaba un estado ya marcado con el esquema vigente aunque tuviera
    campos mal formados; ahora valida siempre, normaliza un `depends_on` escalar a lista
    (sin descartarlo) y sigue siendo idempotente.
  - Accesibilidad: el `role="tree"` ya no contiene el botón «Ver más» ni la nota (ARIA
    válido), los treeitems llevan `aria-setsize`/`aria-posinset`, el foco se **preserva
    entre renders** (click y ticks SSE), y los nodos del grafo son alcanzables por
    teclado (`tabindex`, `role="button"`, Enter/Espacio abre el inspector).
  - La cola de decisiones no trunca en silencio y las semillas se paginan;
    `.dagNode.dim` atenúa el nodo completo.

- **Hallazgos de auditoría del round Graph-first (PRs #309, #310, #312)**:
  - `sf merge` ejecutaba `gh pr merge` sin `--repo`: con un cwd distinto, el número de PR
    podía resolver a otro repositorio. Ahora `planPrMerge` emite siempre `--repo`
    validado (también en el preview de `sf prs`/`sf merge`).
  - La puerta de evidencia podía quedar fail-open: un merge verificablemente no
    integrado (`false`) quedaba enmascarado por otro no verificable (`null`). La
    agregación es fail-closed: cualquier `false` gana y bloquea la entrega.
  - `refreshDeliveryEvidence` no comparaba `reason`: un motivo nuevo no se persistía y
    las notas de fallos recurrentes se descartaban. Ahora compara `reason` y `sf next`
    persiste también cuando hay notas nuevas.
  - El lock de `state.json` tenía `LOCK_TIMEOUT_MS` (15 s) menor que `LOCK_STALE_MS`
    (30 s): la recuperación de un lock huérfano era inalcanzable. Timeout 45 s con
    re-validación contenido/mtime (anti-TOCTOU) y borrado solo del lock propio.
  - `server.mjs` aceptaba flags sin valor (`--repo` al final) y fallaba con
    `TypeError: Path must be a string`; ahora responde «falta valor para --flag».
  - `tools/check-release.mjs` fallaba con `TypeError` si `plugin.json` no tenía
    `version`; `tools/check-workflows.mjs` ignoraba workflows `.yaml`.
  - E2E del canvas: el repo temporal no se borraba y la carga se esperaba con un
    `waitForTimeout(2000)` que podía dejar escapar errores tardíos.
  - `defaultState` no incluía `schema_version` ni `notes`: un repo recién inicializado
    reportaba `sf migrate` como necesario y un aviso engañoso.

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

- **`issue_failures` sobrevive la redacción de claves en state.json (#221)**:
  `writeStateUnlocked` redacta claves y valores (`out[redactSecrets(k)] = walk(v)`),
  pero `runner/lib/gh.mjs` indexaba y consultaba `issue_failures` por el título crudo:
  tras un reload, una clave alterada al persistir rompía la lookup (el loop-guard se
  reseteaba y el `delete` post-éxito era noop). Ahora las claves se normalizan con la
  misma función del embudo y, como `redactSecrets` no es inyectiva (dos títulos con
  secretos distintos colapsan al mismo valor), `failureKey` añade un digest SHA-256 del
  título crudo cuando la redacción lo altera (separado por " #" y validado como punto
  fijo del embudo, con fallback al digest a secas). La `signature` pasa a ser un digest
  del JSON de `args` (el título crudo embebido se redactaba en el valor persistido y
  rompía la comparación post-reload). Para títulos sin pinta de secreto la normalización
  es identidad, así que registros previos siguen siendo compatibles; los que quedaron
  bajo la clave redactada antigua se migran a la nueva (un único reintento inofensivo,
  sin entradas huérfanas). Tests de regresión en `runner/test/regressions.test.mjs`
  (loop-guard determinista, delete post-reload, no-colisión entre títulos que redactan
  igual, títulos acabados en `clave=valor` y migración de registros legacy).

### Security

- **Retiro del fallback `?token=` deprecado en `GET /events` (#395)**: tras el
  periodo de gracia, `/events` ya no acepta el token de instancia en la query
  string (riesgo: token en historial/logs/Referer). `GET /events?token=<valido>`
  responde `401` `sf_csrf_token_invalido`; la vía recomendada sigue siendo
  `POST /events-ticket` + `?ticket=`, y el header `x-sf-token` para el resto de
  rutas. Test de regresión actualizado para afirmar el 401
  (`regressions.test.mjs`); docs (`docs/api.md`, `docs/troubleshooting.md`)
  actualizados.

- **CSP del canvas sin `style-src 'unsafe-inline'` (#386)**: se elimina la última
  excepción de `'unsafe-inline'` documentada en #188/#375. El HTML servido por el
  canvas (`index.html`) ya no tiene atributos `style=""` ni bloques `<style>`
  (todos los estilos viven en `styles.css`/`fonts.css`), así que `style-src` pasa a
  `'self'` tanto en la CSP servida por `runner/lib/http.mjs` como en la CSP de
  `desktop/src-tauri/tauri.conf.json`. Regresión vigilada en `regressions.test.mjs`
  (index.html real sin `style=`/`<style>`) y `desktop.test.mjs`.

- **Backup de `sf migrate` con permisos 0600**: era la única escritura de estado sin
  modo restringido; ahora usa `mode: 0o600` + `chmod` (no-op en Windows, documentado),
  igual que `atomicWrite` y `events.log`. El contenido ya pasaba por `redactSecrets`.
- **Handler de errores HTTP sin fuga de rutas**: `/action` solo difunde código y mensaje
  de errores marcados explícitamente (`ActionError.ownCode`); un error de Node con
  `.code` (ENOENT/EACCES de fs) se reduce a `sf_solicitud_fallida`, sin exponer rutas
  internas.
- **Endurecer `atomicWrite`: modo 0o600 y limpieza de `.tmp` huérfanos (#223)**:
  `atomicWrite()` (vía `saveState`/`updateState`/`writeWorkOrder`) crea el temporal en
  `0o600` y refuerza con `chmod` explícito (el `mode` de `writeFile` se enmascara con el
  umask); tras el `rename` el fichero definitivo queda sin permisos de grupo/otros.
  `events.log` y `state.json.lock` también se crean en `0o600`. Nuevo `cleanupStaleTmp()`
  barre los `.tmp` huérfanos de un crash entre `writeFile` y `rename` (contenido que en
  `prompt_file` puede estar sin redactar) invocándose tanto en cada escritura como al
  abrir el estado en `withStateLock()`; es conservadora: no toca el tmp de un `pid` vivo
  **y** reciente (escritura en curso) ni el del propio proceso, borra de inmediato los de
  `pid` muerto y barre los de `pid` reciclado (vivo pero viejo) o sin `pid` pasados 60 s;
  `events.log` además se `chmod`-a en cada `logEvent` para cubrir logs previos al fix.
  En Windows los bits POSIX
  no son vinculantes (manda el ACL de NTFS): límite documentado en `docs/logging.md`.
  Tests de regresión en `runner/test/regressions.test.mjs` (modo POSIX, limpieza de
  huérfanos sin tocar vivos, umbral de edad) verificados por mutación.
- **Falsos positivos de redacción kv/base64 (#210)**: `SECRET_PATTERNS` en
  `runner/lib/state.mjs` dejaba redactar valores que no son secretos. El patrón kv con
  prefijo usaba `[A-Za-z0-9_-]*` antes de la lista de palabras clave, por lo que `pass`
  matcheaba como subcadena dentro de palabras como `bypass` (`bypass=whatever1` →
  `bypass=[REDACTED]`) y `compass:`; el prefijo libre se elimina y la palabra clave debe
  iniciar el match (anclado por `(?<![A-Za-z0-9])`), preservando claves compuestas reales
  como `db_secret=`. El kv genérico se alinea al mismo anclaje (`\b` →
  `(?<![A-Za-z0-9])`); los FP de `bypass=`/`compass:` venían del kv de prefijo, no del
  genérico. El patrón base64 exigía un `[+/=]` en el lookahead y redactaba URLs largas
  inofensivas; ahora exige `[+=]` — a costa de no detectar blobs base64 cuyo único char
  específico es `/` (límite ampliado, documentado en `docs/logging.md`). Tests de
  regresión en `runner/test/secret-funnel.test.mjs` (falsos positivos kv y base64 no se
  redactan; secretos reales siguen redactados).
- **Embudo forzado de redacción en state.json (#209)**: `writeStateUnlocked` (vía
  `saveState`/`updateState`) aplica `redactStateSecrets()`: un deep-clone del estado
  con `redactSecrets()` sobre **toda cadena**, valores y claves, sin importar la forma
  (string, array u objeto anidado) — cubre `notes`, `inventory.notes`,
  `issue_failures[*].error`, `seeds[*].text`, títulos de tasks/issues y las claves de
  `issue_failures` — sin mutar el estado en memoria; el objeto devuelto es la copia
  redactada, de modo que el broadcast/SSE no muestra lo que en disco está redactado.
  Todos los writers (gh.mjs `addNote`, `inv.notes`, `logAndAdd`; service.mjs
  `sync_project`) pasan por el embudo sin necesitar redactar por su cuenta. Nuevo test
  de matriz `runner/test/secret-funnel.test.mjs` (8 formatos: GitHub, Google,
  Anthropic, npm, JWT, Slack, AWS, PEM) que verifica que ninguno aparece en claro en
  `events.log` ni en `state.json`, y que `updateState` no muta el estado en memoria.
- **Redacción de secretos antes de persistir seeds y notes (#189)**: `redactSecrets()`
  (centralizado en `runner/lib/state.mjs`, #157) se aplica ahora también al `notes` de
  tareas fallidas (`sf-run.mjs`) y a la idea del comando `idea` (`sf.mjs cmdIdea`) antes
  de `saveState`/`logEvent`, de modo que ningún secreto queda en claro en
  `.software-factory/state.json` ni en `events.log`. Tests de regresión e2e de idea y
  de notes con token.
- **events.log sin secretos (#119)**: auditoría de todos los puntos de escritura
  (único embudo `logEvent()` en `runner/lib/state.mjs`); `gh.mjs` y `service.mjs` no
  loggean y el runner no maneja tokens (auth gestionada por el `gh` CLI). Nueva
  redacción `redactSecrets()` aplicada en `logEvent` y antes de truncar la idea en
  `sf.mjs` (tokens GitHub clásico/fine-grained, Slack, AWS, Google, Anthropic, npm,
  JWT, Bearer, pares clave-valor genéricos como `api_key=`/`password=`, y bloques PEM
  completos incl. truncados), con delimitadores de lookbehind para tokens pegados a
  separadores; test en `runner/test/logging-redaction.test.mjs` y documentación en
  `docs/logging.md` (incl. exposición residual conocida en `state.json`).

- **Ampliación de patrones de redacción (#190)**: `redactSecrets()` cubre ahora pares
  clave=valor con prefijos (`x_password=`, `db_secret:`, `API_KEY=`) — valores entre
  comillas siempre, sin comillas si tienen 6+ chars — y blobs base64 largos (64+ chars
  con `+`, `/` o `=`; heurística, no decodifica). Nuevo `docs/logging.md` con la
  matriz de patrones, los límites de detección y mitigaciones. Tests kv multilínea y
  falsos positivos en `regressions.test.mjs`.

- **Huecos de cobertura de secretos (#225)**: matriz empírica de 31 casos sobre
  `redactSecrets()` detectó y corrigió huecos: (1) prefijos de proveedor fuera del
  listado clásico — Stripe `sk_live_/rk_*/pk_*`, GitLab `glpat-`, HuggingFace `hf_`,
  PyPI `pypi-`, Slack app-level `xapp-`, Linear `lin_api_`, SendGrid `SG.`, Vault
  `hvs.`; (2) firma Azure SAS `sig=…`; (3) cabecera `Authorization: Basic <b64>`
  (conserva el nombre del header); (4) credenciales en DSNs de conexión
  (`scheme://user:password@host`, postgres/mysql/redis/`DATABASE_URL`; scheme y host
  sobreviven, password mínimo 4 chars, user vacío permitido); (5) kv JSON con comillas
  dobles (`{"password": "…"` — la clave admite comilla de cierre opcional) y claves
  pegadas `apisecret=`/`api_secret=` (alternancia `api[-_]?secret`); (6) blobs base64
  cuyo único char distintivo es `/` — el narrowing de #210 los dejaba fuera; patrón
  complementario que excluye contexto URL en el borde izquierdo. Huecos justificados
  documentados en `docs/logging.md`: block scalars YAML, hashes hex puros, passwords
  DSN <4 chars. Nueva matriz de regresión de 31 casos en
  `runner/test/credential-leak.test.mjs` (controles preexistentes + huecos de #225 +
  passthroughs deliberados).

### Tests

- **E2E del flujo de tickets de `/events` (#396)**: nuevo
  `runner/test/events-ticket-e2e.test.mjs` que levanta el servidor real
  (`node server.mjs` como proceso hijo) y cubre el ciclo completo de tickets:
  emisión sin token → 401, emisión con `x-sf-token` → ticket, consumo SSE con
  ticket válido → 200 + estado inicial, ticket inválido → 401 (sin fallback al
  `?token=` retirado en #395) y ticket expirado → 401. Para probar la
  expiración sin esperar 15 min, `server.mjs` y `parseServerArgs` aceptan
  `--ticket-ttl-ms <ms>` (entero positivo, solo para acortar; default intacto)
  cableado a `createFactoryService`/`createFactoryServer`. Sin credenciales
  reales de GitHub.

- **Concurrencia y caché de la evidencia de entrega (#331)**: `runner/test/pool.test.mjs` fija
  el contrato de `mapPool` (orden preservado, tope de concurrencia alcanzado y nunca superado,
  lista vacía, límite inválido, propagación de errores). En `delivery.test.mjs`: el TTL
  reutiliza la evidencia fresca sin llamar a `gh` (1 llamada para 2 objetivos, `skipped=1`),
  `maxAgeMs=0` relee siempre, y 10 objetivos se procesan en paralelo acotado (pico ≤ límite).

- **Regresión de escala del grafo y del reparto del dock (#321)**: `graph.test.mjs` fija que
  500 issues en una ola producen un `viewBox` acotado (<2000 px) con varias filas y que las
  olas pequeñas conservan sus coordenadas; `colsForWidth` se comprueba con la fórmula real de
  ancho (no desperdicia columna, respeta `maxCols`, tolera `NaN`). `ui-gaps.test.mjs` verifica
  que una pestaña del dock oculta `#views` y expande el panel, y que al volver a una vista
  principal el panel deja de pintarse (antes: caja vacía).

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

# Changelog

<!--
Convención CHANGELOG (estilo Keep a Changelog, issue #224):
  - `## [Unreleased]` es el ancla canónica: va siempre justo debajo del título y
    por encima de la última versión publicada.
  - Toda entrada nueva en desarrollo se añade bajo `## [Unreleased]`, nunca bajo
    una versión publicada — así los PRs apilados no generan conflictos de merge
    en cascada sobre este archivo.
  - Subsecciones canónicas, en este orden y una sola vez cada una:
    `### Added`, `### Changed`, `### Fixed`, `### Security`, `### Tests`. La subsección
    indica el tipo de cambio: `### Added` (funcionalidad nueva), `### Changed` (cambio de
    comportamiento existente), `### Fixed` (corrección), `### Security`, `### Tests`.
  - Una sola bala por issue, con formato `- **<descripción> (#<issue>)**: detalle`, y el
    número de issue siempre dentro del segmento en negrita. Así cada PR aporta entradas
    en balas autocontenidas e independientes.
  - Dentro de cada subsección, las balas se ordenan por número de issue ascendente.
  - Al resolver conflictos de merge en este archivo (varios PRs paralelos insertan en la
    misma región `## [Unreleased]` y el merge secuencial genera conflictos): conservar
    todas las balas de ambas bandas — nunca descartar entradas ajenas — y reordenar por
    número de issue si procede.
  - Al liberar: `node tools/bump-version.mjs patch|minor|major` renombra el ancla
    al nuevo `## vX.Y.Z` y deja un `## [Unreleased]` vacío en la parte superior.
-->

## [Unreleased]

## v0.1.9

Fecha: 2026-12-10

### Added

- **Poda de ramas `task/*` (#334)**: `tools/prune-task-branches.mjs` clasifica las
  ramas remotas `task/*` en `merged` (ancestras de `origin/main`), `orphaned` y
  `protected-by-open-PR`. Dry-run por defecto; `--apply` elimina solo las
  huerfanas sin PR abierto (fail-closed si `gh pr list` no se puede parsear);
  `--apply --include-merged` elimina tambien las mergeadas. Tests con `execFile`
  mockeado en `tools/test/prune-task-branches.test.mjs`; documentado en
  `CONTRIBUTING.md`.
- **Convergencia de auditorías en el canvas (#350/#349)**: ledger `state.audit` con huella
  estable `eje|archivo|línea|regla`, CLI `sf audit record|show|update` (un hallazgo repetido
  devuelve `known` y no genera trabajo nuevo) y panel **Convergencia** en el canvas con
  presupuesto decreciente por round, cobertura por eje y últimos hallazgos. Los prompts de
  `discover`/`review` registran cada hallazgo en el ledger.
- **`docs/audit-convergence.md`**: análisis de por qué los bucles de auditoría abiertos no
  convergen, con las causas mapeadas al runner (`prompts.mjs`, `sf.mjs`, `state.mjs`) y
  cuatro propuestas (ledger, presupuesto, contrato de evidencia y `sf resume`) agrupadas en
  el epic #352.
- **Importación de issues con estructura**: `import_issues` ya no aplana el
  repo. Conserva `labels` y `author` de cada issue importada, marca como `type: "epic"`
  las que llevan una label que casa con `/epic/i` (excluidas de claimable en el grafo),
  y resuelve la jerarquía nativa de sub-issues vía `GET /issues/N/parent` (concurrencia
  acotada, best-effort: un fallo puntual deja la issue plana sin bloquear la importación).
  La respuesta añade `{epics, linked}` y el canvas informa de épicas e issues bajo
  épica importadas. Además, si el run no tiene Project y el repo tiene exactamente uno
  vinculado, `import_issues` lo adopta (`project_id`/`project_pvt_id`/`project_url`/
  `project_owner`) y reporta `project.adopted`; con varios, reporta `project.available`
  para elegirlo en Init. Así un repo ya organizado (p. ej. con épicas y Projects como
  ghspain/octo-charlas-hub) se importa con su estructura y se continúa donde lo dejó.
- **Serie Graph-first round 4 (#173–#182)**: entrega verificada, WIP=1 y vistas primarias.
  - **Evidencia de entrega (#174)**: `lib/delivery.mjs` clasifica cada issue como
    `unknown | blocked | implemented | waiting | merged | failed` a partir de las
    referencias de cierre de GitHub, la base objetivo y la integración del commit de
    merge (`git merge-base --is-ancestor`, válido para merge/squash/rebase). Solo
    `merged` libera dependientes; un fallo de API es `unknown` y bloquea (fail-closed).
    Las tareas no-code se satisfacen con cierre `completed` explícito.
  - **WIP=1 merge-first (#176)**: `next` emite una sola issue de implement a la vez
    (`wip_limit` opt-in) y no abre trabajo nuevo mientras haya una entrega en curso; el
    feedback de PRs abiertos sigue fluyendo. Sin PRs apilados por defecto.
  - **Readiness y política de merge (#177)**: `lib/pr-readiness.mjs` clasifica cada PR
    (`merged | closed | draft | conflict | behind | waiting_checks | waiting_review |
ready | unknown`), ordena el PR train por ola y planifica el merge con `--repo`
    explícito. Nuevos comandos `sf prs` y `sf merge` (plan por defecto; `--yes` manual,
    `--auto` auto-merge nativo opt-in; nunca `--admin`/`--no-verify`). Rebase solo de
    ramas propias con `--force-with-lease`.
  - **Relaciones no bloqueantes (#175)**: `lib/relations.mjs` normaliza
    `relates_to`/`duplicate` con `scheduling: false`; nunca alteran el DAG ni liberan
    dependencias. `sf status` expone `nonblocking_relations`.
  - **Issue types y fields nativos (#173)**: `lib/issue-metadata.mjs` con gate de opt-in
    (`state.config.graphFirstIssueTypes` / `SF_GRAPH_FIRST_ISSUE_TYPES`) y capability
    tri-estado; mapeo Epic/Phase/Task/Spike con fallback Feature/Task; los valores de
    campos restringidos no se exponen. Con el flag, la creación usa `--type`.
  - **Plan a nivel roadmap (#178)**: `lib/planning.mjs` (`previewPlanOrder`,
    `partitionReplan`, `seedsAfterCutoff`); `sf next --dry` incluye `planning_preview`
    en la fase `implement` (orden, olas y motivos de bloqueo por evidencia).
  - **Migración de estado versionada (#180)**: `lib/state-migration.mjs` + `sf migrate`
    (`--dry` plan, `--yes` backup 0600 y migración). Idempotente y no destructiva:
    nunca borra issues/tareas/seeds/PRs ni cambia status/phase/round.
  - **Vistas primarias de grafo (#179)**: `lib/views.mjs` (`issueTree`, `criticalPath`
    por número de nodos, `nextActions`, `leafProgress`); el canvas muestra resumen
    accionable (en curso, siguiente, bloqueos con evidencia, hojas entregadas), árbol
    de épicas y resaltado del camino crítico.
- **ADR 0001 y 0002** (`docs/adr/`): retención del Kanban interno como vista secundaria
  frente a repository boards nativos, y rechazo de la adopción obligatoria de
  Kojo (upstream pinneado, sin runtime/coste nuevo) con un fixture puro de contrato de
  resultado como follow-up opcional.

- Renderizado progresivo en el canvas (#292): las listas grandes ya no pintan todo
  de un golpe. Pipeline de issues, master-detail, tablero kanban, olas, orden de
  merge e inventario muestran una ventana inicial acotada (15/15/12/8/20/20) con
  botón «Ver más (X restantes)» que expande client-side sin refetch. Además el
  truncado del inventario a 200 items ya no es silencioso: `readRepoInventory`
  anota en `inv.notes` cuando una fuente alcanza el límite y el canvas muestra
  ese aviso.

- Documentación de usuario y operador (#117): `docs/api.md` (comandos del runner CLI,
  servidor HTTP, autenticación, endpoints y acciones), `docs/architecture.md` (diagrama de
  componentes, flujo de datos y layout del estado `.software-factory/`) y
  `docs/troubleshooting.md` (fallos comunes del runner, HTTP y tests). El README enlaza
  ahora los cinco documentos de `docs/` en una nueva sección "Documentation".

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
- **Convención de entradas del CHANGELOG para PRs paralelos (#374)**: una bala por issue
  (`- **<descripción> (#<issue>)**: detalle`), orden por número de issue dentro de cada
  subsección y región Fixed/Added/Changed según el tipo de cambio. Al resolver conflictos
  de merge: conservar todas las balas de ambas bandas, nunca descartar entradas. Detalle
  en `CONTRIBUTING.md` (sección Changelog) y en el comentario de cabecera de este
  archivo; enlazada desde el README.

### Changed

- **Paso CI no-op eliminado y comentario de `.gitignore` corregido (#335)**: el paso
  "Audit committed lockfiles (#222)" de `validate.yml` tenía un `run:` solo con un
  comentario (no ejecutaba nada; la auditoría real vive en los pasos
  "Dependency audit gate" y `npm ci` ya falla si los lockfiles no están sincronizados).
  El encabezado de `.gitignore` ahora refleja la realidad: los lockfiles de raíz
  (E2E), extensión y desktop están commiteados y CI los consume con `npm ci`.
- **`sf next` deja de tardar ~45 s con cientos de issues (#331)**: el comando central del
  bucle hacía una llamada `gh` **en serie** por PR abierto (`syncPrStatuses`) y por objetivo de
  dependencia (`refreshDeliveryEvidence`): ~75 subprocesos de 0,5–0,8 s por invocación, mientras
  el mismo cálculo con `--dry` tardaba 98 ms. Ahora `lib/pool.mjs` ejecuta ambas fases con
  concurrencia acotada (8) y la evidencia de entrega se reutiliza durante 90 s
  (`SF_DELIVERY_TTL_MS`, `0` la desactiva). La caché no puede cambiar de fase con evidencia
  rancia: si no queda trabajo reclamable y se saltó alguna lectura, `next` repite la
  reconciliación **sin caché** antes de decidir. Medido con 500 issues: 53,3 s / 45,0 s /
  39,8 s → 10,5 s en frío y 1,2 s en las siguientes.

- **La cola de decisiones del Centro deja de llenarse de no-decisiones (#329)**: cada issue
  bloqueada por dependencia generaba su propia tarjeta, así que con 180 bloqueadas la cola se
  llenaba de ruido mecánico y las decisiones reales (fallos, PRs en revisión) quedaban fuera de
  la ventana de 8. Ahora el bloqueo se agrega en una tarjeta (`Bloqueado · N issue(s)`, con tres
  números de muestra y puntero a «Olas y merge») y las decisiones reales siguen siendo
  individuales. Además la cola pasa a rejilla adaptable (2–3 tarjetas por fila) en vez de una
  columna: medido con 500 issues, 953 px → 170 px y el pipeline vuelve a la primera pantalla.

- **El filtro del grafo localiza el resultado (#327)**: al atenuar en vez de ocultar (decisión
  de #179 para no perder la forma del DAG), con 500 issues el nodo coincidente podía quedar a
  6.700 px del borde superior sin ninguna señal. Ahora `#graphStats` muestra
  `N de M coincidencias` (o `sin coincidencias para «q»`) y `#graph` se desplaza a la primera
  coincidencia **solo cuando cambia el filtro**, para no pelear con el scroll del usuario en
  cada tick SSE.

- **Escala del grafo y reparto del espacio con cientos de issues (#321)**: con 500 issues
  el SVG medía `100010 × 86` (una sola fila, 66× el ancho de la ventana) y, al abrir una
  pestaña del dock, `main#views` quedaba oculta pero conservaba su `flex:1`, dejando ~430 px
  de zona muerta.
  - `graphLayout(state, { maxCols })` envuelve cada ola en filas de como máximo `maxCols`
    nodos; `colsForWidth(px)` deriva las columnas del ancho real disponible para que el SVG
    quepa sin escalar el texto de los nodos.
  - `#graph` tiene su propio viewport (`overflow:auto; max-height:62vh`): con 500 nodos el
    DAG mide 11.374 px de alto y así la cabecera, los chips y la próxima acción siguen
    visibles al recorrerlo.
  - El dock es el panel principal cuando la pestaña activa es suya: `#views` se oculta y el
    panel se ancla con `top: var(--dock-top)` / `bottom: 20px` (+428 px de área útil).
    `--dock-top` se recalcula tras cada render, al plegar el drawer de ajustes y al
    redimensionar, en lugar de fijarse una vez.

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

- **`next` re-emite tareas completadas por carrera lost-update (#358)**: `cmdNext`
  guardaba un snapshot entero de `state.json` tras las llamadas lentas a `gh`,
  revirtiendo `done`/`completed_at` de un `complete` concurrente; la tarea volvía
  a emitirse (evidencia: `r5-implement-89` completada dos veces en `events.log`).
  Ahora la evidencia de entrega se persiste con `persistDeliveryEvidence`, un
  read-modify-write bajo lock que solo copia los campos de delivery y añade notas
  nuevas (con guarda anti-duplicado), y `state0` se recarga tras persistir.

- **Pestañas sin semántica ARIA (#325)**: `#tabs` y `#docktabs` declaraban `role="tablist"`
  pero sus botones no eran `role="tab"`: un lector de pantalla anunciaba «pestañas» sin
  ninguna, sin estado de selección ni relación con el panel, y el tabset solo era navegable
  con los atajos 1–5. Ahora los 8 botones declaran `role="tab"`, `id`, `aria-controls`,
  `aria-selected` y roving `tabindex`; los 8 paneles son `role="tabpanel"` con
  `aria-labelledby`, y `←`/`→`/`Home`/`End` cambian de pestaña con activación automática.

- **Aviso pre-flight contradiciendo la carpeta asignada (#323)**: con el servidor lanzado con
  `--repo` (o abierto sin `?repo=`), la cabecera mostraba `Carpeta local: …` mientras el aviso
  superior seguía pidiendo «Asigna la carpeta del workspace…». `repo` solo se asignaba en
  `applyRepoPath()`, así que `loadRepo()` pintaba la ruta resuelta pero nunca refrescaba el
  aviso. Ahora se rastrea la carpeta resuelta por el servidor (`state.repo_path`) y el texto
  describe las consecuencias reales del arranque.

- **Dock sin panel y sin espacio muerto (#321)**: con una vista principal activa y el dock
  abierto, las seis secciones del panel estaban ocultas y `#dock-body` se pintaba como una
  caja vacía de 49 px flotando bajo el contenido; además, con una pestaña del dock activa la
  vista principal vacía seguía reservando su alto. Ahora el cuerpo del panel solo existe si
  la pestaña activa es del dock (`.dock.panel-open`) y, en una vista principal, el botón del
  dock abre su última pestaña usada (`sf.docktab`) en vez de mostrar un hueco.

- **Detección de deriva de la instalación (PR #319)**: al reinstalar la extensión a mano
  aparecieron tres huecos reales:
  - `install.ps1 -Check` solo buscaba ficheros **faltantes**, así que un módulo obsoleto
    (`debug-allow.mjs`, retirado del repo hace tiempo) sobrevivía mientras el check decía
    «sincronizada». Ahora reporta obsoletos (sin contar `node_modules`, `artifacts/`,
    `.software-factory/` ni los marcadores) y explica cómo retirarlos.
  - `install.ps1` no borraba nada por diseño, así que la deriva no podía auto-repararse:
    ahora mantiene `.sf-shipped.json` y retira **solo** lo que instaló antes y ya no
    existe en el origen, dejando intactos los ficheros del usuario.
  - `sf-install.mjs --check` trataba la falta de marcador como «no instalado» aunque
    todos los ficheros coincidieran (el caso tras `install.ps1`, que no escribe ese
    marcador); ahora verifica por huellas y lo indica.
  - `docs/harnesses.md` documenta los dos layouts (canvas de la app vs runner dentro del
    skill) y qué verificador corresponde a cada uno.

- **Escala, robustez y accesibilidad del canvas (PRs #316 y #317)**, detectado
  probando un repo real de 300 issues en el navegador:
  - Un `depends_on` no-array (estado editado a mano o legacy) lanzaba
    `number 1 is not iterable` y tumbaba el grafo, el tablero y `sf next`, dejando el
    panel en blanco. Nuevo `asDepList()` en `graph.mjs` lo normaliza al vuelo.
  - El árbol de épicas pintaba todos los nodos en cada evento SSE: ahora se aplana y
    pagina con `renderPaged` (40 + «Ver más»), con tope de profundidad.
  - `nextActions`/`blockedReasonOf` construyen el índice una vez (≤2 ms con 1000 issues)
    y el motivo de bloqueo refleja `dep_state` nativo (cyclic/removed/external…) en vez
    de mostrar la issue «bloqueada» sin explicación.
  - `ui.mjs`/`app.mjs` se servían sin `Cache-Control: no-store`: el navegador
    conservaba la UI antigua tras actualizar.
  - Un fallo de render dejaba el panel en blanco; ahora el banner `#renderError` explica
    el problema y sugiere `sf migrate`.
  - `sf migrate` no reparaba un estado ya marcado con el esquema vigente aunque tuviera
    campos mal formados; ahora valida siempre, normaliza un `depends_on` escalar a lista
    (sin descartarlo) y sigue siendo idempotente.
  - Accesibilidad: el `role="tree"` ya no contiene el botón «Ver más» ni la nota (ARIA
    válido), los treeitems llevan `aria-setsize`/`aria-posinset`, el foco se **preserva
    entre renders** (click y ticks SSE), y los nodos del grafo son alcanzables por
    teclado (`tabindex`, `role="button"`, Enter/Espacio abre el inspector).
  - La cola de decisiones no trunca en silencio y las semillas se paginan;
    `.dagNode.dim` atenúa el nodo completo.

- **Hallazgos de auditoría del round Graph-first (PRs #309, #310, #312)**:
  - `sf merge` ejecutaba `gh pr merge` sin `--repo`: con un cwd distinto, el número de PR
    podía resolver a otro repositorio. Ahora `planPrMerge` emite siempre `--repo`
    validado (también en el preview de `sf prs`/`sf merge`).
  - La puerta de evidencia podía quedar fail-open: un merge verificablemente no
    integrado (`false`) quedaba enmascarado por otro no verificable (`null`). La
    agregación es fail-closed: cualquier `false` gana y bloquea la entrega.
  - `refreshDeliveryEvidence` no comparaba `reason`: un motivo nuevo no se persistía y
    las notas de fallos recurrentes se descartaban. Ahora compara `reason` y `sf next`
    persiste también cuando hay notas nuevas.
  - El lock de `state.json` tenía `LOCK_TIMEOUT_MS` (15 s) menor que `LOCK_STALE_MS`
    (30 s): la recuperación de un lock huérfano era inalcanzable. Timeout 45 s con
    re-validación contenido/mtime (anti-TOCTOU) y borrado solo del lock propio.
  - `server.mjs` aceptaba flags sin valor (`--repo` al final) y fallaba con
    `TypeError: Path must be a string`; ahora responde «falta valor para --flag».
  - `tools/check-release.mjs` fallaba con `TypeError` si `plugin.json` no tenía
    `version`; `tools/check-workflows.mjs` ignoraba workflows `.yaml`.
  - E2E del canvas: el repo temporal no se borraba y la carga se esperaba con un
    `waitForTimeout(2000)` que podía dejar escapar errores tardíos.
  - `defaultState` no incluía `schema_version` ni `notes`: un repo recién inicializado
    reportaba `sf migrate` como necesario y un aviso engañoso.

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

- **`issue_failures` sobrevive la redacción de claves en state.json (#221)**:
  `writeStateUnlocked` redacta claves y valores (`out[redactSecrets(k)] = walk(v)`),
  pero `runner/lib/gh.mjs` indexaba y consultaba `issue_failures` por el título crudo:
  tras un reload, una clave alterada al persistir rompía la lookup (el loop-guard se
  reseteaba y el `delete` post-éxito era noop). Ahora las claves se normalizan con la
  misma función del embudo y, como `redactSecrets` no es inyectiva (dos títulos con
  secretos distintos colapsan al mismo valor), `failureKey` añade un digest SHA-256 del
  título crudo cuando la redacción lo altera (separado por " #" y validado como punto
  fijo del embudo, con fallback al digest a secas). La `signature` pasa a ser un digest
  del JSON de `args` (el título crudo embebido se redactaba en el valor persistido y
  rompía la comparación post-reload). Para títulos sin pinta de secreto la normalización
  es identidad, así que registros previos siguen siendo compatibles; los que quedaron
  bajo la clave redactada antigua se migran a la nueva (un único reintento inofensivo,
  sin entradas huérfanas). Tests de regresión en `runner/test/regressions.test.mjs`
  (loop-guard determinista, delete post-reload, no-colisión entre títulos que redactan
  igual, títulos acabados en `clave=valor` y migración de registros legacy).

### Security

- **Ticket de corta vida para `/events` (#381)**: el token de instancia ya no viaja en la
  query string de `/events` (quedaba en logs, historial y `Referer`). El canvas pide ahora
  un ticket vía `POST /events-ticket` (autenticado con `x-sf-token` y con guard contra
  peticiones cross-site) y se suscribe con `?ticket=`. Los tickets caducan a los 15 min
  (TTL configurable) y son reutilizables dentro de ese TTL para que el auto-reconnect de
  EventSource siga funcionando; al expirar, el cliente detecta el estado CLOSED y pide
  uno nuevo. El fallback `?token=` queda marcado como deprecado.
- **Backup de `sf migrate` con permisos 0600**: era la única escritura de estado sin
  modo restringido; ahora usa `mode: 0o600` + `chmod` (no-op en Windows, documentado),
  igual que `atomicWrite` y `events.log`. El contenido ya pasaba por `redactSecrets`.
- **Handler de errores HTTP sin fuga de rutas**: `/action` solo difunde código y mensaje
  de errores marcados explícitamente (`ActionError.ownCode`); un error de Node con
  `.code` (ENOENT/EACCES de fs) se reduce a `sf_solicitud_fallida`, sin exponer rutas
  internas.
- **Endurecer `atomicWrite`: modo 0o600 y limpieza de `.tmp` huérfanos (#223)**:
  `atomicWrite()` (vía `saveState`/`updateState`/`writeWorkOrder`) crea el temporal en
  `0o600` y refuerza con `chmod` explícito (el `mode` de `writeFile` se enmascara con el
  umask); tras el `rename` el fichero definitivo queda sin permisos de grupo/otros.
  `events.log` y `state.json.lock` también se crean en `0o600`. Nuevo `cleanupStaleTmp()`
  barre los `.tmp` huérfanos de un crash entre `writeFile` y `rename` (contenido que en
  `prompt_file` puede estar sin redactar) invocándose tanto en cada escritura como al
  abrir el estado en `withStateLock()`; es conservadora: no toca el tmp de un `pid` vivo
  **y** reciente (escritura en curso) ni el del propio proceso, borra de inmediato los de
  `pid` muerto y barre los de `pid` reciclado (vivo pero viejo) o sin `pid` pasados 60 s;
  `events.log` además se `chmod`-a en cada `logEvent` para cubrir logs previos al fix.
  En Windows los bits POSIX
  no son vinculantes (manda el ACL de NTFS): límite documentado en `docs/logging.md`.
  Tests de regresión en `runner/test/regressions.test.mjs` (modo POSIX, limpieza de
  huérfanos sin tocar vivos, umbral de edad) verificados por mutación.
- **Falsos positivos de redacción kv/base64 (#210)**: `SECRET_PATTERNS` en
  `runner/lib/state.mjs` dejaba redactar valores que no son secretos. El patrón kv con
  prefijo usaba `[A-Za-z0-9_-]*` antes de la lista de palabras clave, por lo que `pass`
  matcheaba como subcadena dentro de palabras como `bypass` (`bypass=whatever1` →
  `bypass=[REDACTED]`) y `compass:`; el prefijo libre se elimina y la palabra clave debe
  iniciar el match (anclado por `(?<![A-Za-z0-9])`), preservando claves compuestas reales
  como `db_secret=`. El kv genérico se alinea al mismo anclaje (`\b` →
  `(?<![A-Za-z0-9])`); los FP de `bypass=`/`compass:` venían del kv de prefijo, no del
  genérico. El patrón base64 exigía un `[+/=]` en el lookahead y redactaba URLs largas
  inofensivas; ahora exige `[+=]` — a costa de no detectar blobs base64 cuyo único char
  específico es `/` (límite ampliado, documentado en `docs/logging.md`). Tests de
  regresión en `runner/test/secret-funnel.test.mjs` (falsos positivos kv y base64 no se
  redactan; secretos reales siguen redactados).
- **Embudo forzado de redacción en state.json (#209)**: `writeStateUnlocked` (vía
  `saveState`/`updateState`) aplica `redactStateSecrets()`: un deep-clone del estado
  con `redactSecrets()` sobre **toda cadena**, valores y claves, sin importar la forma
  (string, array u objeto anidado) — cubre `notes`, `inventory.notes`,
  `issue_failures[*].error`, `seeds[*].text`, títulos de tasks/issues y las claves de
  `issue_failures` — sin mutar el estado en memoria; el objeto devuelto es la copia
  redactada, de modo que el broadcast/SSE no muestra lo que en disco está redactado.
  Todos los writers (gh.mjs `addNote`, `inv.notes`, `logAndAdd`; service.mjs
  `sync_project`) pasan por el embudo sin necesitar redactar por su cuenta. Nuevo test
  de matriz `runner/test/secret-funnel.test.mjs` (8 formatos: GitHub, Google,
  Anthropic, npm, JWT, Slack, AWS, PEM) que verifica que ninguno aparece en claro en
  `events.log` ni en `state.json`, y que `updateState` no muta el estado en memoria.
- **Redacción de secretos antes de persistir seeds y notes (#189)**: `redactSecrets()`
  (centralizado en `runner/lib/state.mjs`, #157) se aplica ahora también al `notes` de
  tareas fallidas (`sf-run.mjs`) y a la idea del comando `idea` (`sf.mjs cmdIdea`) antes
  de `saveState`/`logEvent`, de modo que ningún secreto queda en claro en
  `.software-factory/state.json` ni en `events.log`. Tests de regresión e2e de idea y
  de notes con token.
- **events.log sin secretos (#119)**: auditoría de todos los puntos de escritura
  (único embudo `logEvent()` en `runner/lib/state.mjs`); `gh.mjs` y `service.mjs` no
  loggean y el runner no maneja tokens (auth gestionada por el `gh` CLI). Nueva
  redacción `redactSecrets()` aplicada en `logEvent` y antes de truncar la idea en
  `sf.mjs` (tokens GitHub clásico/fine-grained, Slack, AWS, Google, Anthropic, npm,
  JWT, Bearer, pares clave-valor genéricos como `api_key=`/`password=`, y bloques PEM
  completos incl. truncados), con delimitadores de lookbehind para tokens pegados a
  separadores; test en `runner/test/logging-redaction.test.mjs` y documentación en
  `docs/logging.md` (incl. exposición residual conocida en `state.json`).

- **Ampliación de patrones de redacción (#190)**: `redactSecrets()` cubre ahora pares
  clave=valor con prefijos (`x_password=`, `db_secret:`, `API_KEY=`) — valores entre
  comillas siempre, sin comillas si tienen 6+ chars — y blobs base64 largos (64+ chars
  con `+`, `/` o `=`; heurística, no decodifica). Nuevo `docs/logging.md` con la
  matriz de patrones, los límites de detección y mitigaciones. Tests kv multilínea y
  falsos positivos en `regressions.test.mjs`.

- **Huecos de cobertura de secretos (#225)**: matriz empírica de 31 casos sobre
  `redactSecrets()` detectó y corrigió huecos: (1) prefijos de proveedor fuera del
  listado clásico — Stripe `sk_live_/rk_*/pk_*`, GitLab `glpat-`, HuggingFace `hf_`,
  PyPI `pypi-`, Slack app-level `xapp-`, Linear `lin_api_`, SendGrid `SG.`, Vault
  `hvs.`; (2) firma Azure SAS `sig=…`; (3) cabecera `Authorization: Basic <b64>`
  (conserva el nombre del header); (4) credenciales en DSNs de conexión
  (`scheme://user:password@host`, postgres/mysql/redis/`DATABASE_URL`; scheme y host
  sobreviven, password mínimo 4 chars, user vacío permitido); (5) kv JSON con comillas
  dobles (`{"password": "…"` — la clave admite comilla de cierre opcional) y claves
  pegadas `apisecret=`/`api_secret=` (alternancia `api[-_]?secret`); (6) blobs base64
  cuyo único char distintivo es `/` — el narrowing de #210 los dejaba fuera; patrón
  complementario que excluye contexto URL en el borde izquierdo. Huecos justificados
  documentados en `docs/logging.md`: block scalars YAML, hashes hex puros, passwords
  DSN <4 chars. Nueva matriz de regresión de 31 casos en
  `runner/test/credential-leak.test.mjs` (controles preexistentes + huecos de #225 +
  passthroughs deliberados).

### Tests

- **Aserción de timing determinista en `--timeout` (#382)**: el test de
  `sf-run --timeout 1` deja de medir wall-clock desde el spawn (flake bajo carga:
  el arranque de node + init del estado puede tardar >5 s) y verifica la señal
  determinista — exit 124 y el mensaje `timeout de 1s excedido` de `bail()` en
  stderr — más muerte del árbol del harness con polling acotado (deadline 10 s,
  paso 100 ms) en lugar de una única espera fija de 300 ms.

- **Concurrencia y caché de la evidencia de entrega (#331)**: `runner/test/pool.test.mjs` fija
  el contrato de `mapPool` (orden preservado, tope de concurrencia alcanzado y nunca superado,
  lista vacía, límite inválido, propagación de errores). En `delivery.test.mjs`: el TTL
  reutiliza la evidencia fresca sin llamar a `gh` (1 llamada para 2 objetivos, `skipped=1`),
  `maxAgeMs=0` relee siempre, y 10 objetivos se procesan en paralelo acotado (pico ≤ límite).

- **Regresión de escala del grafo y del reparto del dock (#321)**: `graph.test.mjs` fija que
  500 issues en una ola producen un `viewBox` acotado (<2000 px) con varias filas y que las
  olas pequeñas conservan sus coordenadas; `colsForWidth` se comprueba con la fórmula real de
  ancho (no desperdicia columna, respeta `maxCols`, tolera `NaN`). `ui-gaps.test.mjs` verifica
  que una pestaña del dock oculta `#views` y expande el panel, y que al volver a una vista
  principal el panel deja de pintarse (antes: caja vacía).

- **Candado de paridad del layout ui.mjs ↔ graph.mjs (#341)**: la eliminación de
  duplicación de R3/#105 (ui.mjs importa `runner/lib/graph.mjs` y re-exporta la
  derivación en vez de espejarla) queda fijada en `ui-gaps.test.mjs`: un candado de
  fuente falla si ui.mjs redefine `graphLayout`/`deriveBoard`/`mergeOrder`/
  `issueColumn`/`colsForWidth`/`rebuildGraph`, y un test de paridad comprueba que
  ambas rutas producen tablero, layout y nº de columnas idénticos para el mismo
  fixture (incluido `NaN` en anchos).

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

# Changelog

<!--
Convención CHANGELOG (estilo Keep a Changelog, issue #224):
  - `## [Unreleased]` es el ancla canónica: va siempre justo debajo del título y
    por encima de la última versión publicada.
  - Toda entrada nueva en desarrollo se añade bajo `## [Unreleased]`, nunca bajo
    una versión publicada — así los PRs apilados no generan conflictos de merge
    en cascada sobre este archivo.
  - Subsecciones canónicas, en este orden y una sola vez cada una:
    `### Added`, `### Changed`, `### Fixed`, `### Security`, `### Tests`.
  - Al liberar: `node tools/bump-version.mjs patch|minor|major` renombra el ancla
    al nuevo `## vX.Y.Z` y deja un `## [Unreleased]` vacío en la parte superior.
-->

## [Unreleased]

### Added

- **Docs: ticket SSE para `/events` (#393)**: `docs/api.md` documenta `POST /events-ticket` (request, response y TTL de 15 min) y el parametro `?ticket=` para la ruta `GET /events` (fallback `?token=` marcado como deprecado); `docs/troubleshooting.md` describe el flujo de ticket y senala el fallback `?token=` como deprecado. Verificado contra `runner/lib/http.mjs` (#381).

- **Convergencia de auditorías en el canvas (#350/#349)**: ledger `state.audit` con huella
  estable `eje|archivo|línea|regla`, CLI `sf audit record|show|update` (un hallazgo repetido
  devuelve `known` y no genera trabajo nuevo) y panel **Convergencia** en el canvas con
  presupuesto decreciente por round, cobertura por eje y últimos hallazgos. Los prompts de
  `discover`/`review` registran cada hallazgo en el ledger.
- **`docs/audit-convergence.md`**: análisis de por qué los bucles de auditoría abiertos no
  convergen, con las causas mapeadas al runner (`prompts.mjs`, `sf.mjs`, `state.mjs`) y
  cuatro propuestas (ledger, presupuesto, contrato de evidencia y `sf resume`) agrupadas en
  el epic #352.
- **Serie Graph-first round 4 (#173–#182)**: entrega verificada, WIP=1 y vistas primarias.
  - **Evidencia de entrega (#174)**: `lib/delivery.mjs` clasifica cada issue como
    `unknown | blocked | implemented | waiting | merged | failed` a partir de las
    referencias de cierre de GitHub, la base objetivo y la integración del commit de
    merge (`git merge-base --is-ancestor`, válido para merge/squash/rebase). Solo
    `merged` libera dependientes; un fallo de API es `unknown` y bloquea (fail-closed).
    Las tareas no-code se satisfacen con cierre `completed` explícito.
  - **WIP=1 merge-first (#176)**: `next` emite una sola issue de implement a la vez
    (`wip_limit` opt-in) y no abre trabajo nuevo mientras haya una entrega en curso; el
    feedback de PRs abiertos sigue fluyendo. Sin PRs apilados por defecto.
  - **Readiness y política de merge (#177)**: `lib/pr-readiness.mjs` clasifica cada PR
    (`merged | closed | draft | conflict | behind | waiting_checks | waiting_review |
ready | unknown`), ordena el PR train por ola y planifica el merge con `--repo`
    explícito. Nuevos comandos `sf prs` y `sf merge` (plan por defecto; `--yes` manual,
    `--auto` auto-merge nativo opt-in; nunca `--admin`/`--no-verify`). Rebase solo de
    ramas propias con `--force-with-lease`.
  - **Relaciones no bloqueantes (#175)**: `lib/relations.mjs` normaliza
    `relates_to`/`duplicate` con `scheduling: false`; nunca alteran el DAG ni liberan
    dependencias. `sf status` expone `nonblocking_relations`.
  - **Issue types y fields nativos (#173)**: `lib/issue-metadata.mjs` con gate de opt-in
    (`state.config.graphFirstIssueTypes` / `SF_GRAPH_FIRST_ISSUE_TYPES`) y capability
    tri-estado; mapeo Epic/Phase/Task/Spike con fallback Feature/Task; los valores de
    campos restringidos no se exponen. Con el flag, la creación usa `--type`.
  - **Plan a nivel roadmap (#178)**: `lib/planning.mjs` (`previewPlanOrder`,
    `partitionReplan`, `seedsAfterCutoff`); `sf next --dry` incluye `planning_preview`
    en la fase `implement` (orden, olas y motivos de bloqueo por evidencia).
  - **Migración de estado versionada (#180)**: `lib/state-migration.mjs` + `sf migrate`
    (`--dry` plan, `--yes` backup 0600 y migración). Idempotente y no destructiva:
    nunca borra issues/tareas/seeds/PRs ni cambia status/phase/round.
  - **Vistas primarias de grafo (#179)**: `lib/views.mjs` (`issueTree`, `criticalPath`
    por número de nodos, `nextActions`, `leafProgress`); el canvas muestra resumen
    accionable (en curso, siguiente, bloqueos con evidencia, hojas entregadas), árbol
    de épicas y resaltado del camino crítico.
- **ADR 0001 y 0002** (`docs/adr/`): retención del Kanban interno como vista secundaria
  frente a repository boards nativos, y rechazo de la adopción obligatoria de
  Kojo (upstream pinneado, sin runtime/coste nuevo) con un fixture puro de contrato de
  resultado como follow-up opcional.

- Renderizado progresivo en el canvas (#292): las listas grandes ya no pintan todo
  de un golpe. Pipeline de issues, master-detail, tablero kanban, olas, orden de
  merge e inventario muestran una ventana inicial acotada (15/15/12/8/20/20) con
  botón «Ver más (X restantes)» que expande client-side sin refetch. Además el
  truncado del inventario a 200 items ya no es silencioso: `readRepoInventory`
  anota en `inv.notes` cuando una fuente alcanza el límite y el canvas muestra
  ese aviso.

- Documentación de usuario y operador (#117): `docs/api.md` (comandos del runner CLI,
  servidor HTTP, autenticación, endpoints y acciones), `docs/architecture.md` (diagrama de
  componentes, flujo de datos y layout del estado `.software-factory/`) y
  `docs/troubleshooting.md` (fallos comunes del runner, HTTP y tests). El README enlaza
  ahora los cinco documentos de `docs/` en una nueva sección "Documentation".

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

### Changed

- **`sf next` deja de tardar ~45 s con cientos de issues (#331)**: el comando central del
  bucle hacía una llamada `gh` **en serie** por PR abierto (`syncPrStatuses`) y por objetivo de
  dependencia (`refreshDeliveryEvidence`): ~75 subprocesos de 0,5–0,8 s por invocación, mientras
  el mismo cálculo con `--dry` tardaba 98 ms. Ahora `lib/pool.mjs` ejecuta ambas fases con
  concurrencia acotada (8) y la evidencia de entrega se reutiliza durante 90 s
  (`SF_DELIVERY_TTL_MS`, `0` la desactiva). La caché no puede cambiar de fase con evidencia
  rancia: si no queda trabajo reclamable y se saltó alguna lectura, `next` repite la
  reconciliación **sin caché** antes de decidir. Medido con 500 issues: 53,3 s / 45,0 s /
  39,8 s → 10,5 s en frío y 1,2 s en las siguientes.

- **La cola de decisiones del Centro deja de llenarse de no-decisiones (#329)**: cada issue
  bloqueada por dependencia generaba su propia tarjeta, así que con 180 bloqueadas la cola se
  llenaba de ruido mecánico y las decisiones reales (fallos, PRs en revisión) quedaban fuera de
  la ventana de 8. Ahora el bloqueo se agrega en una tarjeta (`Bloqueado · N issue(s)`, con tres
  números de muestra y puntero a «Olas y merge») y las decisiones reales siguen siendo
  individuales. Además la cola pasa a rejilla adaptable (2–3 tarjetas por fila) en vez de una
  columna: medido con 500 issues, 953 px → 170 px y el pipeline vuelve a la primera pantalla.

- **El filtro del grafo localiza el resultado (#327)**: al atenuar en vez de ocultar (decisión
  de #179 para no perder la forma del DAG), con 500 issues el nodo coincidente podía quedar a
  6.700 px del borde superior sin ninguna señal. Ahora `#graphStats` muestra
  `N de M coincidencias` (o `sin coincidencias para «q»`) y `#graph` se desplaza a la primera
  coincidencia **solo cuando cambia el filtro**, para no pelear con el scroll del usuario en
  cada tick SSE.

- **Escala del grafo y reparto del espacio con cientos de issues (#321)**: con 500 issues
  el SVG medía `100010 × 86` (una sola fila, 66× el ancho de la ventana) y, al abrir una
  pestaña del dock, `main#views` quedaba oculta pero conservaba su `flex:1`, dejando ~430 px
  de zona muerta.
  - `graphLayout(state, { maxCols })` envuelve cada ola en filas de como máximo `maxCols`
    nodos; `colsForWidth(px)` deriva las columnas del ancho real disponible para que el SVG
    quepa sin escalar el texto de los nodos.
  - `#graph` tiene su propio viewport (`overflow:auto; max-height:62vh`): con 500 nodos el
    DAG mide 11.374 px de alto y así la cabecera, los chips y la próxima acción siguen
    visibles al recorrerlo.
  - El dock es el panel principal cuando la pestaña activa es suya: `#views` se oculta y el
    panel se ancla con `top: var(--dock-top)` / `bottom: 20px` (+428 px de área útil).
    `--dock-top` se recalcula tras cada render, al plegar el drawer de ajustes y al
    redimensionar, en lugar de fijarse una vez.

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

- **Pestañas sin semántica ARIA (#325)**: `#tabs` y `#docktabs` declaraban `role="tablist"`
  pero sus botones no eran `role="tab"`: un lector de pantalla anunciaba «pestañas» sin
  ninguna, sin estado de selección ni relación con el panel, y el tabset solo era navegable
  con los atajos 1–5. Ahora los 8 botones declaran `role="tab"`, `id`, `aria-controls`,
  `aria-selected` y roving `tabindex`; los 8 paneles son `role="tabpanel"` con
  `aria-labelledby`, y `←`/`→`/`Home`/`End` cambian de pestaña con activación automática.

- **Aviso pre-flight contradiciendo la carpeta asignada (#323)**: con el servidor lanzado con
  `--repo` (o abierto sin `?repo=`), la cabecera mostraba `Carpeta local: …` mientras el aviso
  superior seguía pidiendo «Asigna la carpeta del workspace…». `repo` solo se asignaba en
  `applyRepoPath()`, así que `loadRepo()` pintaba la ruta resuelta pero nunca refrescaba el
  aviso. Ahora se rastrea la carpeta resuelta por el servidor (`state.repo_path`) y el texto
  describe las consecuencias reales del arranque.

- **Dock sin panel y sin espacio muerto (#321)**: con una vista principal activa y el dock
  abierto, las seis secciones del panel estaban ocultas y `#dock-body` se pintaba como una
  caja vacía de 49 px flotando bajo el contenido; además, con una pestaña del dock activa la
  vista principal vacía seguía reservando su alto. Ahora el cuerpo del panel solo existe si
  la pestaña activa es del dock (`.dock.panel-open`) y, en una vista principal, el botón del
  dock abre su última pestaña usada (`sf.docktab`) en vez de mostrar un hueco.

- **Detección de deriva de la instalación (PR #319)**: al reinstalar la extensión a mano
  aparecieron tres huecos reales:
  - `install.ps1 -Check` solo buscaba ficheros **faltantes**, así que un módulo obsoleto
    (`debug-allow.mjs`, retirado del repo hace tiempo) sobrevivía mientras el check decía
    «sincronizada». Ahora reporta obsoletos (sin contar `node_modules`, `artifacts/`,
    `.software-factory/` ni los marcadores) y explica cómo retirarlos.
  - `install.ps1` no borraba nada por diseño, así que la deriva no podía auto-repararse:
    ahora mantiene `.sf-shipped.json` y retira **solo** lo que instaló antes y ya no
    existe en el origen, dejando intactos los ficheros del usuario.
  - `sf-install.mjs --check` trataba la falta de marcador como «no instalado» aunque
    todos los ficheros coincidieran (el caso tras `install.ps1`, que no escribe ese
    marcador); ahora verifica por huellas y lo indica.
  - `docs/harnesses.md` documenta los dos layouts (canvas de la app vs runner dentro del
    skill) y qué verificador corresponde a cada uno.

- **Escala, robustez y accesibilidad del canvas (PRs #316 y #317)**, detectado
  probando un repo real de 300 issues en el navegador:
  - Un `depends_on` no-array (estado editado a mano o legacy) lanzaba
    `number 1 is not iterable` y tumbaba el grafo, el tablero y `sf next`, dejando el
    panel en blanco. Nuevo `asDepList()` en `graph.mjs` lo normaliza al vuelo.
  - El árbol de épicas pintaba todos los nodos en cada evento SSE: ahora se aplana y
    pagina con `renderPaged` (40 + «Ver más»), con tope de profundidad.
  - `nextActions`/`blockedReasonOf` construyen el índice una vez (≤2 ms con 1000 issues)
    y el motivo de bloqueo refleja `dep_state` nativo (cyclic/removed/external…) en vez
    de mostrar la issue «bloqueada» sin explicación.
  - `ui.mjs`/`app.mjs` se servían sin `Cache-Control: no-store`: el navegador
    conservaba la UI antigua tras actualizar.
  - Un fallo de render dejaba el panel en blanco; ahora el banner `#renderError` explica
    el problema y sugiere `sf migrate`.
  - `sf migrate` no reparaba un estado ya marcado con el esquema vigente aunque tuviera
    campos mal formados; ahora valida siempre, normaliza un `depends_on` escalar a lista
    (sin descartarlo) y sigue siendo idempotente.
  - Accesibilidad: el `role="tree"` ya no contiene el botón «Ver más» ni la nota (ARIA
    válido), los treeitems llevan `aria-setsize`/`aria-posinset`, el foco se **preserva
    entre renders** (click y ticks SSE), y los nodos del grafo son alcanzables por
    teclado (`tabindex`, `role="button"`, Enter/Espacio abre el inspector).
  - La cola de decisiones no trunca en silencio y las semillas se paginan;
    `.dagNode.dim` atenúa el nodo completo.

- **Hallazgos de auditoría del round Graph-first (PRs #309, #310, #312)**:
  - `sf merge` ejecutaba `gh pr merge` sin `--repo`: con un cwd distinto, el número de PR
    podía resolver a otro repositorio. Ahora `planPrMerge` emite siempre `--repo`
    validado (también en el preview de `sf prs`/`sf merge`).
  - La puerta de evidencia podía quedar fail-open: un merge verificablemente no
    integrado (`false`) quedaba enmascarado por otro no verificable (`null`). La
    agregación es fail-closed: cualquier `false` gana y bloquea la entrega.
  - `refreshDeliveryEvidence` no comparaba `reason`: un motivo nuevo no se persistía y
    las notas de fallos recurrentes se descartaban. Ahora compara `reason` y `sf next`
    persiste también cuando hay notas nuevas.
  - El lock de `state.json` tenía `LOCK_TIMEOUT_MS` (15 s) menor que `LOCK_STALE_MS`
    (30 s): la recuperación de un lock huérfano era inalcanzable. Timeout 45 s con
    re-validación contenido/mtime (anti-TOCTOU) y borrado solo del lock propio.
  - `server.mjs` aceptaba flags sin valor (`--repo` al final) y fallaba con
    `TypeError: Path must be a string`; ahora responde «falta valor para --flag».
  - `tools/check-release.mjs` fallaba con `TypeError` si `plugin.json` no tenía
    `version`; `tools/check-workflows.mjs` ignoraba workflows `.yaml`.
  - E2E del canvas: el repo temporal no se borraba y la carga se esperaba con un
    `waitForTimeout(2000)` que podía dejar escapar errores tardíos.
  - `defaultState` no incluía `schema_version` ni `notes`: un repo recién inicializado
    reportaba `sf migrate` como necesario y un aviso engañoso.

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

- **`issue_failures` sobrevive la redacción de claves en state.json (#221)**:
  `writeStateUnlocked` redacta claves y valores (`out[redactSecrets(k)] = walk(v)`),
  pero `runner/lib/gh.mjs` indexaba y consultaba `issue_failures` por el título crudo:
  tras un reload, una clave alterada al persistir rompía la lookup (el loop-guard se
  reseteaba y el `delete` post-éxito era noop). Ahora las claves se normalizan con la
  misma función del embudo y, como `redactSecrets` no es inyectiva (dos títulos con
  secretos distintos colapsan al mismo valor), `failureKey` añade un digest SHA-256 del
  título crudo cuando la redacción lo altera (separado por " #" y validado como punto
  fijo del embudo, con fallback al digest a secas). La `signature` pasa a ser un digest
  del JSON de `args` (el título crudo embebido se redactaba en el valor persistido y
  rompía la comparación post-reload). Para títulos sin pinta de secreto la normalización
  es identidad, así que registros previos siguen siendo compatibles; los que quedaron
  bajo la clave redactada antigua se migran a la nueva (un único reintento inofensivo,
  sin entradas huérfanas). Tests de regresión en `runner/test/regressions.test.mjs`
  (loop-guard determinista, delete post-reload, no-colisión entre títulos que redactan
  igual, títulos acabados en `clave=valor` y migración de registros legacy).

### Security

- **Backup de `sf migrate` con permisos 0600**: era la única escritura de estado sin
  modo restringido; ahora usa `mode: 0o600` + `chmod` (no-op en Windows, documentado),
  igual que `atomicWrite` y `events.log`. El contenido ya pasaba por `redactSecrets`.
- **Handler de errores HTTP sin fuga de rutas**: `/action` solo difunde código y mensaje
  de errores marcados explícitamente (`ActionError.ownCode`); un error de Node con
  `.code` (ENOENT/EACCES de fs) se reduce a `sf_solicitud_fallida`, sin exponer rutas
  internas.
- **Endurecer `atomicWrite`: modo 0o600 y limpieza de `.tmp` huérfanos (#223)**:
  `atomicWrite()` (vía `saveState`/`updateState`/`writeWorkOrder`) crea el temporal en
  `0o600` y refuerza con `chmod` explícito (el `mode` de `writeFile` se enmascara con el
  umask); tras el `rename` el fichero definitivo queda sin permisos de grupo/otros.
  `events.log` y `state.json.lock` también se crean en `0o600`. Nuevo `cleanupStaleTmp()`
  barre los `.tmp` huérfanos de un crash entre `writeFile` y `rename` (contenido que en
  `prompt_file` puede estar sin redactar) invocándose tanto en cada escritura como al
  abrir el estado en `withStateLock()`; es conservadora: no toca el tmp de un `pid` vivo
  **y** reciente (escritura en curso) ni el del propio proceso, borra de inmediato los de
  `pid` muerto y barre los de `pid` reciclado (vivo pero viejo) o sin `pid` pasados 60 s;
  `events.log` además se `chmod`-a en cada `logEvent` para cubrir logs previos al fix.
  En Windows los bits POSIX
  no son vinculantes (manda el ACL de NTFS): límite documentado en `docs/logging.md`.
  Tests de regresión en `runner/test/regressions.test.mjs` (modo POSIX, limpieza de
  huérfanos sin tocar vivos, umbral de edad) verificados por mutación.
- **Falsos positivos de redacción kv/base64 (#210)**: `SECRET_PATTERNS` en
  `runner/lib/state.mjs` dejaba redactar valores que no son secretos. El patrón kv con
  prefijo usaba `[A-Za-z0-9_-]*` antes de la lista de palabras clave, por lo que `pass`
  matcheaba como subcadena dentro de palabras como `bypass` (`bypass=whatever1` →
  `bypass=[REDACTED]`) y `compass:`; el prefijo libre se elimina y la palabra clave debe
  iniciar el match (anclado por `(?<![A-Za-z0-9])`), preservando claves compuestas reales
  como `db_secret=`. El kv genérico se alinea al mismo anclaje (`\b` →
  `(?<![A-Za-z0-9])`); los FP de `bypass=`/`compass:` venían del kv de prefijo, no del
  genérico. El patrón base64 exigía un `[+/=]` en el lookahead y redactaba URLs largas
  inofensivas; ahora exige `[+=]` — a costa de no detectar blobs base64 cuyo único char
  específico es `/` (límite ampliado, documentado en `docs/logging.md`). Tests de
  regresión en `runner/test/secret-funnel.test.mjs` (falsos positivos kv y base64 no se
  redactan; secretos reales siguen redactados).
- **Embudo forzado de redacción en state.json (#209)**: `writeStateUnlocked` (vía
  `saveState`/`updateState`) aplica `redactStateSecrets()`: un deep-clone del estado
  con `redactSecrets()` sobre **toda cadena**, valores y claves, sin importar la forma
  (string, array u objeto anidado) — cubre `notes`, `inventory.notes`,
  `issue_failures[*].error`, `seeds[*].text`, títulos de tasks/issues y las claves de
  `issue_failures` — sin mutar el estado en memoria; el objeto devuelto es la copia
  redactada, de modo que el broadcast/SSE no muestra lo que en disco está redactado.
  Todos los writers (gh.mjs `addNote`, `inv.notes`, `logAndAdd`; service.mjs
  `sync_project`) pasan por el embudo sin necesitar redactar por su cuenta. Nuevo test
  de matriz `runner/test/secret-funnel.test.mjs` (8 formatos: GitHub, Google,
  Anthropic, npm, JWT, Slack, AWS, PEM) que verifica que ninguno aparece en claro en
  `events.log` ni en `state.json`, y que `updateState` no muta el estado en memoria.
- **Redacción de secretos antes de persistir seeds y notes (#189)**: `redactSecrets()`
  (centralizado en `runner/lib/state.mjs`, #157) se aplica ahora también al `notes` de
  tareas fallidas (`sf-run.mjs`) y a la idea del comando `idea` (`sf.mjs cmdIdea`) antes
  de `saveState`/`logEvent`, de modo que ningún secreto queda en claro en
  `.software-factory/state.json` ni en `events.log`. Tests de regresión e2e de idea y
  de notes con token.
- **events.log sin secretos (#119)**: auditoría de todos los puntos de escritura
  (único embudo `logEvent()` en `runner/lib/state.mjs`); `gh.mjs` y `service.mjs` no
  loggean y el runner no maneja tokens (auth gestionada por el `gh` CLI). Nueva
  redacción `redactSecrets()` aplicada en `logEvent` y antes de truncar la idea en
  `sf.mjs` (tokens GitHub clásico/fine-grained, Slack, AWS, Google, Anthropic, npm,
  JWT, Bearer, pares clave-valor genéricos como `api_key=`/`password=`, y bloques PEM
  completos incl. truncados), con delimitadores de lookbehind para tokens pegados a
  separadores; test en `runner/test/logging-redaction.test.mjs` y documentación en
  `docs/logging.md` (incl. exposición residual conocida en `state.json`).

- **Ampliación de patrones de redacción (#190)**: `redactSecrets()` cubre ahora pares
  clave=valor con prefijos (`x_password=`, `db_secret:`, `API_KEY=`) — valores entre
  comillas siempre, sin comillas si tienen 6+ chars — y blobs base64 largos (64+ chars
  con `+`, `/` o `=`; heurística, no decodifica). Nuevo `docs/logging.md` con la
  matriz de patrones, los límites de detección y mitigaciones. Tests kv multilínea y
  falsos positivos en `regressions.test.mjs`.

- **Huecos de cobertura de secretos (#225)**: matriz empírica de 31 casos sobre
  `redactSecrets()` detectó y corrigió huecos: (1) prefijos de proveedor fuera del
  listado clásico — Stripe `sk_live_/rk_*/pk_*`, GitLab `glpat-`, HuggingFace `hf_`,
  PyPI `pypi-`, Slack app-level `xapp-`, Linear `lin_api_`, SendGrid `SG.`, Vault
  `hvs.`; (2) firma Azure SAS `sig=…`; (3) cabecera `Authorization: Basic <b64>`
  (conserva el nombre del header); (4) credenciales en DSNs de conexión
  (`scheme://user:password@host`, postgres/mysql/redis/`DATABASE_URL`; scheme y host
  sobreviven, password mínimo 4 chars, user vacío permitido); (5) kv JSON con comillas
  dobles (`{"password": "…"` — la clave admite comilla de cierre opcional) y claves
  pegadas `apisecret=`/`api_secret=` (alternancia `api[-_]?secret`); (6) blobs base64
  cuyo único char distintivo es `/` — el narrowing de #210 los dejaba fuera; patrón
  complementario que excluye contexto URL en el borde izquierdo. Huecos justificados
  documentados en `docs/logging.md`: block scalars YAML, hashes hex puros, passwords
  DSN <4 chars. Nueva matriz de regresión de 31 casos en
  `runner/test/credential-leak.test.mjs` (controles preexistentes + huecos de #225 +
  passthroughs deliberados).

### Tests

- **Concurrencia y caché de la evidencia de entrega (#331)**: `runner/test/pool.test.mjs` fija
  el contrato de `mapPool` (orden preservado, tope de concurrencia alcanzado y nunca superado,
  lista vacía, límite inválido, propagación de errores). En `delivery.test.mjs`: el TTL
  reutiliza la evidencia fresca sin llamar a `gh` (1 llamada para 2 objetivos, `skipped=1`),
  `maxAgeMs=0` relee siempre, y 10 objetivos se procesan en paralelo acotado (pico ≤ límite).

- **Regresión de escala del grafo y del reparto del dock (#321)**: `graph.test.mjs` fija que
  500 issues en una ola producen un `viewBox` acotado (<2000 px) con varias filas y que las
  olas pequeñas conservan sus coordenadas; `colsForWidth` se comprueba con la fórmula real de
  ancho (no desperdicia columna, respeta `maxCols`, tolera `NaN`). `ui-gaps.test.mjs` verifica
  que una pestaña del dock oculta `#views` y expande el panel, y que al volver a una vista
  principal el panel deja de pintarse (antes: caja vacía).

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

# Changelog

<!--
Convención CHANGELOG (estilo Keep a Changelog, issue #224):
  - `## [Unreleased]` es el ancla canónica: va siempre justo debajo del título y
    por encima de la última versión publicada.
  - Toda entrada nueva en desarrollo se añade bajo `## [Unreleased]`, nunca bajo
    una versión publicada — así los PRs apilados no generan conflictos de merge
    en cascada sobre este archivo.
  - Subsecciones canónicas, en este orden y una sola vez cada una:
    `### Added`, `### Changed`, `### Fixed`, `### Security`, `### Tests`. La subsección
    indica el tipo de cambio: `### Added` (funcionalidad nueva), `### Changed` (cambio de
    comportamiento existente), `### Fixed` (corrección), `### Security`, `### Tests`.
  - Una sola bala por issue, con formato `- **<descripción> (#<issue>)**: detalle`, y el
    número de issue siempre dentro del segmento en negrita. Así cada PR aporta entradas
    en balas autocontenidas e independientes.
  - Dentro de cada subsección, las balas se ordenan por número de issue ascendente.
  - Al resolver conflictos de merge en este archivo (varios PRs paralelos insertan en la
    misma región `## [Unreleased]` y el merge secuencial genera conflictos): conservar
    todas las balas de ambas bandas — nunca descartar entradas ajenas — y reordenar por
    número de issue si procede.
  - Al liberar: `node tools/bump-version.mjs patch|minor|major` renombra el ancla
    al nuevo `## vX.Y.Z` y deja un `## [Unreleased]` vacío en la parte superior.
-->

## [Unreleased]

## v0.1.9

Fecha: 2026-12-10

### Added

- **Poda de ramas `task/*` (#334)**: `tools/prune-task-branches.mjs` clasifica las
  ramas remotas `task/*` en `merged` (ancestras de `origin/main`), `orphaned` y
  `protected-by-open-PR`. Dry-run por defecto; `--apply` elimina solo las
  huerfanas sin PR abierto (fail-closed si `gh pr list` no se puede parsear);
  `--apply --include-merged` elimina tambien las mergeadas. Tests con `execFile`
  mockeado en `tools/test/prune-task-branches.test.mjs`; documentado en
  `CONTRIBUTING.md`.
- **Convergencia de auditorías en el canvas (#350/#349)**: ledger `state.audit` con huella
  estable `eje|archivo|línea|regla`, CLI `sf audit record|show|update` (un hallazgo repetido
  devuelve `known` y no genera trabajo nuevo) y panel **Convergencia** en el canvas con
  presupuesto decreciente por round, cobertura por eje y últimos hallazgos. Los prompts de
  `discover`/`review` registran cada hallazgo en el ledger.
- **`docs/audit-convergence.md`**: análisis de por qué los bucles de auditoría abiertos no
  convergen, con las causas mapeadas al runner (`prompts.mjs`, `sf.mjs`, `state.mjs`) y
  cuatro propuestas (ledger, presupuesto, contrato de evidencia y `sf resume`) agrupadas en
  el epic #352.
- **Importación de issues con estructura**: `import_issues` ya no aplana el
  repo. Conserva `labels` y `author` de cada issue importada, marca como `type: "epic"`
  las que llevan una label que casa con `/epic/i` (excluidas de claimable en el grafo),
  y resuelve la jerarquía nativa de sub-issues vía `GET /issues/N/parent` (concurrencia
  acotada, best-effort: un fallo puntual deja la issue plana sin bloquear la importación).
  La respuesta añade `{epics, linked}` y el canvas informa de épicas e issues bajo
  épica importadas. Además, si el run no tiene Project y el repo tiene exactamente uno
  vinculado, `import_issues` lo adopta (`project_id`/`project_pvt_id`/`project_url`/
  `project_owner`) y reporta `project.adopted`; con varios, reporta `project.available`
  para elegirlo en Init. Así un repo ya organizado (p. ej. con épicas y Projects como
  ghspain/octo-charlas-hub) se importa con su estructura y se continúa donde lo dejó.
- **Serie Graph-first round 4 (#173–#182)**: entrega verificada, WIP=1 y vistas primarias.
  - **Evidencia de entrega (#174)**: `lib/delivery.mjs` clasifica cada issue como
    `unknown | blocked | implemented | waiting | merged | failed` a partir de las
    referencias de cierre de GitHub, la base objetivo y la integración del commit de
    merge (`git merge-base --is-ancestor`, válido para merge/squash/rebase). Solo
    `merged` libera dependientes; un fallo de API es `unknown` y bloquea (fail-closed).
    Las tareas no-code se satisfacen con cierre `completed` explícito.
  - **WIP=1 merge-first (#176)**: `next` emite una sola issue de implement a la vez
    (`wip_limit` opt-in) y no abre trabajo nuevo mientras haya una entrega en curso; el
    feedback de PRs abiertos sigue fluyendo. Sin PRs apilados por defecto.
  - **Readiness y política de merge (#177)**: `lib/pr-readiness.mjs` clasifica cada PR
    (`merged | closed | draft | conflict | behind | waiting_checks | waiting_review |
ready | unknown`), ordena el PR train por ola y planifica el merge con `--repo`
    explícito. Nuevos comandos `sf prs` y `sf merge` (plan por defecto; `--yes` manual,
    `--auto` auto-merge nativo opt-in; nunca `--admin`/`--no-verify`). Rebase solo de
    ramas propias con `--force-with-lease`.
  - **Relaciones no bloqueantes (#175)**: `lib/relations.mjs` normaliza
    `relates_to`/`duplicate` con `scheduling: false`; nunca alteran el DAG ni liberan
    dependencias. `sf status` expone `nonblocking_relations`.
  - **Issue types y fields nativos (#173)**: `lib/issue-metadata.mjs` con gate de opt-in
    (`state.config.graphFirstIssueTypes` / `SF_GRAPH_FIRST_ISSUE_TYPES`) y capability
    tri-estado; mapeo Epic/Phase/Task/Spike con fallback Feature/Task; los valores de
    campos restringidos no se exponen. Con el flag, la creación usa `--type`.
  - **Plan a nivel roadmap (#178)**: `lib/planning.mjs` (`previewPlanOrder`,
    `partitionReplan`, `seedsAfterCutoff`); `sf next --dry` incluye `planning_preview`
    en la fase `implement` (orden, olas y motivos de bloqueo por evidencia).
  - **Migración de estado versionada (#180)**: `lib/state-migration.mjs` + `sf migrate`
    (`--dry` plan, `--yes` backup 0600 y migración). Idempotente y no destructiva:
    nunca borra issues/tareas/seeds/PRs ni cambia status/phase/round.
  - **Vistas primarias de grafo (#179)**: `lib/views.mjs` (`issueTree`, `criticalPath`
    por número de nodos, `nextActions`, `leafProgress`); el canvas muestra resumen
    accionable (en curso, siguiente, bloqueos con evidencia, hojas entregadas), árbol
    de épicas y resaltado del camino crítico.
- **ADR 0001 y 0002** (`docs/adr/`): retención del Kanban interno como vista secundaria
  frente a repository boards nativos, y rechazo de la adopción obligatoria de
  Kojo (upstream pinneado, sin runtime/coste nuevo) con un fixture puro de contrato de
  resultado como follow-up opcional.

- Renderizado progresivo en el canvas (#292): las listas grandes ya no pintan todo
  de un golpe. Pipeline de issues, master-detail, tablero kanban, olas, orden de
  merge e inventario muestran una ventana inicial acotada (15/15/12/8/20/20) con
  botón «Ver más (X restantes)» que expande client-side sin refetch. Además el
  truncado del inventario a 200 items ya no es silencioso: `readRepoInventory`
  anota en `inv.notes` cuando una fuente alcanza el límite y el canvas muestra
  ese aviso.

- Documentación de usuario y operador (#117): `docs/api.md` (comandos del runner CLI,
  servidor HTTP, autenticación, endpoints y acciones), `docs/architecture.md` (diagrama de
  componentes, flujo de datos y layout del estado `.software-factory/`) y
  `docs/troubleshooting.md` (fallos comunes del runner, HTTP y tests). El README enlaza
  ahora los cinco documentos de `docs/` en una nueva sección "Documentation".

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
- **Convención de entradas del CHANGELOG para PRs paralelos (#374)**: una bala por issue
  (`- **<descripción> (#<issue>)**: detalle`), orden por número de issue dentro de cada
  subsección y región Fixed/Added/Changed según el tipo de cambio. Al resolver conflictos
  de merge: conservar todas las balas de ambas bandas, nunca descartar entradas. Detalle
  en `CONTRIBUTING.md` (sección Changelog) y en el comentario de cabecera de este
  archivo; enlazada desde el README.

### Changed

- **Paso CI no-op eliminado y comentario de `.gitignore` corregido (#335)**: el paso
  "Audit committed lockfiles (#222)" de `validate.yml` tenía un `run:` solo con un
  comentario (no ejecutaba nada; la auditoría real vive en los pasos
  "Dependency audit gate" y `npm ci` ya falla si los lockfiles no están sincronizados).
  El encabezado de `.gitignore` ahora refleja la realidad: los lockfiles de raíz
  (E2E), extensión y desktop están commiteados y CI los consume con `npm ci`.
- **`sf next` deja de tardar ~45 s con cientos de issues (#331)**: el comando central del
  bucle hacía una llamada `gh` **en serie** por PR abierto (`syncPrStatuses`) y por objetivo de
  dependencia (`refreshDeliveryEvidence`): ~75 subprocesos de 0,5–0,8 s por invocación, mientras
  el mismo cálculo con `--dry` tardaba 98 ms. Ahora `lib/pool.mjs` ejecuta ambas fases con
  concurrencia acotada (8) y la evidencia de entrega se reutiliza durante 90 s
  (`SF_DELIVERY_TTL_MS`, `0` la desactiva). La caché no puede cambiar de fase con evidencia
  rancia: si no queda trabajo reclamable y se saltó alguna lectura, `next` repite la
  reconciliación **sin caché** antes de decidir. Medido con 500 issues: 53,3 s / 45,0 s /
  39,8 s → 10,5 s en frío y 1,2 s en las siguientes.

- **La cola de decisiones del Centro deja de llenarse de no-decisiones (#329)**: cada issue
  bloqueada por dependencia generaba su propia tarjeta, así que con 180 bloqueadas la cola se
  llenaba de ruido mecánico y las decisiones reales (fallos, PRs en revisión) quedaban fuera de
  la ventana de 8. Ahora el bloqueo se agrega en una tarjeta (`Bloqueado · N issue(s)`, con tres
  números de muestra y puntero a «Olas y merge») y las decisiones reales siguen siendo
  individuales. Además la cola pasa a rejilla adaptable (2–3 tarjetas por fila) en vez de una
  columna: medido con 500 issues, 953 px → 170 px y el pipeline vuelve a la primera pantalla.

- **El filtro del grafo localiza el resultado (#327)**: al atenuar en vez de ocultar (decisión
  de #179 para no perder la forma del DAG), con 500 issues el nodo coincidente podía quedar a
  6.700 px del borde superior sin ninguna señal. Ahora `#graphStats` muestra
  `N de M coincidencias` (o `sin coincidencias para «q»`) y `#graph` se desplaza a la primera
  coincidencia **solo cuando cambia el filtro**, para no pelear con el scroll del usuario en
  cada tick SSE.

- **Escala del grafo y reparto del espacio con cientos de issues (#321)**: con 500 issues
  el SVG medía `100010 × 86` (una sola fila, 66× el ancho de la ventana) y, al abrir una
  pestaña del dock, `main#views` quedaba oculta pero conservaba su `flex:1`, dejando ~430 px
  de zona muerta.
  - `graphLayout(state, { maxCols })` envuelve cada ola en filas de como máximo `maxCols`
    nodos; `colsForWidth(px)` deriva las columnas del ancho real disponible para que el SVG
    quepa sin escalar el texto de los nodos.
  - `#graph` tiene su propio viewport (`overflow:auto; max-height:62vh`): con 500 nodos el
    DAG mide 11.374 px de alto y así la cabecera, los chips y la próxima acción siguen
    visibles al recorrerlo.
  - El dock es el panel principal cuando la pestaña activa es suya: `#views` se oculta y el
    panel se ancla con `top: var(--dock-top)` / `bottom: 20px` (+428 px de área útil).
    `--dock-top` se recalcula tras cada render, al plegar el drawer de ajustes y al
    redimensionar, en lugar de fijarse una vez.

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

- **`next` re-emite tareas completadas por carrera lost-update (#358)**: `cmdNext`
  guardaba un snapshot entero de `state.json` tras las llamadas lentas a `gh`,
  revirtiendo `done`/`completed_at` de un `complete` concurrente; la tarea volvía
  a emitirse (evidencia: `r5-implement-89` completada dos veces en `events.log`).
  Ahora la evidencia de entrega se persiste con `persistDeliveryEvidence`, un
  read-modify-write bajo lock que solo copia los campos de delivery y añade notas
  nuevas (con guarda anti-duplicado), y `state0` se recarga tras persistir.

- **Pestañas sin semántica ARIA (#325)**: `#tabs` y `#docktabs` declaraban `role="tablist"`
  pero sus botones no eran `role="tab"`: un lector de pantalla anunciaba «pestañas» sin
  ninguna, sin estado de selección ni relación con el panel, y el tabset solo era navegable
  con los atajos 1–5. Ahora los 8 botones declaran `role="tab"`, `id`, `aria-controls`,
  `aria-selected` y roving `tabindex`; los 8 paneles son `role="tabpanel"` con
  `aria-labelledby`, y `←`/`→`/`Home`/`End` cambian de pestaña con activación automática.

- **Aviso pre-flight contradiciendo la carpeta asignada (#323)**: con el servidor lanzado con
  `--repo` (o abierto sin `?repo=`), la cabecera mostraba `Carpeta local: …` mientras el aviso
  superior seguía pidiendo «Asigna la carpeta del workspace…». `repo` solo se asignaba en
  `applyRepoPath()`, así que `loadRepo()` pintaba la ruta resuelta pero nunca refrescaba el
  aviso. Ahora se rastrea la carpeta resuelta por el servidor (`state.repo_path`) y el texto
  describe las consecuencias reales del arranque.

- **Dock sin panel y sin espacio muerto (#321)**: con una vista principal activa y el dock
  abierto, las seis secciones del panel estaban ocultas y `#dock-body` se pintaba como una
  caja vacía de 49 px flotando bajo el contenido; además, con una pestaña del dock activa la
  vista principal vacía seguía reservando su alto. Ahora el cuerpo del panel solo existe si
  la pestaña activa es del dock (`.dock.panel-open`) y, en una vista principal, el botón del
  dock abre su última pestaña usada (`sf.docktab`) en vez de mostrar un hueco.

- **Detección de deriva de la instalación (PR #319)**: al reinstalar la extensión a mano
  aparecieron tres huecos reales:
  - `install.ps1 -Check` solo buscaba ficheros **faltantes**, así que un módulo obsoleto
    (`debug-allow.mjs`, retirado del repo hace tiempo) sobrevivía mientras el check decía
    «sincronizada». Ahora reporta obsoletos (sin contar `node_modules`, `artifacts/`,
    `.software-factory/` ni los marcadores) y explica cómo retirarlos.
  - `install.ps1` no borraba nada por diseño, así que la deriva no podía auto-repararse:
    ahora mantiene `.sf-shipped.json` y retira **solo** lo que instaló antes y ya no
    existe en el origen, dejando intactos los ficheros del usuario.
  - `sf-install.mjs --check` trataba la falta de marcador como «no instalado» aunque
    todos los ficheros coincidieran (el caso tras `install.ps1`, que no escribe ese
    marcador); ahora verifica por huellas y lo indica.
  - `docs/harnesses.md` documenta los dos layouts (canvas de la app vs runner dentro del
    skill) y qué verificador corresponde a cada uno.

- **Escala, robustez y accesibilidad del canvas (PRs #316 y #317)**, detectado
  probando un repo real de 300 issues en el navegador:
  - Un `depends_on` no-array (estado editado a mano o legacy) lanzaba
    `number 1 is not iterable` y tumbaba el grafo, el tablero y `sf next`, dejando el
    panel en blanco. Nuevo `asDepList()` en `graph.mjs` lo normaliza al vuelo.
  - El árbol de épicas pintaba todos los nodos en cada evento SSE: ahora se aplana y
    pagina con `renderPaged` (40 + «Ver más»), con tope de profundidad.
  - `nextActions`/`blockedReasonOf` construyen el índice una vez (≤2 ms con 1000 issues)
    y el motivo de bloqueo refleja `dep_state` nativo (cyclic/removed/external…) en vez
    de mostrar la issue «bloqueada» sin explicación.
  - `ui.mjs`/`app.mjs` se servían sin `Cache-Control: no-store`: el navegador
    conservaba la UI antigua tras actualizar.
  - Un fallo de render dejaba el panel en blanco; ahora el banner `#renderError` explica
    el problema y sugiere `sf migrate`.
  - `sf migrate` no reparaba un estado ya marcado con el esquema vigente aunque tuviera
    campos mal formados; ahora valida siempre, normaliza un `depends_on` escalar a lista
    (sin descartarlo) y sigue siendo idempotente.
  - Accesibilidad: el `role="tree"` ya no contiene el botón «Ver más» ni la nota (ARIA
    válido), los treeitems llevan `aria-setsize`/`aria-posinset`, el foco se **preserva
    entre renders** (click y ticks SSE), y los nodos del grafo son alcanzables por
    teclado (`tabindex`, `role="button"`, Enter/Espacio abre el inspector).
  - La cola de decisiones no trunca en silencio y las semillas se paginan;
    `.dagNode.dim` atenúa el nodo completo.

- **Hallazgos de auditoría del round Graph-first (PRs #309, #310, #312)**:
  - `sf merge` ejecutaba `gh pr merge` sin `--repo`: con un cwd distinto, el número de PR
    podía resolver a otro repositorio. Ahora `planPrMerge` emite siempre `--repo`
    validado (también en el preview de `sf prs`/`sf merge`).
  - La puerta de evidencia podía quedar fail-open: un merge verificablemente no
    integrado (`false`) quedaba enmascarado por otro no verificable (`null`). La
    agregación es fail-closed: cualquier `false` gana y bloquea la entrega.
  - `refreshDeliveryEvidence` no comparaba `reason`: un motivo nuevo no se persistía y
    las notas de fallos recurrentes se descartaban. Ahora compara `reason` y `sf next`
    persiste también cuando hay notas nuevas.
  - El lock de `state.json` tenía `LOCK_TIMEOUT_MS` (15 s) menor que `LOCK_STALE_MS`
    (30 s): la recuperación de un lock huérfano era inalcanzable. Timeout 45 s con
    re-validación contenido/mtime (anti-TOCTOU) y borrado solo del lock propio.
  - `server.mjs` aceptaba flags sin valor (`--repo` al final) y fallaba con
    `TypeError: Path must be a string`; ahora responde «falta valor para --flag».
  - `tools/check-release.mjs` fallaba con `TypeError` si `plugin.json` no tenía
    `version`; `tools/check-workflows.mjs` ignoraba workflows `.yaml`.
  - E2E del canvas: el repo temporal no se borraba y la carga se esperaba con un
    `waitForTimeout(2000)` que podía dejar escapar errores tardíos.
  - `defaultState` no incluía `schema_version` ni `notes`: un repo recién inicializado
    reportaba `sf migrate` como necesario y un aviso engañoso.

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

- **`issue_failures` sobrevive la redacción de claves en state.json (#221)**:
  `writeStateUnlocked` redacta claves y valores (`out[redactSecrets(k)] = walk(v)`),
  pero `runner/lib/gh.mjs` indexaba y consultaba `issue_failures` por el título crudo:
  tras un reload, una clave alterada al persistir rompía la lookup (el loop-guard se
  reseteaba y el `delete` post-éxito era noop). Ahora las claves se normalizan con la
  misma función del embudo y, como `redactSecrets` no es inyectiva (dos títulos con
  secretos distintos colapsan al mismo valor), `failureKey` añade un digest SHA-256 del
  título crudo cuando la redacción lo altera (separado por " #" y validado como punto
  fijo del embudo, con fallback al digest a secas). La `signature` pasa a ser un digest
  del JSON de `args` (el título crudo embebido se redactaba en el valor persistido y
  rompía la comparación post-reload). Para títulos sin pinta de secreto la normalización
  es identidad, así que registros previos siguen siendo compatibles; los que quedaron
  bajo la clave redactada antigua se migran a la nueva (un único reintento inofensivo,
  sin entradas huérfanas). Tests de regresión en `runner/test/regressions.test.mjs`
  (loop-guard determinista, delete post-reload, no-colisión entre títulos que redactan
  igual, títulos acabados en `clave=valor` y migración de registros legacy).

### Security

- **Ticket de corta vida para `/events` (#381)**: el token de instancia ya no viaja en la
  query string de `/events` (quedaba en logs, historial y `Referer`). El canvas pide ahora
  un ticket vía `POST /events-ticket` (autenticado con `x-sf-token` y con guard contra
  peticiones cross-site) y se suscribe con `?ticket=`. Los tickets caducan a los 15 min
  (TTL configurable) y son reutilizables dentro de ese TTL para que el auto-reconnect de
  EventSource siga funcionando; al expirar, el cliente detecta el estado CLOSED y pide
  uno nuevo. El fallback `?token=` queda marcado como deprecado.
- **Backup de `sf migrate` con permisos 0600**: era la única escritura de estado sin
  modo restringido; ahora usa `mode: 0o600` + `chmod` (no-op en Windows, documentado),
  igual que `atomicWrite` y `events.log`. El contenido ya pasaba por `redactSecrets`.
- **Handler de errores HTTP sin fuga de rutas**: `/action` solo difunde código y mensaje
  de errores marcados explícitamente (`ActionError.ownCode`); un error de Node con
  `.code` (ENOENT/EACCES de fs) se reduce a `sf_solicitud_fallida`, sin exponer rutas
  internas.
- **Endurecer `atomicWrite`: modo 0o600 y limpieza de `.tmp` huérfanos (#223)**:
  `atomicWrite()` (vía `saveState`/`updateState`/`writeWorkOrder`) crea el temporal en
  `0o600` y refuerza con `chmod` explícito (el `mode` de `writeFile` se enmascara con el
  umask); tras el `rename` el fichero definitivo queda sin permisos de grupo/otros.
  `events.log` y `state.json.lock` también se crean en `0o600`. Nuevo `cleanupStaleTmp()`
  barre los `.tmp` huérfanos de un crash entre `writeFile` y `rename` (contenido que en
  `prompt_file` puede estar sin redactar) invocándose tanto en cada escritura como al
  abrir el estado en `withStateLock()`; es conservadora: no toca el tmp de un `pid` vivo
  **y** reciente (escritura en curso) ni el del propio proceso, borra de inmediato los de
  `pid` muerto y barre los de `pid` reciclado (vivo pero viejo) o sin `pid` pasados 60 s;
  `events.log` además se `chmod`-a en cada `logEvent` para cubrir logs previos al fix.
  En Windows los bits POSIX
  no son vinculantes (manda el ACL de NTFS): límite documentado en `docs/logging.md`.
  Tests de regresión en `runner/test/regressions.test.mjs` (modo POSIX, limpieza de
  huérfanos sin tocar vivos, umbral de edad) verificados por mutación.
- **Falsos positivos de redacción kv/base64 (#210)**: `SECRET_PATTERNS` en
  `runner/lib/state.mjs` dejaba redactar valores que no son secretos. El patrón kv con
  prefijo usaba `[A-Za-z0-9_-]*` antes de la lista de palabras clave, por lo que `pass`
  matcheaba como subcadena dentro de palabras como `bypass` (`bypass=whatever1` →
  `bypass=[REDACTED]`) y `compass:`; el prefijo libre se elimina y la palabra clave debe
  iniciar el match (anclado por `(?<![A-Za-z0-9])`), preservando claves compuestas reales
  como `db_secret=`. El kv genérico se alinea al mismo anclaje (`\b` →
  `(?<![A-Za-z0-9])`); los FP de `bypass=`/`compass:` venían del kv de prefijo, no del
  genérico. El patrón base64 exigía un `[+/=]` en el lookahead y redactaba URLs largas
  inofensivas; ahora exige `[+=]` — a costa de no detectar blobs base64 cuyo único char
  específico es `/` (límite ampliado, documentado en `docs/logging.md`). Tests de
  regresión en `runner/test/secret-funnel.test.mjs` (falsos positivos kv y base64 no se
  redactan; secretos reales siguen redactados).
- **Embudo forzado de redacción en state.json (#209)**: `writeStateUnlocked` (vía
  `saveState`/`updateState`) aplica `redactStateSecrets()`: un deep-clone del estado
  con `redactSecrets()` sobre **toda cadena**, valores y claves, sin importar la forma
  (string, array u objeto anidado) — cubre `notes`, `inventory.notes`,
  `issue_failures[*].error`, `seeds[*].text`, títulos de tasks/issues y las claves de
  `issue_failures` — sin mutar el estado en memoria; el objeto devuelto es la copia
  redactada, de modo que el broadcast/SSE no muestra lo que en disco está redactado.
  Todos los writers (gh.mjs `addNote`, `inv.notes`, `logAndAdd`; service.mjs
  `sync_project`) pasan por el embudo sin necesitar redactar por su cuenta. Nuevo test
  de matriz `runner/test/secret-funnel.test.mjs` (8 formatos: GitHub, Google,
  Anthropic, npm, JWT, Slack, AWS, PEM) que verifica que ninguno aparece en claro en
  `events.log` ni en `state.json`, y que `updateState` no muta el estado en memoria.
- **Redacción de secretos antes de persistir seeds y notes (#189)**: `redactSecrets()`
  (centralizado en `runner/lib/state.mjs`, #157) se aplica ahora también al `notes` de
  tareas fallidas (`sf-run.mjs`) y a la idea del comando `idea` (`sf.mjs cmdIdea`) antes
  de `saveState`/`logEvent`, de modo que ningún secreto queda en claro en
  `.software-factory/state.json` ni en `events.log`. Tests de regresión e2e de idea y
  de notes con token.
- **events.log sin secretos (#119)**: auditoría de todos los puntos de escritura
  (único embudo `logEvent()` en `runner/lib/state.mjs`); `gh.mjs` y `service.mjs` no
  loggean y el runner no maneja tokens (auth gestionada por el `gh` CLI). Nueva
  redacción `redactSecrets()` aplicada en `logEvent` y antes de truncar la idea en
  `sf.mjs` (tokens GitHub clásico/fine-grained, Slack, AWS, Google, Anthropic, npm,
  JWT, Bearer, pares clave-valor genéricos como `api_key=`/`password=`, y bloques PEM
  completos incl. truncados), con delimitadores de lookbehind para tokens pegados a
  separadores; test en `runner/test/logging-redaction.test.mjs` y documentación en
  `docs/logging.md` (incl. exposición residual conocida en `state.json`).

- **Ampliación de patrones de redacción (#190)**: `redactSecrets()` cubre ahora pares
  clave=valor con prefijos (`x_password=`, `db_secret:`, `API_KEY=`) — valores entre
  comillas siempre, sin comillas si tienen 6+ chars — y blobs base64 largos (64+ chars
  con `+`, `/` o `=`; heurística, no decodifica). Nuevo `docs/logging.md` con la
  matriz de patrones, los límites de detección y mitigaciones. Tests kv multilínea y
  falsos positivos en `regressions.test.mjs`.

- **Huecos de cobertura de secretos (#225)**: matriz empírica de 31 casos sobre
  `redactSecrets()` detectó y corrigió huecos: (1) prefijos de proveedor fuera del
  listado clásico — Stripe `sk_live_/rk_*/pk_*`, GitLab `glpat-`, HuggingFace `hf_`,
  PyPI `pypi-`, Slack app-level `xapp-`, Linear `lin_api_`, SendGrid `SG.`, Vault
  `hvs.`; (2) firma Azure SAS `sig=…`; (3) cabecera `Authorization: Basic <b64>`
  (conserva el nombre del header); (4) credenciales en DSNs de conexión
  (`scheme://user:password@host`, postgres/mysql/redis/`DATABASE_URL`; scheme y host
  sobreviven, password mínimo 4 chars, user vacío permitido); (5) kv JSON con comillas
  dobles (`{"password": "…"` — la clave admite comilla de cierre opcional) y claves
  pegadas `apisecret=`/`api_secret=` (alternancia `api[-_]?secret`); (6) blobs base64
  cuyo único char distintivo es `/` — el narrowing de #210 los dejaba fuera; patrón
  complementario que excluye contexto URL en el borde izquierdo. Huecos justificados
  documentados en `docs/logging.md`: block scalars YAML, hashes hex puros, passwords
  DSN <4 chars. Nueva matriz de regresión de 31 casos en
  `runner/test/credential-leak.test.mjs` (controles preexistentes + huecos de #225 +
  passthroughs deliberados).

### Tests

- **Aserción de timing determinista en `--timeout` (#382)**: el test de
  `sf-run --timeout 1` deja de medir wall-clock desde el spawn (flake bajo carga:
  el arranque de node + init del estado puede tardar >5 s) y verifica la señal
  determinista — exit 124 y el mensaje `timeout de 1s excedido` de `bail()` en
  stderr — más muerte del árbol del harness con polling acotado (deadline 10 s,
  paso 100 ms) en lugar de una única espera fija de 300 ms.

- **Concurrencia y caché de la evidencia de entrega (#331)**: `runner/test/pool.test.mjs` fija
  el contrato de `mapPool` (orden preservado, tope de concurrencia alcanzado y nunca superado,
  lista vacía, límite inválido, propagación de errores). En `delivery.test.mjs`: el TTL
  reutiliza la evidencia fresca sin llamar a `gh` (1 llamada para 2 objetivos, `skipped=1`),
  `maxAgeMs=0` relee siempre, y 10 objetivos se procesan en paralelo acotado (pico ≤ límite).

- **Regresión de escala del grafo y del reparto del dock (#321)**: `graph.test.mjs` fija que
  500 issues en una ola producen un `viewBox` acotado (<2000 px) con varias filas y que las
  olas pequeñas conservan sus coordenadas; `colsForWidth` se comprueba con la fórmula real de
  ancho (no desperdicia columna, respeta `maxCols`, tolera `NaN`). `ui-gaps.test.mjs` verifica
  que una pestaña del dock oculta `#views` y expande el panel, y que al volver a una vista
  principal el panel deja de pintarse (antes: caja vacía).

- **Candado de paridad del layout ui.mjs ↔ graph.mjs (#341)**: la eliminación de
  duplicación de R3/#105 (ui.mjs importa `runner/lib/graph.mjs` y re-exporta la
  derivación en vez de espejarla) queda fijada en `ui-gaps.test.mjs`: un candado de
  fuente falla si ui.mjs redefine `graphLayout`/`deriveBoard`/`mergeOrder`/
  `issueColumn`/`colsForWidth`/`rebuildGraph`, y un test de paridad comprueba que
  ambas rutas producen tablero, layout y nº de columnas idénticos para el mismo
  fixture (incluido `NaN` en anchos).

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
