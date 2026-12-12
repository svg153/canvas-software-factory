# Convergencia de auditorías: por qué el bucle no termina

**Fecha**: 2026-12-10 · **Evidencia**: sesiones del 2026-12-08 al 2026-12-10
(canvas-software-factory, hipoteca-pro-simulad, future-family-flow, home-energy-analyzer,
github-stars-contrib-mcp-server).

## 1. Qué pasó (patrón repetido)

En estas sesiones el objetivo no era "terminar algo", sino "seguir auditando y creando":
un criterio de éxito abierto que ningún repo real puede satisfacer. Extractos literales de
los prompts que dispararon los bucles:

| Sesión                                | Prompt del owner                                                                                                                                 | Efecto observado                                                                              |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------- |
| `95126075` / `49a9855b` (home-energy) | `/goal ... creando nuevos issues con diversas auditorías ... código, perf, seguridad ... diseño, interfaz, casos de uso ... nuevas feats`        | 6 ejes de auditoría abiertos a la vez, sin orden ni tope: cada eje devuelve hallazgos siempre |
| `6dd19be5` (hipoteca)                 | `/goal ... audita, crea issues si hay hallazgos nuevos, implementa, verifica y mergea, en bucle hasta agotar la cola`                            | La cola no se agota: auditar crea issues; reemitido 2 veces + `continua`                      |
| `236da986` (future-family-flow)       | `/goal /roadmap-issue-implementation` reemitido 3 veces + 5 auditorías hijas (UX, design system, observabilidad IA, perf, feature map) en 22 min | Reauditoría de las mismas superficies tras cada handoff                                       |
| `aa9d6d12` (stars-contrib)            | "vuelve a revisar", "revisa que no haya duplicadas", 23 turnos                                                                                   | Mismo trabajo rehecho porque no había ledger de lo ya cubierto                                |

