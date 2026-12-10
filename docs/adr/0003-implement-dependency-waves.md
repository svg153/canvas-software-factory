# ADR 0003 — Ejecución de `implement` por olas topológicas de dependencias

- **Estado**: aceptado
- **Fecha**: 2026-12-10
- **Issues**: #342 (documentación de la decisión; origen del patrón en el grafo `depends_on` del plan GSD)
- **Referencias**:
  - `com.github.copilot/extensions/software-factory/runner/lib/graph.mjs` (`claimableIssues`, `blockedIssues`, `deriveBoard`)
  - `com.github.copilot/extensions/software-factory/runner/sf.mjs:47,573-580,635-641`

## Contexto

El plan de cada round emite issues con `depends_on` (grafo real: módulos base antes que
consumidores). Emitir todas las issues a la vez en la fase `implement` produce PRs que se
pisan: ramas que modifican los mismos módulos sin tener la base mergeada, conflictos en
cascada y rework. La pregunta es cómo orquesta el runner la exposición de issues al agente.

## Decisión

1. **`next` solo emite issues reclamables**: una issue entra en la fase `implement` cuando
   todas sus dependencias tienen PR mergeado y verificado en la base (regla de #174). Las
   bloqueadas se reportan en el array `blocked` del JSON de `next` (`sf.mjs:635-641`), no
   como tareas.
2. **Olas = niveles topológicos del grafo**: el grafo `depends_on` se computa en
   `lib/graph.mjs` (canonical); `ui.mjs` no redefine layout ni grafo (lock de paridad con
   ratchet tests en `runner/test/ui-gaps.test.mjs`, entregado en el PR de la issue #341).
3. **Una rama `task/issue-<n>` por issue desde `origin/main`** (no apilado) salvo que la
   dependencia aún no esté en base; en ese caso la rama se apila sobre
   `origin/task/issue-<dep>` y se deja constado en el PR.
4. **Keywords de cierre solo en inglés** (`Closes|Fixes|Resolves #N`): GitHub no reconoce
   otras formas, y una issue cerrada sin merge no libera dependencias (#174).

## Consecuencias

- **Positivas**: menos conflictos de merge (las olas separan lo que se pisa), orden de
  merge natural del tablero, feedback por PR acotado a issues con base estable.
- **Negativas/aceptadas**: la fase `implement` de un round puede quedar parcial si una
  dependencia se retrasa (las issues bloqueadas esperan al round siguiente); el grafo debe
  modelarse de verdad en `plan`/`grill` (sin ciclos, aristas válidas) o las olas se degradan.
- El bloqueo se notifica al usuario vía `state.notes` (`sf.mjs:573-580`), nunca se
  silencia.