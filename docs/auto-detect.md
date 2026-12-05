# Auto-detección del repo en el canvas

El panel Software Factory necesita saber **sobre qué repo git trabaja**. En tiempo de
ejecución puede abrirse desde dos contextos distintos y la ruta no siempre llega de forma
fiable, por lo que el canvas la **auto-detecta** al abrirse.

## Por qué existe el problema

- El input de `open_canvas` **no siempre es utilizable**: la app a veces no serializa bien el
  campo `repo` (limitación conocida del host de extensiones).
- El **host de extensiones no es una sesión de chat**: su `cwd` / `workspacePath` puede no ser
  un repo. Adoptar ese directorio "cualquiera" como repo es peligroso y confunde al usuario.

## Dónde vive la lógica

- **Decisión pura:** `com.github.copilot/extensions/software-factory/runner/lib/repo-detect.mjs`
  → `detectRepo({ inputRepo, workingDirectory, workspacePath, authorize, isGitWorkspace, log })`.
  Es una función sin dependencias del SDK ni del filesystem: `extension.mjs` le inyecta las
  colaboraciones, lo que la hace unit-testable (`runner/test/repo-detect.test.mjs`).
- **Cableado:** el handler `open()` de `extension.mjs` llama a `detectRepo` y pasa el resultado
  como query `repo=` en la URL del panel.
- **Perímetro de permisos:** `runner/lib/allowlist.mjs` (`authorize`/`resolve`). Este documento
  **no** describe el allowlist; reestructurarlo queda fuera de alcance (#132).

## Orden de precedencia

1. **`input.repo` explícito.** Si el allowlist lo autoriza, se usa tal cual (normalizado con
   `realpath`). Es el caso del panel reabierto con un repo conocido.
2. **`sessionCtx.workingDirectory`** del runtime, **pero solo si es un workspace git real**
   (contiene `.git`, como directorio en un clone normal o como archivo en un worktree).
3. Si ninguna de las dos se resuelve, el repo queda **vacío** y la UI muestra el aviso de
   "escribe la ruta absoluta de tu workspace (git)".

## Casos límite cubiertos

| Situación | Resultado |
|---|---|
| `input.repo` válido y autorizado | Se adopta `input.repo`. |
| `input.repo` presente pero NO autorizado | Se ignora y se prueba con `workingDirectory`. |
| `workingDirectory` es un git repo y está permitido | Se adopta. |
| `workingDirectory` es un worktree (`.git` archivo) | Se adopta (mismo criterio de `statSync(<dir>/.git)`). |
| `workingDirectory` **no es git** y hay `workspacePath` | Se avisa `workingDirectory fuera de workspace` y **no** se adopta. |
| `workingDirectory` **no es git** y NO hay `workspacePath` (host de extensiones) | **No se adopta** (devuelve `""`). ⚠️ Este era el **bug corregido en #121**: antes se pasaba por alto el gate git y el panel adoptaba un directorio cualquiera. |
| `workingDirectory` es git pero el allowlist lo rechaza | `""` (UI muestra aviso). |
| Sin `input.repo` ni `workingDirectory` | `""`. |

## Relación con el bug de `invoke_canvas_action`

La issue #121 señala que el fallo de serialización de `invoke_canvas_action`/`open_canvas`
puede dejar `input.repo` vacío o corrupto. `detectRepo` es **defensivo** ante esto: trata un
`inputRepo` vacío/no autorizable como "no presente" y cae a `workingDirectory`, en lugar de
fallar o adoptar una ruta basura.

## Cómo se prueba

`node --test` ejecuta `runner/test/repo-detect.test.mjs`, que cubre la precedencia, el gate de
workspace git (incluido el caso host-de-extensiones del fix) y una comprobación de texto de que
`extension.mjs` delega en `detectRepo` en vez de re-implantar la lógica inline antigua.
