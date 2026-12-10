# ADR 0004 — Embudo único de redacción de secretos en `state.json`

- **Estado**: aceptado
- **Fecha**: 2026-12-10
- **Issues**: #342 (documentación; origen: #209)
- **Referencias**:
  - `com.github.copilot/extensions/software-factory/runner/lib/state.mjs:247-277` (`redactStateSecrets`, `writeStateUnlocked`)
  - `com.github.copilot/extensions/software-factory/runner/test/` (regresiones de redacción)

## Contexto

`.software-factory/state.json` acumula notes, prompts y resultados escritos por agentes;
pueden arrastrar secretos (tokens pegados en un issue, claves en logs). Antes de #209 cada
módulo que escribía estado debía recordar redactar por su cuenta: un olvido fugaba secretos
al disco y, potencialmente, a un PR o informe. La pregunta es dónde vive la responsabilidad
de redactar.

## Decisión

1. **Embudo forzado**: TODA escritura a `state.json` pasa por `writeStateUnlocked`, que
   aplica `redactStateSecrets` a toda la cadena antes de persistir (`state.mjs:271-277`).
   Ningún consumidor (`service.mjs`, `sf-run.mjs`, cmdlets del runner) necesita —ni debe—
   redactar por su cuenta.
2. **La copia devuelta es la redactada**: el valor que se persiste es el mismo que se
   devuelve al llamante, de modo que memoria y disco nunca divergen en secreto.
3. **Redacción temprana complementaria**: `cmdIdea` redacta antes de truncar la semilla a
   80 caracteres (el truncate podría dejar un secreto a medias visible en `status`).
4. **Walk profundo**: la redacción recorre claves y valores (`state.mjs:253-263`), no solo
   campos conocidos: un secreto nuevo en cualquier campo queda cubierto sin tocar el embudo.

## Consecuencias

- **Positivas**: un único punto de auditoría para la garantía "no hay secretos en estado";
  añadir un consumidor nuevo no amplía la superficie de fuga; los tests de regresión
  verifican el embudo, no cada llamante.
- **Negativas/aceptadas**: coste de redactar el estado completo en cada escritura
  (despreciable a este tamaño); cualquier nueva fuente de secretos debe passing por
  `writeStateUnlocked` — writes directos a `state.json` fuera del módulo están prohibidos.
- Los informes de review también escanean secretos (paso "Datos sensibles" del playbook de
  review): el embudo cubre estado, el scan cubre entrega.