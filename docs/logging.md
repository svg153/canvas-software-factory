# Logging — qué se escribe en events.log (#119)

`events.log` vive en `<repo>/.software-factory/events.log` y es el registro append-only
de la máquina de fases. **Toda escritura pasa por un único embudo**: `logEvent()` en
`com.github.copilot/extensions/software-factory/runner/lib/state.mjs`, que aplica
`redactSecrets()` antes de appendear.

## Qué se loggea

Todas las llamadas a `logEvent` (fuente: `runner/sf.mjs`, `runner/sf-run.mjs`):

| Origen | Contenido | Texto libre? |
|---|---|---|
| `sf.mjs init` | repo, project, rounds | no (flags validados) |
| `sf.mjs idea` | id de semilla, round, texto de la idea truncado a 80 chars | **sí** |
| `sf.mjs intake` | conteos de issues/PRs/items del Project | no |
| `sf.mjs next` | transiciones de fase, avance de round, tasks generadas, issues bloqueadas por dependencia (números) | no |
| `sf.mjs complete` | id de task y status (`done`/`failed`) | no |
| `sf.mjs pr` | número de PR, id de task, round | no |
| `sf.mjs status` | nuevo status (`running`/`paused`/`done`) | no |
| `sf.mjs issues` (manual) | cantidad de issues creadas | no |
| `sf-run.mjs` | notas de fallo del adaptador (`adapter error: ...`) | **sí** |

## Qué NO se loggea

- **Tokens ni credenciales**: el runner nunca los maneja. `gh.mjs` invoca el `gh` CLI vía
  `execFile` sin inyectar variables de entorno: la autenticación la gestiona el propio
  `gh` (keyring / `GH_TOKEN` de su entorno) y nunca se registra.
- `gh.mjs` y `service.mjs` **no escriben en events.log** (verificado por búsqueda de
  `logEvent`/`events.log` en ambos módulos); `service.mjs` solo broadcastea `state.json`
  por SSE a los suscriptores del canvas.
- Stdout/stderr de `gh` no se copian a events.log; los errores solo se clasifican
  (transitorio vs determinista) y se guardan en `state.issue_failures`, no en el log.

## Redacción de secretos

`redactSecrets()` (exportado por `state.mjs`, cubierto por
`runner/test/logging-redaction.test.mjs`) sustituye por `[REDACTED]` los patrones:

- GitHub: `ghp_/gho_/ghu_/ghs_/ghr_` + 36 chars; fine-grained `github_pat_..._...`
- Slack: `xox[baprs]-...`
- AWS: `AKIA` + 16 mayúsculas
- Google: `AIza` + 35 chars
- Cabecera `Bearer <token>`
- Bloques de clave privada PEM (`BEGIN ... PRIVATE KEY`)

La redacción es defensa en profundidad: los únicos puntos que reciben texto libre son
la idea del usuario (truncada) y las notas de fallo del adaptador de `sf-run`; ningún
código del runner genera tokens, pero si una credencial se filtrara por cualquiera de
esos dos caminos, no llegaría a disco en claro.

## Regla para cambios futuros

Cualquier nuevo `logEvent` debe loggear solo metadatos estructurados (ids, números,
conteos, statuses). Si necesita texto libre, pasar por `redactSecrets` implícitamente
(ya lo hace `logEvent`) y documentarlo en la tabla de arriba.