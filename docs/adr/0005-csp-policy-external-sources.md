# ADR 0005 — Política CSP del canvas y fuentes externas

- **Estado**: aceptado
- **Fecha**: 2026-12-10
- **Issues**: #342 (documentación; origen: #188)
- **Referencias**:
  - `com.github.copilot/extensions/software-factory/runner/lib/http.mjs:48-55,117` (`buildCsp`)
  - `com.github.copilot/extensions/software-factory/runner/test/regressions.test.mjs:1104-1171`
  - `tools/check-external-layout.mjs` (gate de layout/manifest del plugin)

## Contexto

El canvas se sirve desde el runner local con `http.mjs`. Antes de #188 la CSP permitía
`'unsafe-inline'` en `script-src` y `frame-ancestors *`. El canvas carga recursos de
dominios externos (Tailwind CDN en prototipos de Stitch, Google Fonts), por lo que la
política debe decidir qué se permite sin abrir la superficie de inyección. La pregunta es
qué política fija el servidor y qué queda como excepción justificada.

## Decisión

1. **`default-src 'self'` y `connect-src 'self'`**: el canvas no habla con terceros en
   runtime; toda comunicación es al runner local.
2. **`script-src 'self' 'nonce-<nonce>'`** (#188): nonce por request, sin `'unsafe-inline'`
   en scripts. El nonce se regenera en cada respuesta (`http.mjs:117`) y los tests
   verifican que requests con nonce distinto producen CSP distinta
   (`regressions.test.mjs:1132-1166`).
3. **`style-src 'self' 'unsafe-inline' https://fonts.googleapis.com`**: el `'unsafe-inline'`
   de estilos se conserva con justificación escrita en el código (`http.mjs:49-51`): el
   HTML servido usa atributos `style` inline generados por el layout del canvas. Es la
   única excepción viva y está documentada en el punto de decisión, no solo en el issue.
4. **`font-src 'self' https://fonts.gstatic.com`** e **`img-src 'self' data:`**: fuentes y
   thumbnails solo de los orígenes que el canvas realmente consume; `data:` cubre avatares
   embebidos.
5. **`frame-ancestors 'self'`** (antes `*`): el canvas no puede ser embebido por otras
   páginas; verificado en `regressions.test.mjs:1171`.
6. **Fuentes externas de layout/manifest**: cualquier referencia a CDN de Tailwind o
   similares en prototipos es material de diseño, no runtime del plugin; el gate
   `tools/check-external-layout.mjs` valida la estructura espejo del plugin para que nada
   externo se cuele en el árbol versionado.

## Consecuencias

- **Positivas**: sin `'unsafe-inline'` en scripts; exfiltración por `connect-src` imposible;
  clickjacking cerrado; cada excepción viva (`style-src 'unsafe-inline'`) tiene justificación
  escrita junto al código que la motiva.
- **Negativas/aceptadas**: añadir un script inline nuevo exige firmar el request con nonce
  (fricción deliberada); los prototipos de Stitch con Tailwind CDN no funcionan servidos
  por el runner — son referencia de diseño, el canvas real usa el CSS compilado del plugin.
- Cambiar la política requiere tocar `buildCsp` y sus tests de regresión en el mismo PR.