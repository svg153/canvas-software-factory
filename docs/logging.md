# Logging — qué se escribe en events.log (#119)

`events.log` vive en `<repo>/.software-factory/events.log` y es el registro append-only
de la máquina de fases. **Toda escritura pasa por un único embudo**: `logEvent()` en
`com.github.copilot/extensions/software-factory/runner/lib/state.mjs`, que aplica
`redactSecrets()` antes de appendear.

## Qué se loggea

Todas las llamadas a `logEvent` (fuente: `runner/sf.mjs`, `runner/sf-run.mjs`):

| Origen                   | Contenido                                                                                           | Texto libre?         |
| ------------------------ | --------------------------------------------------------------------------------------------------- | -------------------- |
| `sf.mjs init`            | repo, project, rounds                                                                               | no (flags validados) |
| `sf.mjs idea`            | id de semilla, round, texto de la idea truncado a 80 chars                                          | **sí**               |
| `sf.mjs intake`          | conteos de issues/PRs/items del Project                                                             | no                   |
| `sf.mjs next`            | transiciones de fase, avance de round, tasks generadas, issues bloqueadas por dependencia (números) | no                   |
| `sf.mjs complete`        | id de task y status (`done`/`failed`)                                                               | no                   |
| `sf.mjs pr`              | número de PR, id de task, round                                                                     | no                   |
| `sf.mjs status`          | nuevo status (`running`/`paused`/`done`)                                                            | no                   |
| `sf.mjs advance`         | transiciones de fase, round iniciado, factory done, cantidad de issues creadas                      | no                   |
| `sf.mjs issues` (manual) | cantidad de issues creadas                                                                          | no                   |
| `sf-run.mjs`             | notas de fallo del adaptador (`adapter error: ...`)                                                 | **sí**               |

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
`runner/test/logging-redaction.test.mjs`, el test #190 de
`runner/test/regressions.test.mjs`, la matriz de 8 formatos de
`runner/test/secret-funnel.test.mjs` y la matriz de regresión de 31 casos de
`runner/test/credential-leak.test.mjs` —#225) sustituye por `[REDACTED]` los patrones:

