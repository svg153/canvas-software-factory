# Projection packs — distribución opt-in de projections factory-owned (#365)

Este documento describe el pack `factory-core`, su instalación/actualización/rollback
y cómo un tercero puede autor y suministrar su propio pack. La política de versiones
soportadas del CLI y la evaluación del pack folder-layout para v0.6.0 están en
[`docs/projections-version-policy.md`](projections-version-policy.md); la decisión de diseño está
en [`docs/adr/0007-projection-pack-distribution.md`](adr/0007-projection-pack-distribution.md);
la capa base de evidencia (definitions, extractor estático, harness dry-run) vino con
#364 (`docs/projections-pilot.md`, `docs/projections-go-no-go.md`).

## Qué contiene el pack

`projection-packs/factory-core/pack.json` (esquema `projection-pack/v1`) declara:

| Campo                    | Significado                                                                                                                                        |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packId` / `version`     | Identificador del pack y versión semver pinneada                                                                                                   |
| `compatibleCli`          | CLI de Projections verificado (actualmente `projections 0.4.0`)                                                                                    |
| `profiles`               | Perfiles de aplicación; solo se aplican perfiles relevantes al repo                                                                                |
| `trustClass`             | Clase de trust del contenido (`trusted-definition`: definitions y extractors factory-owned, revisados)                                             |
| `provenance` / `license` | Repositorio de origen y licencia                                                                                                                   |
| `projections`            | IDs de projections y ruta de su definition                                                                                                         |
| `files[]`                | `target` (ruta en `.github/projections/`), `source` (ruta en el repo factory) y `sha256` sobre bytes LF                                            |
| `portable` / `coverage`  | Declaraciones opcionales (#417): el pack es portable entre repos y su cobertura es `declared-only` (solo modela lo declarado, sin inferir runtime) |
| `projections[].renderer` | Renderer opcional por projection (#417); la ausencia —o `graph`— es el fallback nativo integrado. Es metadato declarativo, nunca código            |
| `rules`                  | Reglas declaradas opcionales (#417); cada `file` debe vivir bajo `.github/projections/` y estar pinnado por checksum en `files[]`                  |

El pack shipped (`factory-core@0.2.0`) entrega las dos projections P0:

- **factory-pipeline**: orden de fases declarado (`state.mjs` → `PHASES`), con IDs
  estables `phase:<name>` y relaciones `declared-order`. Observa la estructura
  declarada, no transiciones ni gates en runtime.
- **agent-topology**: registro de harnesses declarado (`harnesses.mjs` → `HARNESSES`),
  con IDs estables `harness:<id>` y capability `headless`/`executable`. No pretende
  inferir permisos efectivos en runtime.

Ambas usan el extractor estático compartido `.github/projections/factory-model/extract.mjs`
(parsea el source como texto/datos: nunca lo importa ni ejecuta), renderer
`graph/v0` integrado (fallback nativo; renderer custom opcional y solo
declarativo) y `execution.determinism: pure`. Desde 0.2.0 el pack también
incluye `factory-pipeline.rules.yaml` (regla advisory `implement-requires-declared-review`),
declarada en `rules[]` y pinnada por checksum en `files[]` (4 ficheros en total).

Desde la migración FASE A de #453 (layout por carpeta de Projections v0.5.0) los
`source` del pack apuntan al lado factory a `.github/projections/<id>/projection.json`
y `.github/projections/factory-pipeline/rules.yaml`, mientras los `target` instalados
siguen siendo planos (`.github/projections/<id>.json`, `factory-pipeline.rules.yaml`)
para que los repos destino sigan siendo legibles por el CLI que declara `compatibleCli`.
Los sha256 no cambiaron: la migración fue un rename sin cambios de bytes.

## Instalación, actualización y rollback

El instalador es `tools/projection-pack.mjs`: determinista, offline, sin ejecutar
contenido del pack ni del repo destino, sin red y sin habilitar trust. Instalar la
herramienta (CLI de Projections, pinneado por el usuario/repo destino) es
independiente de instalar el pack.

```sh
# Ver el plan aditivo (qué se instalaría, qué colisiona) sin escribir nada
node tools/projection-pack.mjs plan --target /ruta/al/repo-destino

# Instalar (atómico, aditivo, idempotente; JSON con --json)
node tools/projection-pack.mjs install --target /ruta/al/repo-destino

# Actualizar in situ a una nueva versión del pack: reemplaza los ficheros del
# pack que el usuario NO ha modificado; los conflictos y los ficheros eliminados
# del pack sobreviven (retained) y solo los borra un rollback explícito
node tools/projection-pack.mjs update --target /ruta/al/repo-destino

