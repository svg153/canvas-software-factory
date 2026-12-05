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
| `sf.mjs advance` | transiciones de fase, round iniciado, factory done, cantidad de issues creadas | no |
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
- Slack: `xox[a-z]-...` (todas las variantes: app, bot, user, etc.)
- AWS: `AKIA` + 16 mayúsculas
- Google: `AIza` + 35 chars
- Anthropic: `sk-ant-...` (y `sk-...` genérico, que cubre claves de tipo `sk-proj-`)
- npm: `npm_...`
- JWT: tres segmentos `eyJ...` separados por puntos
- Cabecera `Bearer <token>`
- Par clave-valor genérico: `api_key=`/`access_token=`/`secret=`/`password=`/`pwd=` + valor de 12+ chars
- Bloques de clave privada PEM completos (`BEGIN ... PRIVATE KEY` hasta su `END`; un PEM
  truncado sin `END` se redacta hasta el final del mensaje)

Los patrones de token usan delimitadores con lookbehind (`(?<![A-Za-z0-9_])`) en lugar de
`\b`, de modo que un token pegado a separadores (`<ghp_...`, `token=ghp_...`) sigue
detectándose sin falsos positivos dentro de palabras (p. ej. "risk-management").

La redacción es defensa en profundidad, no una garantía absoluta: no puede prometerse que
todo stderr de terceros esté cubierto (los patrones son heurísticos). Los puntos que
reciben texto libre son la idea del usuario (redactada ANTES de truncar a 80 chars, en
`sf.mjs`) y las notas de fallo del adaptador de `sf-run`; si una credencial se filtrara
por cualquiera de esos caminos, no llegaría a events.log en claro.

**Exposición residual conocida (fuera del alcance de #119)**: `state.json` persiste las
notas del adaptador (`sf-run.mjs:101`) y el texto de las semillas de ideas (`sf.mjs`,
comando `idea`) SIN redactar. Un secret que llegue por esos caminos quedaría en disco
dentro de `state.json` (aunque no en events.log). Seguirá en un issue de seguimiento
(`deferred-feedback` en `issues-draft.json`).

## Regla para cambios futuros

Cualquier nuevo `logEvent` debe loggear solo metadatos estructurados (ids, números,
conteos, statuses). Si necesita texto libre, pasar por `redactSecrets` implícitamente
(ya lo hace `logEvent`) y documentarlo en la tabla de arriba.