# Runtime bugs & workarounds

Documentación de bugs conhecidos del runtime de canvas y cómo esquivarlos mientras se fixean.

## `invoke_canvas_action` falla con inputs de tipo objeto

**Issue:** [#134 — bug(runtime): invoke_canvas_action falla con inputs JSON](https://github.com/svg153/canvas-software-factory/issues/134)

**Síntoma:** La acción del canvas `invoke_canvas_action` (usada por el agente para disparar acciones del panel Software Factory) falla cuando el input contiene objetos JSON anidados (por ejemplo `{ idea: "texto" }` o payloads con estructuras `{}`/`[]`). El runtime serializa mal el input y la acción devuelve error o no ejecuta.

**Causa:** Bug del runtime de canvas (fuera de este repo); el parser de inputs JSON no maneja objetos anidados correctamente.

**Workaround:** Usar el runner script directamente desde la terminal en lugar de la acción del canvas. El runner expone los mismos comandos que el panel, sin pasar por el runtime.

## Runner script (`sf.mjs`)

El runner es la interfaz de línea de comandos de la fábrica. Vive en:

```
com.github.copilot/extensions/software-factory/runner/sf.mjs
```

### Sintaxis

```
node <ruta>/sf.mjs <comando> <repoPath> [args adicionales]
```

- `<comando>`: uno de los comandos de la tabla.
- `<repoPath>`: ruta absoluta al repositorio objetivo (donde vive `.software-factory/state.json`).
- El estado de la fábrica se guarda en `<repoPath>/.software-factory/state.json`.

### Comandos y ejemplos

Sustituye `<SF>` por la ruta al runner y `<REPO>` por la ruta al repo.

```powershell
# Inicializar la fábrica en un repo (no sobrescribe state.json existente)
node <SF> init <REPO>

# Registrar una idea del usuario (semilla para el próximo plan)
node <SF> idea <REPO> "Agregar modo claro al canvas"

# Importar el trabajo abierto del repo (issues, PRs, items del Project)
node <SF> intake <REPO>

# Arrancar el bucle (status = running)
node <SF> start <REPO>

# Obtener las tareas pendientes de la fase actual (work orders)
node <SF> next <REPO>

# Marcar una tarea como completa y avanzar
node <SF> complete <REPO> <taskId>

# Forzar el avance de fase (uso manual; el bucle avanza solo al vaciarse la fase)
node <SF> advance <REPO>

# Ver el estado actual de la fábrica
node <SF> status <REPO>

# Pausar el bucle (deja de reclutar tareas al terminar la actual)
node <SF> pause <REPO>
```

### Nota

`--dry`/`--dry-run` es una bandera **opt-in**, admitida solo por `next`, `advance`,
`issues`, `prs`, `claim`, `claims` y `migrate` (ver `DRY_COMMANDS` en `sf.mjs`); el resto
de comandos la rechazan con exit 2 sin escribir. No es un comportamiento por defecto.
Aparte existe el **gate de status**: con la fábrica en `idle`/`paused`, `next` no emite
tareas (devuelve `tasks: []` y un `hint` para ejecutar `start`), lo que no equivale a
simular.

---

_Este archivo se mantiene actualizado conforme se resuelven los bugs listados. Cuando
#134 se cierre, esta sección puede archivarse._