# Revertir: borra solo ficheros del pack no modificados por el usuario + el marcador
node tools/projection-pack.mjs rollback --target /ruta/al/repo-destino
```

Garantías verificadas por tests (`runner/test/issue-365.test.mjs`,
`runner/test/issue-417.test.mjs`):

- **Aditivo, nunca sobrescribe**: un fichero del usuario que difiere del pack se
  reporta como `conflict` y queda intacto.
- **Idempotente**: reinstalar contenido idéntico produce `skip-identical` (no-op).
- **Marcador de versión**: `.github/projections/.projection-pack.json` registra
  packId, versión, CLI compatible y checksums por fichero.
- **Fail-closed**: se rechazan traversal (`..`), rutas absolutas, symlinks en el
  destino, checksums que no cuadran, targets duplicados, ficheros >1 MB y
  esquemas desconocidos — antes de escribir nada.
- **Sin ejecución**: el instalador no importa `child_process`/`vm`/`eval`; el
  contenido del pack se copia verbatim como datos.
- **Rollback selectivo**: solo elimina ficheros cuyo checksum coincide con el del
  pack; las ediciones del usuario sobreviven.

Tras instalar, el descubrimiento nativo del CLI lee las definitions sin cambios
upstream: `projections show -p factory-pipeline --trust` /
`projections compare base..head -p <id> --json` dentro del repo destino (el trust
lo decide el operador del repo destino; nunca lo otorga el instalador).

## Distribución vía sf-install (#417)

El instalador canónico del plugin (`tools/sf-install.mjs`) distribuye el pack
sobre el mismo contrato `projection-pack/v1`, sin fork upstream y sin red:

```sh
# Plan aditivo del pack en un repo destino (no escribe nada)
node tools/sf-install.mjs --repo /ruta/al/repo-destino --projection-pack --dry-run

# Instalar/actualizar el pack en el repo destino (conflictos: no fatales)
node tools/sf-install.mjs --repo /ruta/al/repo-destino --projection-pack

# Revertir: ficheros del pack no modificados por el usuario + marcador
node tools/sf-install.mjs --repo /ruta/al/repo-destino --projection-pack-rollback

# Pack alternativo revisado (mismo esquema projection-pack/v1)
node tools/sf-install.mjs --repo /ruta/al/repo-destino --projection-pack --pack-dir /ruta/mi-pack
```

Garantías (#417):

- Las operaciones de pack funcionan **sin `--harness`** y pueden combinarse con
  él en una misma ejecución (primero runner+skill, después el pack al repo).
- Solo se distribuyen **packs locales revisados** (`--pack-dir`, por defecto
  `projection-packs/factory-core`): sin descarga remota, sin ejecutar contenido
  del pack y sin tocar el trust del repo destino.
- `--dry-run` imprime el plan y no escribe nada; el rollback borra únicamente
  ficheros cuyo checksum coincide con el del pack (las ediciones del usuario
  sobreviven).
- Validación fail-closed idéntica a `tools/projection-pack.mjs` (mismo código,
  misma superficie opcional `renderer`/`rules`/`portable`/`coverage`).

## Autoría de packs de terceros

Un repo específico puede definir su propio pack siguiendo el mismo contrato:

1. Crear `<pack-dir>/pack.json` con `schema: "projection-pack/v1"` y los campos
   de la tabla anterior.
2. Los `target` deben vivir bajo `.github/projections/`; los `source` son rutas
   relativas dentro del repo que sirve el pack; `sha256` sobre bytes LF.
3. Servir el pack (checkout/git) y apuntar el instalador con `--pack-dir`:
   `node tools/projection-pack.mjs install --pack-dir /ruta/mi-pack --target ...`.
4. El instalador aplica la misma validación fail-closed y las mismas garantías
   aditivas a cualquier pack; un pack malicioso (traversal, checksum alterado,
   contenido ejecutable) se rechaza o se copia como dato inerte, nunca se ejecuta.

Recomendación de upstream: los **patrones** de extractor (parseo estático de
registros declarados como datos, IDs estables, fallo explícito ante sintaxis no
soportada) son reutilizables y merecen una propuesta upstream como ejemplo; el
contenido factory-específico (`state.mjs`, `harnesses.mjs`) queda fuera. Seguimiento:
#421 (drafts/feedback upstream de huecos hallados en los pilotos).

## Extensiones futuras (explícitas, sin scope creep)

- **Segundo repo de validación**: el pilot externo (academyverso-2026#214) no debe
  instalar packs factory-specific hasta selección separada; la validación en un
  segundo repo real queda pendiente de selección.
- **`projections enforce` / fitness functions (sección Extension de #365)**: la
  investigación nativa (rules YAML vs comparator YAML, CEL, SARIF, excepciones)
  requiere el CLI pinneado y fixtures verificados en primera mano; no se inventan
  flags ni DSL propios. Los fixtures P0 (fase eliminada, gate bypass, expansión de
  permisos, presupuesto ausente) se modelarán cuando el CLI verificado lo permita.
- **Renderer custom (SDK React/TS)**: el manifiesto ya puede declarar `renderer`
  por projection como metadato opcional (#417); un renderer custom real solo se
  añadiría si se mide mejora de review —el renderer `graph` integrado es el
  por defecto y el fallback compatible.
- **Perfiles adicionales** (`agentic-workflows`, `skills`, `governance`): los
  candidatos P1 de #365 (skills-dependency-graph, governance-projection,
  spec-to-implementation, factory-run-topology) seguirán su propio ciclo
  design→implement; no se aplican perfiles irrelevantes a repos arbitrarios.

Sin llamadas LLM nuevas, sin check obligatorio, sin auto-merge.
