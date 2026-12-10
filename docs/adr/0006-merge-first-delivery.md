# ADR 0006 — Delivery merge-first y liberación por olas de dependencias

- **Estado**: aceptado
- **Fecha**: 2026-12-10
- **Issues**: #359 (documentación de la decisión; origen en #174 release por merge,
  #176 merge-first WIP=1 opt-in y #177 liberación de olas al mergear)
- **Referencias**:
  - `com.github.copilot/extensions/software-factory/runner/sf.mjs:143-175` (gate WIP
    en la generación de work orders de `implement`)
  - `com.github.copilot/extensions/software-factory/runner/lib/graph.mjs:234-273`
    (`depsSatisfied`, `claimableIssues`, `blockedIssues`)
  - `com.github.copilot/extensions/software-factory/runner/lib/delivery.mjs`
    (normalización OPEN|MERGED|CLOSED y verificación del merge contra la base objetivo)
  - `com.github.copilot/extensions/software-factory/runner/lib/prompts.mjs:220`
    (no apilar PRs por defecto, #176)
  - ADR 0003 (olas topológicas de `implement`, PR #357) y `docs/merge-order.md`

## Contexto

Las decisiones de delivery de la fábrica son estructurales y gobiernan el bucle
completo, pero no estaban documentadas como ADR:

- **#174**: una dependencia solo se considera entregada cuando su PR está
  **mergeado y verificado contra la rama base** (`delivery.mjs` normaliza el estado
  de `gh pr view` y exige `MERGED` + `mergeCommit` en la base objetivo). Una issue
  cerrada sin merge no libera dependencias.
- **#176**: **merge-first WIP=1 opt-in**: no se abre trabajo nuevo mientras haya una
  entrega en curso. `state.wip_limit` es opt-in (default 1): con el default, un único
  issue se implementa y se mergea antes de programar el siguiente. Las tareas de
  feedback de PRs abiertos sí se emiten siempre (drenar el PR train no es abrir
  trabajo nuevo).
- **#177**: la **liberación por olas** ocurre al mergear: `claimableIssues` solo emite
  issues cuyas dependencias están satisfechas (`depsSatisfied`); el resto permanece en
  `blockedIssues` hasta que sus dependencias se mergean, momento en el que pasan a la
  ola siguiente sin re-planificar.

Sin un ADR, estas reglas vivían solo en comentarios de código y en el historial de
issues, con riesgo de degradación silenciosa en refactorizaciones del runner.

## Decisión

1. **Merge-first**: la unidad de progreso del bucle es el PR mergeado y verificado en
   la base, no el PR abierto ni la tarea marcada `done` localmente. La evidencia de
   entrega se verifica contra GitHub (`delivery.mjs`), no contra el estado local.
2. **WIP=1 opt-in**: el default del bucle es una entrega viva a la vez
   (`sf.mjs:148-152`); `state.wip_limit` permite paralelizar de forma explícita por
   repo, pero el default merge-first se mantiene porque las olas ya separan lo que se
   pisa (ADR 0003).
3. **Liberación por olas al mergear**: el grafo `depends_on` se computa una vez en
   `plan`/`grill`; la fase `implement` expone issues por niveles topológicos y cada
   merge libera la ola siguiente de forma automática y conservadora: un estado de
   dependencia no confirmable **bloquea** (nunca se satisface en silencio, #172).
4. **Sin apilar PRs por defecto** (#176): cada rama `task/issue-<n>` sale de
   `origin/main`; el apilado solo con autorización explícita del work order y
   deixando constado en el PR.

## Consecuencias

- **Positivas**: orden de merge determinista (el del tablero), menos conflictos en
  cascada, feedback por PR acotado a bases estables, y un historial de delivery
  verificable (`state.prs`, `state.audit`, `events.log`).
- **Negativas/aceptadas**: el throughput depends de la velocidad de merge humano (las
  policies deciden el merge, la fábrica nunca mergera sola); un round puede quedar
  parcial si una dependencia se retrasa — las issues bloqueadas esperan al round
  siguiente con nota explícita en `state.notes`.
- Este ADR complementa al ADR 0003 (cómo se emiten las olas) con la regla de delivery
  (qué libera una ola: el merge verificado).