Señal de fondo en este repo: 71 ramas `task/*` huérfanas ([#334](https://github.com/svg153/canvas-software-factory/issues/334))
y familias de issues de escala generadas por rondas sucesivas de auditoría
([#327](https://github.com/svg153/canvas-software-factory/issues/327),
[#329](https://github.com/svg153/canvas-software-factory/issues/329),
[#331](https://github.com/svg153/canvas-software-factory/issues/331)).

## 2. Anatomía del bucle

```mermaid
graph LR
    G["/goal abierto<br/>'audita y crea issues'"] --> A["Auditoría (eje nuevo<br/>o el mismo eje)"]
    A --> F["Hallazgos<br/>(siempre > 0)"]
    F --> I["Issues nuevas"]
    I --> M["Implementar + verificar"]
    M --> H["Handoff / 'continua'"]
    H --> A
    M --> R["Review: 4–8 issues nuevas"]
    R --> H
```

No es un fallo del modelo: es la consecuencia de tres decisiones de diseño.

## 3. Causas raíz

1. **Criterio de parada = ausencia de hallazgos.** Una auditoría es una consulta sobre un
   espacio abierto; siempre hay un hallazgo P3 más. "Hasta agotar la cola" es
   matematicamente no convergente porque la cola se alimenta a sí misma.
2. **Sin ledger de cobertura.** Nada registra qué eje/superficie se auditó, cuándo y con
   qué resultado. Tras un handoff se reaudita lo mismo porque el único estado es la prosa
   del prompt ("ESTADO ACTUAL (verificado)"), que envejece en minutos.
3. **Dedupe débil.** Solo se compara título exacto dentro de una invocación/fase
   (`runner/lib/gh.mjs:690`) o en `issues` (`runner/sf.mjs:712`). Dos redacciones del mismo
   defecto (mismo `archivo:línea`, otra regla) crean dos issues.
4. **El review premia ampliar.** `runner/lib/prompts.mjs:294` pide "4–8 issues" nuevas cada
   round; no pide demostrar que son nuevas ni que son materiales. `discover` pide siempre
   "10 debilidades" (`prompts.mjs:65`) sin memoria de las 10 del round anterior.
5. **El único tope es presupuestario, no de calidad.** `max_rounds` (3 por defecto,
   `state.mjs:54`) corta por número de rondas (`sf.mjs:672`), no porque el repo haya
   convergido. Subir el tope o reiniciar la fábrica reabre la misma superficie.
6. **El bucle Goal no tiene presupuesto.** Aviso blando a las 5 iteraciones y
   "Continue looping regardless" (`~/.copilot/skills/goal/SKILL.md:159-164`); el Inspector
   siempre puede producir un FAIL nuevo. Sin regla de "evidencia nueva o stop", el bucle
   no converge por construcción.

## 4. Qué ya tenemos y qué falta

| Pieza                      | Estado                        | Hueco                                            |
| -------------------------- | ----------------------------- | ------------------------------------------------ |
| `max_rounds`               | ✅ `state.mjs:54`             | Corta por número, no por convergencia            |
| `inventory` (intake)       | ✅ `state.mjs:70`             | Evita recrear issues, pero no reauditar          |
| Dedupe de títulos          | ✅ `gh.mjs:690`, `sf.mjs:712` | No detecta el mismo defecto redactado distinto   |
| Veredicto review SÍ/NO     | ✅ `prompts.mjs:297`          | Es texto libre; nadie lo evalúa                  |
| Evidencia de merge         | ✅ (#174)                     | Solo verifica entrega, no cobertura de auditoría |
| Ledger de auditoría        | ✅ (#350, PR #366)            | Cubierto: `state.audit` + dedupe por huella      |
| Presupuesto de hallazgos   | ✅ (#349, PR #433)            | Cubierto: presupuesto decreciente + guard        |
| DoD por eje evaluable      | ✅ (#348, PR #363)            | Cubierto: contrato determinista por eje          |
| Manifiesto de continuación | ✅ (#347, PR #441)            | Cubierto: `sf resume` determinista               |

## 5. Propuestas

Las cuatro están agrupadas en el epic [#352](https://github.com/svg153/canvas-software-factory/issues/352),
que actúa de contenedor y de grafo de orden (no es ejecutable por sí mismo).

### F1 — Ledger de auditoría con dedupe por huella ([#350](https://github.com/svg153/canvas-software-factory/issues/350))

Persistir en `state.audit` (esquema versionado, migración incluida):

```json
{
  "schema": 1,
  "axes": { "security": { "last_round": 2, "coverage": 0.72, "findings": 14 } },
  "findings": [
    {
      "fp": "security|runner/lib/gh.mjs|690|shell-interp",
      "axis": "security",
      "severity": "P2",
      "round": 1,
      "status": "fixed|open|wontfix|duplicate",
      "issue": 331
    }
  ]
}
```

`discover`/`review` emiten hallazgos con `fp` y `axis`; el runner los clasifica en
`new | known | fixed` y **rechaza crear issues `known`**. La huella combina eje, archivo,
línea aproximada y regla, no el título.

**Aceptación**: un segundo round sobre una superficie intacta produce 0 issues nuevas
(todos `known`); test con dos redacciones del mismo defecto → una sola issue; migración de
estado cubierta.

### F2 — Guard de convergencia y presupuesto decreciente ([#349](https://github.com/svg153/canvas-software-factory/issues/349))

- Presupuesto de issues nuevas por round: `round 1 = 12`, luego mitad, mínimo 2
  (`--audit-budget` para override explícito).
- Regla de parada por rendimientos decrecientes: si un round no produce ningún hallazgo
  `P1`/`P2` nuevo (solo `P3`/cosmético), la fábrica pasa a `converged` y termina aunque
  queden rounds.
- Reauditar un eje ya cubierto exige `--force-audit --reason "<justificación>"`, que queda
  en `events.log`.

**Aceptación**: test de 3 rounds sin hallazgos nuevos termina en el round 2 con
`status: "done"`, `converged: true` y motivo; `sf status` y el canvas muestran el motivo y
el presupuesto restante.

### F3 — Contrato de auditoría por eje (determinista, sin LLM) ([#348](https://github.com/svg153/canvas-software-factory/issues/348))

Cada eje (`code`, `tests`, `perf`, `security`, `a11y`, `ux`, `feature-gap`, `docs`) declara
probes concretos y un predicado evaluable sobre el `result_file`: secciones obligatorias +
al menos una evidencia `archivo:línea`. Es el fixture de
[ADR-0002](adr/0002-kojo-goals-replay.md) llevado a la fase `discover`, sin critic LLM y sin
red. `complete` de una tarea de auditoría falla si el contrato no pasa.

**Contrato implementado** en `runner/lib/contracts.mjs` (predicado puro, sin LLM ni red).
Todo informe de auditoría exige las secciones base `## Hallazgos` y `## Validación` más al
menos una evidencia `archivo:línea` (p. ej. `runner/sf.mjs:838`), y la sección propia del eje:

| Eje          | Sección obligatoria del eje   |
|--------------|-------------------------------|
| `code`       | `## Deuda técnica`            |
| `tests`      | `## Huecos de cobertura`      |
| `perf`       | `## Medidas`                  |
| `security`   | `## Superficie de ataque`     |
| `a11y`       | `## Criterios WCAG`           |
| `ux`         | `## Flujos de usuario`        |
| `feature-gap`| `## Funcionalidad faltante`   |
| `docs`       | `## Documentación faltante`   |

`complete` de una tarea `discover`/`review` o con eje declarado (en `meta.axis` o labels
`audit:<eje>`) valida el resultado y falla con el motivo exacto (secciones o evidencia
faltante). `--force` y `--fail` omiten el contrato. Fixtures positivo/negativo por eje en
`runner/test/contracts.test.mjs`.

**Aceptación**: fixtures positivo/negativo en `runner/test/`; una auditoría sin evidencia
`archivo:línea` no se puede completar; el contrato por eje está documentado en este archivo
o en `docs/api.md`.

### F4 — `sf resume`: manifiesto de continuación ([#347](https://github.com/svg153/canvas-software-factory/issues/347))

Un comando (y acción de canvas) que emite en una sola pantalla el estado durable:
round/fase, issues abiertas por eje, cobertura y huecos del ledger, presupuesto restante y
el siguiente work order. Sustituye el "ESTADO ACTUAL (verificado)" escrito a mano en cada
handoff, que es lo que provoca la reauditoría al reemitir `/goal`.

**Aceptación**: `sf resume <repo> --json` es determinista y no escribe estado; el canvas
ofrece "Copiar continuación" con ese texto; un handoff que use el manifiesto no repite
ningún eje ya cubierto.

## 6. Cómo acotar el prompt (mientras F1–F4 no existan)

```text
/goal <objetivo acotado>
Presupuesto: máx. 6 hallazgos NUEVOS en este pase; si no hay P1/P2 nuevos, PARA y reporta.
Ejes: solo <eje1>, <eje2>. No audites ejes ya cubiertos en <enlace al informe>.
Cada hallazgo: archivo:línea + regla + por qué no está ya en la lista.
Prohibido crear issues duplicadas por redacción: compara archivo:línea, no el título.
```

## 7. Estado de implementación (2026-12-10)

- **F1 (completa)**: `state.audit` + huella estable + `sf audit record|show|update`. Un
  hallazgo repetido devuelve `known` y no se duplica en el ledger. Además
  `createIssuesFromDraft` (#350) deduplica por huella: un ítem cuyo `audit`
  `{axis, file, line, rule}` ya es un hallazgo `known` no emite issue nueva, y un
  hallazgo `fixed` que reaparece (`regressed`) re-emite issue y vuelve a `known`; la
  deduplicación por título es solo el fallback cuando el ítem no trae metadatos de
  auditoría válidos. `sf status` expone el resumen del ledger (`auditSummary`).
- **F2 (completa, 2026-12-12)**: presupuesto decreciente (12, 6, 3, 2…) y señal de
  convergencia calculados en `runner/lib/audit.mjs`; el canvas los pinta en el panel
  **Convergencia**. El guard de convergencia (#349, PR #433) cierra la fase: `advance`
  expone `converged`/`reason`/`budget_remaining`, la fábrica pasa a `status: "done"`
  con motivo registrado cuando el round no aporta hallazgos materiales (P1/P2) nuevos,
  `createIssuesFromDraft` respeta el tope del round y re-auditar un eje cubierto exige
  `--force-audit --reason` (queda rastro en `events.log`). Tests:
  `runner/test/convergence-guard-349.test.mjs`.
- **F3 (implementado)**: contrato de auditoría por eje en `runner/lib/contracts.mjs`
  (secciones base + sección del eje + evidencia `archivo:línea`); `complete` lo exige en
  tareas `discover`/`review` o con eje declarado (#348).
- **F4 (implementado)**: `sf resume` emite el manifiesto de continuación determinista
  (`runner/lib/prompts.mjs` → `resumeManifest`/`resumeBootstrapPrompt`); el canvas
  ofrece «Copiar continuación» (acción `resume`, #347).

## 8. Descartado

- Añadir un critic LLM al bucle: introduce coste, no determinismo y una superficie de
  inyección (misma conclusión que ADR-0002).
- Bajar `max_rounds` a 1: oculta el problema (el owner reemite el prompt), no lo resuelve.

## 9. Cierre del epic #352 (2026-12-12)

Las cuatro sub-issues del epic están entregadas y cerradas, y el grafo de dependencias
respetó el orden (#350 ledger primero; #349 después; #348 y #347 en paralelo una vez
existía el ledger):

| Sub-issue | Entregable | PR | Estado |
| --------- | ---------- | -- | ------ |
| #350 | Ledger de auditoría con dedupe por huella (`state.audit`, `sf audit record\|show\|update`, dedupe en `createIssuesFromDraft`) | #366 | CLOSED 2026-12-11 |
| #349 | Guard de convergencia: parada por convergencia en `advance` con `converged`/`reason`, presupuesto decreciente por round, `--force-audit --reason` | #433 | CLOSED 2026-12-12 |
| #348 | Contrato de auditoría determinista por eje (`runner/lib/contracts.mjs`, exigido en `complete`) | #363 | CLOSED 2026-12-11 |
| #347 | `sf resume`: manifiesto de continuación determinista (`resumeManifest`) + acción «Copiar continuación» del canvas | #441 | CLOSED 2026-12-12 |

Criterios de aceptación del epic → evidencia:

- [x] **Las cuatro sub-issues aparecen enlazadas y con su estado reflejado**: las cuatro
  están enlazadas como sub-issues nativas de #352 (verificable vía
  `GET /issues/352/sub_issues`) y todas en estado CLOSED.
- [x] **#349 no se implementa antes que #350**: #350 se mergeó el 2026-12-11 (PR #366) y
  #349 el 2026-12-12 (PR #433); el guard consume el ledger `state.audit` de #350.
- [x] **Un round de la fábrica converge con motivo registrado (no solo por `max_rounds`)**:
  el guard de #349 corta `advance` con `converged: true`, `reason: no_new_material_findings`
  y `status: "done"` cuando el round no aporta P1/P2 nuevos, con rastro del motivo en
  `events.log`. Evidencia de test:
  `runner/test/convergence-guard-349.test.mjs` (parada del advance con motivo,
  `--force-audit`/`--reason` exit 2, `sf status` expone `converged`/`reason`/
  `budget_remaining`) y `runner/test/audit.test.mjs` (señal de convergencia del ledger).
