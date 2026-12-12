# ADR 0003 — CSP de la app desktop y fuentes self-hosted

- **Estado**: aceptado
- **Fecha**: 2026-12-10
- **Issues**: #375 (relacionado con #188, CSP del canvas web; #146, redesign MD3 que introdujo Google Fonts); #385 (corrección del mecanismo de nonces de Tauri)

## Contexto

Dos huecos de seguridad en la superficie de red de la app:

1. `desktop/src-tauri/tauri.conf.json` declaraba `"security": { "csp": null }`: la ventana
   Tauri no inyectaba ninguna Content-Security-Policy en las páginas servidas por el
   protocolo `tauri:` (p. ej. `frontendDist`).
2. `index.html` del canvas cargaba las fuentes desde `fonts.googleapis.com` /
   `fonts.gstatic.com` (introducido por #146), y la CSP del canvas
   (`runner/lib/http.mjs`, #188) admitía esos orígenes en `style-src`/`font-src`. El canvas
   —que gestiona un repositorio git local— hacía peticiones a la red externa en cada carga.

## Decisión

### 1. Fuentes self-hosted (sustituye la excepción de Google Fonts)

Se descargan los binarios `woff2` de Google Fonts y se sirven desde el propio runner:

- `com.github.copilot/extensions/software-factory/assets/fonts/`:
  `outfit-var.woff2`, `geist-var.woff2`, `geist-mono-var.woff2` (fuentes variables: un solo
  archivo cubre todos los pesos pedidos) y `material-symbols-outlined-100-700.woff2`.
- `fonts.css` con los `@font-face` locales, servido en `/fonts.css`.
- Rutas nuevas en `http.mjs`: `/fonts.css` y `/assets/fonts/<nombre>.woff2`, con regex
  anclada (`^/assets/fonts/[a-z0-9-]+\.woff2$`) — mismo criterio de mínimo privilegio que
  las rutas fijas existentes; no hay path traversal ni listado de directorio.

Licencias (ver `fonts.css`): Outfit, Geist y Geist Mono bajo SIL OFL 1.1; Material Symbols
bajo Apache 2.0. Self-hosting es uso permitido por ambas licencias.

### 2. CSP del canvas (`http.mjs`)

```
default-src 'self'; script-src 'self' 'nonce-<nonce>'; style-src 'self' 'unsafe-inline';
font-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'self'
```

Igual que #188, salvo que desaparecen `https://fonts.googleapis.com` (style-src) y
`https://fonts.gstatic.com` (font-src): ya no hay ninguna petición externa.
`style-src 'unsafe-inline'` se mantiene por la razón documentada en #188: `index.html`
aún usa dos atributos inline `style=""` (moverlos a `styles.css` es trabajo aparte).

### 3. CSP de la app desktop (`tauri.conf.json`)

```
default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline';
img-src 'self' data:; font-src 'self'; connect-src 'self' ipc: http://ipc.localhost;
object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'
```

Justificación directiva a directiva:

| Directiva                                      | Razón                                                                                                                                                                                                                                               |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `default-src 'self'`                           | Base estricta: todo lo no listado cae a mismo origen.                                                                                                                                                                                               |
| `script-src 'self'`                            | Sin `'unsafe-inline'` en scripts. Los nonces de Tauri no necesitan placeholder en la CSP del usuario: Tauri los genera y los añade a la CSP servida por sí solo (ver «Mecanismo de nonces» más abajo). `dist/index.html` hoy no tiene scripts; la directiva queda defensiva. |
| `style-src 'self' 'unsafe-inline'`             | `'unsafe-inline'` conservado de forma deliberada: si el HTML del canvas se empaqueta como asset Tauri, sus atributos `style=""` (documentados en #188) seguirían funcionando. No hay scripts inline permitidos, así que el riesgo es solo estético. |
| `img-src 'self' data:`                         | El favicon del canvas es un SVG `data:` inline.                                                                                                                                                                                                     |
| `font-src 'self'`                              | Fuentes self-hosted (sección 1).                                                                                                                                                                                                                    |
| `connect-src 'self' ipc: http://ipc.localhost` | `ipc:`/`http://ipc.localhost` son los esquemas del bridge IPC de Tauri v2 (plantilla oficial de Tauri); cualquier otro `connect` queda bloqueado.                                                                                                   |
| `object-src 'none'`                            | Sin plugins (flash/java applets).                                                                                                                                                                                                                   |
| `base-uri 'self'`                              | Evita `<base>` inyectado que reescriba URLs relativas.                                                                                                                                                                                              |
| `form-action 'self'`                           | Sin envíos de formularios a terceros.                                                                                                                                                                                                               |
| `frame-ancestors 'none'`                       | La ventana desktop no debe poder incrustarse en ningún frame.                                                                                                                                                                                       |

Nota: Tauri solo inyecta esta CSP en las páginas servidas por su protocolo
(`tauri:`/`tauri.localhost`). La ventana carga `http://127.0.0.1:4317` (sidecar canvas),
cuya CSP real la emite `http.mjs` (sección 2). La CSP de Tauri cubre el shell servido por
el protocolo y queda como defensa para `frontendDist` y futuros assets empaquetados.

**Mecanismo de nonces de Tauri v2 (verificado en #385)**: la redacción original de este ADR
afirmaba que un placeholder `{{csp-nonce}}` lo rellena Tauri por página en runtime. El
placeholder no existe en Tauri (búsqueda de `csp-nonce` en `tauri-apps/tauri`: 0
resultados). El mecanismo real es híbrido build-time + runtime y **no requiere ningún
placeholder** en la CSP del usuario:

- **Build-time** (`tauri-codegen`): al compilar, Tauri hashea los scripts/estilos embebidos
  y añade a los HTML empaquetados los tokens `__TAURI_SCRIPT_NONCE__` /
  `__TAURI_STYLE_NONCE__` (`crates/tauri-utils/src/assets.rs` y
  `crates/tauri-utils/src/html2.rs`, `inject_nonce_token`).
- **Runtime** (por cada asset HTML servido por el protocolo `tauri:`): `set_csp` /
  `replace_csp_nonce` (`crates/tauri/src/manager/mod.rs`) sustituye esos tokens por un nonce
  aleatorio (`getrandom::u64`) en el HTML y añade la fuente `'nonce-<aleatorio>'` a
  `script-src`/`style-src` de la CSP servida (header en Windows/macOS, `<meta>` en Linux).

Fuentes: documentación oficial de CSP de Tauri v2
(<https://v2.tauri.app/security/csp/> — «At compile time, Tauri appends its nonces and
hashes to the relevant CSP attributes automatically to bundled code and assets») y el
código citado de `tauri-apps/tauri`.

Consecuencia para este repo: `{{csp-nonce}}` era un literal inerte (peor caso: una fuente
nonce inválida en la CSP del shell `tauri:`; la ventana real carga `http://127.0.0.1:4317`,
cuya CSP la emite `http.mjs`). Se ha eliminado de `tauri.conf.json`: la CSP que Tauri sirve
añade los nonces reales por sí sola.

## Consecuencias

- El canvas carga 100% offline: cero peticiones a `fonts.googleapis.com`/`fonts.gstatic.com`.
- Tests: `regressions.test.mjs` verifica que la CSP del canvas no admite esos orígenes, que
  `index.html` real no linkea Google Fonts y que las rutas de fuentes sirven/rechazan
  correctamente; `desktop/test/desktop.test.mjs` verifica la CSP de `tauri.conf.json`.
- Peso del repo: ~4,1 MB (Material Symbols es una fuente variable completa; los subsets por
  unicode-range de Google se descartaron para no partir el binario en ~100 fragmentos).
