# ADR 0002 — Goals y replay estilo Kojo

- **Estado**: aceptado (rechazo de adopción obligatoria; PoC opcional)
- **Fecha**: 2026-12-08
- **Issues**: #182 (GF-13), relacionado con #174 (evidencia de entrega)
- **Upstream fijado (pin)**: `xavidop/kojo@4aa577c3c773ab0c277c747b9537e33a8a816f1e` (2026-12-05)
- **Referencias**:
  - https://github.com/xavidop/kojo
  - https://xavidop.github.io/kojo/docs/skills/
  - https://xavidop.github.io/kojo/docs/skills/ci/

## Contexto

La verificación actual del runner es: (1) `sf complete` exige un `result_file` no vacío; (2)
desde #174, una dependencia solo se libera con un PR mergeado y verificado en la base
objetivo. Kojo propone _acceptance contracts_ (objetivos explícitos) y eval/replay para
comprobar que un agente cumplió el objetivo, no solo que escribió un informe.

La pregunta es si merece la pena incorporar ese modelo.

## Comparativa

| Dimensión     | Verificación actual         | Kojo (goals + replay)                                          |
| ------------- | --------------------------- | -------------------------------------------------------------- |
| Coste         | 0 (solo lee el result file) | Runtime Go + contratos + fixtures; posible critic LLM (coste)  |
| Complejidad   | Baja                        | Media-alta; nueva superficie de configuración                  |
| Determinismo  | N/A                         | Replay no es determinista si cambian prompt/modelo/temperatura |
| CI            | Nativo, sin red             | Requiere pin + fixtures; eval con LLM no verificable sin gasto |
| Valor añadido | Detecta "no hay informe"    | Detecta "el informe no cumple el objetivo"                     |
| Riesgo        | Bajo                        | Acoplamiento a proyecto externo y a un runtime nuevo           |

## Fixture reproducible propuesto (positivo/negativo, sin red)

```js
// Contract mínimo sobre results/<task>.md: secciones obligatorias + evidencia.
// POSITIVO: contiene "## Hallazgos", "## Validación" y al menos un archivo:línea.
// NEGATIVO: informe vacío o sin secciones -> falla.
export function checkResultContract(text) {
  const required = ["## Hallazgos", "## Validación"];
  const hasSections = required.every((s) => String(text || "").includes(s));
  const hasEvidence = /\b[\w./-]+:\d+\b/.test(String(text || ""));
  return { ok: hasSections && hasEvidence, hasSections, hasEvidence };
}
```

Este fixture es puro: se puede ejecutar en CI sin red, sin credenciales y sin gasto. No se
implementa en este round; queda como follow-up opcional.

## Decisión

1. **No adoptar Kojo como obligatorio.** No se introduce runtime Go, servicio, critic LLM,
   credenciales ni gasto en CI. No se modifican skills externas.
2. **Mantener** la verificación actual + la evidencia de merge de #174, que ya cubre el caso
   crítico ("closed without merge never releases").
3. **Follow-up opcional**: si se quiere más rigor, implementar un verificador local de
   contrato de resultado (el fixture de arriba) como ticket pequeño e independiente.

## Limitaciones documentadas

- El replay de prompts no es estable ante cambios de prompt/modelo: no puede usarse como
  gate duro de CI sin fijar versiones y aceptar falsos negativos.
- Un critic LLM aporta juicio pero introduce coste, no determinismo y una superficie de
  inyección adicional; no es apto como requisito obligatorio.