- GitHub: `ghp_/gho_/ghu_/ghs_/ghr_` + 36 chars; fine-grained `github_pat_..._...`
- Slack: `xox[a-z]-...` (todas las variantes: app, bot, user, etc.); app-level `xapp-...` (#225)
- AWS: `AKIA` + 16 mayúsculas
- Google: `AIza` + 35 chars
- Anthropic: `sk-ant-...` (y `sk-...` genérico, que cubre claves de tipo `sk-proj-`)
- npm: `npm_...`
- Prefijos de proveedor (#225): Stripe `sk_live_/sk_test_/rk_live_/rk_test_/pk_*`,
  GitLab PAT `glpat-...`, HuggingFace `hf_...`, PyPI `pypi-...`, Linear `lin_api_...`,
  SendGrid `SG....`, HashiCorp Vault `hvs....` (longitudes mínimas por formato oficial)
- Azure SAS (#225): firma en query string `sig=...` (≥16 chars de `[A-Za-z0-9%+/]`)
- Cabecera `Authorization: Basic <b64>` (#225; conserva el nombre del header:
  `Authorization: Basic [REDACTED]`)
- Credenciales en DSN/URLs de conexión (#225): `scheme://user:password@host`
  (postgres/mysql/redis/`DATABASE_URL`…). El lookbehind conserva el scheme y el host
  sobrevive; el par `user:password@` se sustituye. Password mínimo 4 chars; user
  vacío permitido (`redis://:token@host`). Las URLs sin credenciales no casan.
- JWT: tres segmentos `eyJ...` separados por puntos
- Cabecera `Bearer <token>` (se sustituye el match completo, incluida la palabra `Bearer`)
- Pares clave=valor con prefijo/sufijo (#190): ver sección propia abajo
- Par clave-valor genérico: `api_key=`/`access_token=`/`secret=`/`password=`/`pwd=` + valor de 12+ chars
- Bloques de clave privada PEM completos (`BEGIN ... PRIVATE KEY` hasta su `END`; un PEM
  truncado sin `END` se redacta hasta el final del mensaje)
- Blobs base64 largos (#190, heurística): ver sección propia abajo

Los patrones de token usan delimitadores con lookbehind (`(?<![A-Za-z0-9_])`) en lugar de
`\b`, de modo que un token pegado a separadores (`<ghp_...`, `token=ghp_...`) sigue
detectándose sin falsos positivos dentro de palabras (p. ej. "risk-management").

La redacción es defensa en profundidad, no una garantía absoluta: no puede prometerse que
todo stderr de terceros esté cubierto (los patrones son heurísticos). Los puntos que
reciben texto libre son la idea del usuario (redactada ANTES de truncar a 80 chars, en
`sf.mjs`) y las notas de fallo del adaptador de `sf-run`; si una credencial se filtrara
por cualquiera de esos caminos, no llegaría a events.log en claro.

## Embudo de state.json (#209)

Además de events.log, `state.json` tiene su propio embudo forzado: `writeStateUnlocked()`
llama a `redactStateSecrets()`, que hace un deep-clone del estado (vía JSON, para no
mutar el objeto en memoria del caller) y aplica `redactSecrets()` a **toda cadena**,
incluidas las claves de objeto. Todos los writers de `state.json` (`saveState`,
`updateState`, `addNote`, `sync_project`, notas del adaptador) pasan por ahí, de modo que
ningún campo de **texto libre de `state.json`** puede persistir un secreto en claro. El
objeto devuelto por `writeStateUnlocked` es la copia redactada: el broadcast/SSE de
`service.mjs` muestra lo mismo que queda en disco.

> **Alcance**: la frase anterior aplica SOLO a `state.json`. Las salidas a disco que el
> runner escribe con texto libre del round son `state.json`, `events.log` y los work
> orders `pending/*.md` (ver sección siguiente). Los informes `results/*.md`, `plan.md` e
> `issues-draft.json` los escribe directamente el proceso del agente, no el runner, y **no**
> pasan por `redactSecrets` (ver «Superficie controlada por el agente»).

## Embudo de work orders y superficie del agente (#220)

`writeWorkOrder()` (`state.mjs`) genera el prompt de cada tarea —que incorpora texto
libre inyectado del round: cuerpos de issues/PR, hallazgos del review— y lo persiste en
`pending/<task-id>.md`. Desde #220 ese contenido pasa por `redactSecrets()` antes del
`atomicWrite`, igual que `state.json` y `events.log`, de modo que una credencial que
viajara en el cuerpo de una issue no queda en claro en el work order. Test:
`runner/test/credential-leak.test.mjs` (caso work order).

> **Límites del embudo de work orders (trade-off aceptado):** los patrones de
> `redactSecrets` se diseñaron para **líneas de log cortas**; aplicados a un documento de
> instrucciones completo pueden alterar texto legítimo. Dos casos concretos:
>
> - **PEM truncado sin `END`**: el patrón PEM tiene la alternativa `$` (redacta hasta el
>   final del mensaje) y consumiría todo el contenido posterior del work order. Requiere un
>   cuerpo de issue inyectado que empiece un bloque `-----BEGIN … PRIVATE KEY-----` sin
>   cerrarlo —poco frecuente, y el trabajo con private keys es sensible por diseño.
> - **Rutas de fichero largas** (`≥64` chars de `[A-Za-z0-9+/]` con `/`, sin `.` ni `-`): el
>   patrón base64 de #225 puede redactar parte de una ruta profunda (ver «Base64: heurística
>   y límite de detección»). Las rutas Windows (con `\` y `.`) y la mayoría de las Unix (con
>   `.`/`-`) no casan.
>
> Se prefiere este falso positivo (instrucción alterada, visible) a dejar un secreto en claro
> en un fichero versionado. No se relajan los patrones para esta superficie: hacerlo
> reintroduciría los huecos que cerraron #190/#210/#225.

**Superficie controlada por el agente (límite deliberado):** `results/*.md` (informes de
`complete`), `plan.md` e `issues-draft.json` los escribe el propio agente (subproceso del
harness) con `writeFile`, no el runner; el runner no los reescribe ni los reenvía. Por eso
NO están bajo el embudo de `redactSecrets`. La mitigación es contextual: el work order
instruye al agente de no emitir credenciales, y la issue #220 se limita a la superficie que
el runner sí controla. Si en el futuro el runner copiara o reescribiera alguno de esos
ficheros, debería pasarlos por `redactSecrets`.

## Pares clave=valor (#190)

Regla: una clave que contiene un **término de secreto** — `password`, `passwd`,
`pwd`, `secret`, `token`, `api_key`/`apikey`/`api-key`, `access_key`,
`private_key`, `client_secret`, `credential` — que debe iniciar el match
(después de un lookbehind negativo `(?<![A-Za-z0-9])`, que exige que el término no
va pegado a un alfanumérico; `.` y `_` sí lo permiten), seguida de `=` o `:` en la
misma línea. Case-insensitive.

> **Nota**: se eliminó el prefijo libre anterior (`[A-Za-z0-9_-]*`) que permitía
> matchear subcadenas como `pass` dentro de `bypass` (ver #210). El término de
> secreto debe iniciar el match: claves donde el término sigue a `_` o `-`
> (`db_secret=`, `x_password=`) sí se detectan porque el lookbehind solo excluye
> alfanuméricos; las que lo contienen a mitad de palabra (`bypass=...`) quedan intactas.

> **Límite conocido (#210)**: una clave **sin separador** donde el término va pegado
> a un alfanumérico (`mysecret=`, `refreshtoken=`) ya no se detecta, porque el término
> debe iniciar el match. Usa `_`/`-` como separador (`db_secret=`, `api-key=`) o uno de
> los términos compuestos de la lista (`client_secret=`, `private_key=`).
> **Fix #225**: las claves pegadas que contienen un término compuesto de la lista sí se
> detectan —`apisecret=`/`api_secret=` (alternancia `api[-_]?secret`)— y el patrón
> acepta una comilla de cierre opcional tras la clave, de modo que el JSON
> `{"password": "…"` ahora casa (antes la comilla bloqueaba el match).

El valor se redacta si:

1. va entre comillas (`"…"` o `'…'`) — **siempre**, cualquier longitud; o
2. va sin comillas y tiene **≥6 caracteres** (el umbral evita falsos positivos con
   valores cortos inocentes como `password: no`).

El separador y su espaciado se conservan (`x_password=[REDACTED]`,
`db_secret: [REDACTED]`). El texto multilínea se procesa línea a línea: cada par
kv se redacta de forma independiente.

```text
config:
  x_password=Sup3rSecret!      →   x_password=[REDACTED]
  db_secret: hunter2token      →   db_secret: [REDACTED]
  api_key=abc123def456         →   api_key=[REDACTED]
  password: no                 →   password: no   (valor corto, no se toca)
```

Se excluyeron deliberadamente términos ambiguos como `auth` a secas: evitarían
falsos positivos con `author`, `authority`, etc.

## Base64: heurística y límite de detección (#190)

`redactSecrets` **no decodifica** base64 (decodificar contenido arbitrario de logs
tiene coste y riesgo de falsos positivos). La detección es heurística por
longitud + charset:

- Se redacta un blob de **≥64 caracteres** de `[A-Za-z0-9+/]` (con padding `=`
  opcional) que contiene al menos un carácter `+` o `=`. Esta exigencia es lo que
  lo distingue de un **hash hex** (p. ej. SHA-256 de 64 caracteres) y de URLs largas
  sin esos caracteres (ver #210), que quedan intactos.
- **Complemento #225**: un blob de ≥64 caracteres cuyo único carácter distintivo es
  `/` (sin `+` ni `=`) también se redacta. Este patrón complementario exige `/`
  dentro del blob, ningún `+`/`=` delante (esos los cubre el patrón anterior) y
  excluye el contexto URL en el borde izquierdo (precedido de `.`, `:` o `/`:
  scheme, host o continuación de path) para no reintroducir el falso positivo de
  URLs largas que motivó el narrowing de #210.

**Límite conocido**: un secreto codificado en base64 que mida menos de 64
caracteres, o que no contenga ninguno de `+`, `=` ni `/`, **no se
detecta**. Es un trade-off deliberado: bajar el umbral o relajar el charset
empezaría a redactar hashes, SHAs de git y datos codificados legítimos.
Consecuencia aceptada del complemento #225: un path largo con ≥64 chars de
`[A-Za-z0-9+/]` (sin `.` ni `-`) y al menos un `/` también se redacta.

La detección funciona también justo después de `=` sin espacio (forma común
`KEY=<blob>`, p. ej. dumps de `.env`): el borde izquierdo excluye
`[A-Za-z0-9+/]` —para no empezar a mitad de un blob— pero no excluye `=`, así
que `cert=<blob64>` se redacta mientras un hash hex tras `=` (`sha256=<64 hex>`)
queda intacto.

**Límite de delimitadores**: un valor kv sin comillas solo se redacta hasta el
primer delimitador (espacio, coma, punto y coma o comilla); el resto de la
línea queda intacto.

## Otros límites conocidos

- ~~Claves JSON entre comillas (`{"password": "…"`): el patrón kv exige una clave
  sin comillas~~ — **resuelto en #225**: la clave admite una comilla de cierre
  opcional (`["']?` tras `[A-Za-z0-9_-]*`), así que `{"password": "…"` sí matchea
  como kv. Los valores con formato de token conocido (`sk-…`, `ghp_…`) ya quedaban
  redactados por los patrones específicos.
- Block scalars de YAML (`apiSecret: |` con el valor indentado en las líneas
  siguientes): **hueco justificado (#225)** — el patrón kv exige un valor inline;
  el `|` seguido de `\n` no matchea y el bloque indentado no lleva clave. Se
  documenta como limitación aceptada; un escáner de bloque completo sería un
  patrón nuevo con riesgo de falsos positivos.
- DSN con password de menos de 4 caracteres: no se redacta (#225, mínimo deliberado
  para evitar falsos positivos con `scheme://user:ab@host` tipo rutas o params).
- Valores kv cortos sin comillas (<6 chars) no se redactan (falsos positivos).
- Valores kv sin comillas con espacios, comas, punto y coma o comillas: solo se
  redacta la porción hasta el primer delimitador (ver «Límite de delimitadores»).
- Secretos en binarios, URLs con querystring exótico o formatos no listados
  arriba no están cubiertos.
- ~~**Exposición residual en `state.json`**~~ — **resuelto en #209**: ya no existe.
  Todas las escrituras a `state.json` pasan por el embudo `redactStateSecrets()` en
  `writeStateUnlocked()` (`runner/lib/state.mjs`), que recorre **todas** las cadenas
  del estado —valores Y claves, sin importar la forma (string, array u objeto
  anidado)— y aplica `redactSecrets()` antes de serializar. Cubre así las notas del
  adaptador (`sf-run.mjs`), el texto de las semillas (`sf.mjs idea`), `inventory.notes`,
  los errores de `issue_failures[*].error`, títulos de tasks/issues y las claves de
  `issue_failures` (indexadas por título). Los writers (`addNote` en `gh.mjs`,
  `sync_project` en `service.mjs`) no necesitan redactar por su cuenta. La redacción
  explícita de la semilla en `sf.mjs idea` sigue siendo necesaria: redacta ANTES de
  truncar a 80 chars. Test: `runner/test/secret-funnel.test.mjs` (matriz de 8
  formatos en events.log y state.json).
- ~~**Exposición residual fuera de `state.json`/`events.log`**~~ — **parcialmente
  resuelto en #220**: el runner redacta ahora también los work orders `pending/*.md`
  (`writeWorkOrder` → `redactSecrets`). Quedan **sin redactar por el runner** las salidas
  que escribe directamente el proceso del agente (`results/*.md`, `plan.md`,
  `issues-draft.json`): el runner no las genera ni las reenvía, así que su mitigación es
  contextual (la orden instruye al agente a no emitir credenciales). Ver «Superficie
  controlada por el agente» arriba. Test: `runner/test/credential-leak.test.mjs`.

## Regla para cambios futuros

Cualquier nuevo `logEvent` debe loggear solo metadatos estructurados (ids, números,
conteos, statuses). Si necesita texto libre, pasar por `redactSecrets` implícitamente
(ya lo hace `logEvent`) y documentarlo en la tabla de arriba. Cualquier nuevo campo que
se escriba en `state.json` no requiere redacción manual: el embudo de `writeStateUnlocked`
ya cubre todas las cadenas (#209).

Si aparece un formato de secreto nuevo y de alta confianza, añádelo a `SECRET_PATTERNS`
en `runner/lib/state.mjs` con su test de regresión en
`runner/test/regressions.test.mjs`; tras tocar los patrones, ejecuta la suite
(`node --test runner/test/` desde `com.github.copilot/extensions/software-factory`) y
comprueba que los tests de falsos positivos de #189/#190 siguen verdes.

## Permisos de los ficheros escritos (#223)

Toda escritura atómica del estado (`state.json`, `pending/*.md` y el work order vía
`writeWorkOrder`) pasa por `atomicWrite()` en `runner/lib/state.mjs`, y el lock
(`state.json.lock`) y `events.log` se crean con `mode: 0o600`: sin permisos de grupo ni
otros para el usuario que los escribe. El temporal `${file}.${pid}.${rand}.tmp` se crea ya
en 0600 y se refuerza con `chmod` explícito (el modo de `writeFile` se enmascara con el
umask, pero 0600 no tiene bits de grupo/otros que ese pueda recortar). `rename` conserva
el modo, así que el fichero definitivo queda en 0600.

`atomicWrite()` también llama a `cleanupStaleTmp()` sobre el directorio de destino, y
`withStateLock()` la invoca sobre el directorio `.software-factory/` al abrir el estado.
Esto barre los `.tmp` huérfanos que un crash entre `writeFile` y `rename` podía dejar con
contenido pre-rename (en `prompt_file`, potencialmente sin redactar). La limpieza es
conservadora: **nunca borra** un `.tmp` cuyo `pid` embebido está vivo **y** es reciente
(escritura en curso, la ventana `writeFile → rename` es de milisegundos) ni el del propio
proceso; un `.tmp` cuyo `pid` ya no existe se elimina de inmediato, y uno con pid vivo pero
demasiado viejo (pid reciclado por otro proceso) o sin `pid` reconocible y viejo, se borra
pasado el umbral (`maxAgeMs`, por defecto 60 s).

`events.log` es append-only, así que además del `mode: 0o600` de creación se le aplica un
`chmod(0o600)` en cada `logEvent` para cubrir logs preexistentes creados con el umask antes
de este fix.

**Límite en Windows:** los bits de modo POSIX no son vinculantes en NTFS — los permisos
los define el ACL del fichero y `chmod` solo puede marcar/desmarcar el atributo de
solo-lectura, no restringir el acceso a un usuario concreto. Por eso en Windows el `0o600`
es una cortesía, no una garantía de aislamiento; la protección real del ACL depende de la
configuración del directorio (herencia de permisos) y del usuario que ejecuta el runner.
En POSIX (Linux/macOS) el endurecimiento sí es efectivo. La limpieza de `.tmp` huérfanos
funciona igual en ambas plataformas.
