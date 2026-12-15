# ADR 0007 — Distribución de projection packs: copia aditiva versionada, opt-in

- **Estado**: aceptado
- **Fecha**: 2026-12-12
- **Issue**: #365 (cadena de projections tras #364; relacionado con #417 —
  distribución versionada vía sf-install)
- **Referencias**:
  - `projection-packs/factory-core/pack.json` (manifiesto del pack canónico)
  - `tools/projection-pack.mjs` (instalador aditivo: plan/install/rollback)
  - `.github/projections/factory-pipeline.json`, `.github/projections/agent-topology.json`
    y `.github/projections/factory-model/extract.mjs` (componentes P0 entregados por #364)
  - `docs/projection-packs.md` (flujo documentado de instalación/actualización)
  - `docs/projections-go-no-go.md` y `tools/projections-dry-run.mjs` (#364)

## Contexto

#364 entregó la capa base de evidencia estructural (definitions repo-local,
extractor estático, harness dry-run). #365 pide reutilizar esas projections en
otros repositorios de la fábrica y un mecanismo **soportado** para entregarlas,
sin fork de `githubnext/projections` ni motor de visualización propietario.

La investigación upstream registrada en #365 (2026-12-10) confirma:

- Las definitions son ficheros JSON repo-local en `.github/projections/<id>.json`;
  el descubrimiento nativo del CLI funciona sobre esa ruta tras instalar la
  herramienta.
- **No se ha verificado** un registry remoto de packs ni instalación por URL:
  «Investigate supported external definition selection and search paths in
  pinned CLI help before inventing flags. Portable fallback is to materialize
  versioned files into target repo, then use native discovery.»
- El trust es necesario para extractors custom; no debe confundirse con
  sandboxing, y nunca lo activa este instalador.

## Decisión

**Copia aditiva de packs versionados, factory-owned y opt-in.** Se adopta el
fallback portable documentado upstream: materializar ficheros versionados en el
repo destino y dejar que el descubrimiento nativo haga el resto.

Opciones evaluadas:

1. **Ficheros repo-local únicamente (statu quo de #364)**: funciona, pero
   obliga a copiar a mano definitions y extractor en cada repo destino, sin
   checksums, versión ni registro de lo instalado. Descartado como mecanismo de
   distribución (sigue siendo el estado de un repo que no instala nada).
2. **Ruta de definitions externa / registry remoto**: no verificable en el CLI
   pinneado (0.4.0); inventar flags o search paths contradice la evidencia
   upstream. Descartado hasta que el CLI documente soporte; si aparece, esta
   ADR se revisa.
3. **Copia aditiva versionada (adoptada)**: manifiesto `projection-pack/v1` en
   `projection-packs/<pack-id>/pack.json` con packId, versión semver, CLI
   compatible, IDs de projections, rutas destino + sha256, perfil, clase de
   trust, procedencia y licencia. El instalador `tools/projection-pack.mjs`:
   - valida el manifiesto fail-closed (traversal, rutas absolutas, symlinks,
     checksums, duplicados, tamaño ≤1 MB);
   - es **aditivo**: nunca sobrescribe ficheros existentes; un fichero del
     usuario que difiere se reporta como conflicto y se deja intacto;
   - es **idempotente** (reinstalar contenido idéntico es no-op);
   - escribe un **marcador de versión** (`.github/projections/.projection-pack.json`)
     con checksums por fichero, habilitando `rollback` explícito que solo borra
     ficheros del pack no modificados por el usuario;
   - escribe atómicamente (tmp+rename) y revierte lo creado en caso de fallo;
   - es **offline y sin ejecución**: nunca ejecuta contenido del pack ni del
     repo destino, nunca importa código, nunca toca la red ni habilita trust.

### Herramienta vs pack

Instalar el CLI de Projections (herramienta, decisión del usuario/repo destino,
con su pin de versión) es independiente de instalar un pack (contenido:
definitions + extractors factory-owned). El pack declara `compatibleCli`; la
verificación del CLI pinneado la hace el harness de #364, no el instalador.

### Reutilizar sf-install vs instalador propio

`tools/sf-install.mjs` es el instalador del plugin canvas; un pack de
projections es contenido opcional y ortogonal. Se mantiene un instalador propio
y mínimo (#365), y la posible integración/opción de empaquetado vía sf-install
queda registrada en #417 como extensión futura, sin bloquear este contrato.

## Consecuencias

- Positivo: distribución reproducible y offline de las dos projections P0
  (`factory-pipeline`, `agent-topology`) a cualquier repo; colisiones,
  reinstalación, ficheros de usuario modificados, packs maliciosos y rollback
  cubiertos por tests (`runner/test/issue-365.test.mjs`); el factory core sigue
  sin dependencias y el pack es opcional.
- Negativo/limitado: los checksums se calculan sobre bytes LF del working tree
  (`.gitattributes` fija `eol=lf`, estable entre clones); un pack de terceros
  debe seguir el mismo esquema `projection-pack/v1` y pasará la misma validación
  fail-closed; la validación en un segundo repo real (pilot externo) y el
  `projections enforce` nativo quedan como seguimientos explícitos (#365,
  sección «Extensiones futuras» de `docs/projection-packs.md`).

## Actualización (#417)

La extensión registrada como futura se implementó: `tools/sf-install.mjs`
distribuye el pack sobre el mismo contrato `projection-pack/v1`
(`--repo DIR` + `--projection-pack` / `--projection-pack-rollback`, opcional
`--pack-dir`, dry-run aditivo sin escrituras), y el instalador del pack añadió
`update` in situ (reemplaza ficheros del pack no modificados por el usuario;
conflictos y ficheros eliminados del pack se conservan). El manifiesto
`factory-core` sube a 0.2.0 con superficies declarativas opcionales:
`projections[].renderer` (fallback nativo `graph`; renderer custom solo es
metadato, nunca código), `rules[]` pinnadas por checksum en `files[]`,
`portable: true` y `coverage: "declared-only"`. Sigue vigente la decisión de
esta ADR (copia aditiva versionada): sin registry remoto, sin descargar ni
ejecutar contenido, sin fork upstream y sin otorgar trust.

## Actualización (Projections v0.5.0 — layout por carpeta, #453)

FASE A del plan de #453 migró el lado factory al layout por carpeta de
Projections 0.5.0: las definitions viven ahora en
`.github/projections/<id>/projection.json` (con `rules.yaml` junto a la
definition) y las rutas `source` del manifiesto `factory-core` se actualizaron a
esas rutas. El contrato del pack no cambia: los `target` instalados siguen
planos (`.github/projections/<id>.json`), los sha256 son idénticos (la migración
fue renames sin cambios de bytes), `compatibleCli` sigue siendo
`projections 0.4.0` y la versión del pack 0.2.0. Las referencias a
`.github/projections/factory-pipeline.json` y `.github/projections/agent-topology.json`
en la sección Referencias describen el estado histórico de #364; el estado
vigente del pack está en `docs/projection-packs.md`.
