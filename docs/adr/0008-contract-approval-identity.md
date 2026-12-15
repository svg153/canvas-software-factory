# ADR 0008 — Identidad de aprobación de contratos: delegar al IdP y anclar al digest

- **Estado**: aceptada (opción B implementada en el runner; ver nota de implementación abajo)
- **Fecha**: 2026-12-15
- **Issue**: #472 (documentación de la decisión; evidencia de fricción en la Fase E de #453,
  demo `svg153/factory-demo`)
- **Referencias**:
  - `docs/architecture-contract-runner.md` (contrato `sf-architecture-contract/v1`,
    estado `awaiting-signature`, verificación con `SF_ARCHITECTURE_PUBLIC_KEY`)
  - `com.github.copilot/extensions/software-factory/runner/lib/architecture.mjs`
    (`prepare`, verificación de firma y digests de plan/draft)
  - `com.github.copilot/extensions/software-factory/runner/lib/projection-intent.mjs`
    (`grillIntent`: aprobación del owner ligada al digest exacto)
  - ADR 0006 (merge-first: la autoridad de merge es externa a la fábrica)

## Contexto

El contrato de arquitectura congela SHA-256 exactos de `plan.md`,
`issues-draft.json`, el target de extracción, la base y el baseline de proyección, y
exige una firma Ed25519 de un par de claves local del operador (`openssl pkeyutl
-rawin`) para pasar de `awaiting-signature` a `approved`. La documentación del runner
reconoce el límite del mecanismo: la firma prueba posesión de la clave configurada,
no identidad humana ni calidad del plan.

Durante la Fase E de #453 (pipeline real sobre `svg153/factory-demo`, harness codex,
ronda única WIP=1) el flujo completó Discover → Plan → Grill y se detuvo en el
checkpoint `awaiting-signature`: el owner no tenía clave privada aprovisionada en la
máquina y el "mecanismo de firma" se convirtió en el bloqueo del pipeline, no en la
decisión. La aprobación humana verbal ("autorizo") no tiene un transporte mecánico que
la ligue al contenido exacto aprobado.

## Problemática

El par de claves local resuelve el anclaje de contenido pero no la identidad:

1. **Escalado inviable**: cada aprobador requeriría su propio par de claves con
   distribución, rotación y revocación; en una organización eso duplica peor lo que ya
   resuelve el IdP/SSO.
2. **Identidad ≠ posesión**: una clave filtrada forja aprobaciones; no hay registro
   auditado de quién aprobó.
3. **Credenciales federadas**: la plataforma (GitHub) ya aporta cuenta autenticada,
   2FA, audit log y revocación; una identidad criptográfica paralela no mejora nada de
   eso y sí añade operación.

## Por qué importa

El checkpoint de aprobación es la puerta de gobernanza del bucle de la fábrica: si su
fricción mecánica es alta, o se aprueba sin revisar (peligroso) o el pipeline se
bloquea (lo observado en la Fase E). Además, el trade-off identidad/posesión no
estaba registrado como decisión de diseño.

## Soluciones consideradas

### A. Mantener el par de claves local Ed25519 (estado actual)

**Pros**: cero infraestructura; verificación offline y determinista; apto para
bootstrap/demo sin plataforma; el anclaje de digests ya está implementado y es
plataforma-agnóstico.

**Contras**: identidad no verificable; gestión de claves por aprobador; revocación
manual; exige al owner operar OpenSSL y claves privadas fuera del checkout.

### B. Aprobación con identidad de plataforma anclada al digest del contrato

El runner publica el contrato como archivo en la rama del round; la aprobación es un
**APPROVE review del owner** en GitHub (o una *environment approval rule* con required
reviewers). El runner verifica vía `gh api` que (1) el reviewer es el aprobado y
(2) el digest del contrato en la rama coincide con el esperado. Si cambia el
contenido, el review anterior ya no lo cubre y el gate bloquea — la misma garantía
de "cambio ⇒ nueva aprobación" que da la firma, sin claves.

**Pros**: identidad real (cuenta, SSO, 2FA); audit log nativo; sin gestión de claves;
revocación y rotación delegadas a la plataforma; puerta nativa de GitHub.

**Contras**: depende de disponibilidad e integridad de GitHub; sin verificación
offline; requiere wiring del runner contra `gh api` y política de reviewers por repo.

### C. Commits firmados GPG/SSH con badge "Verified"

El owner firma con su clave GPG/SSH ya registrada en GitHub el commit que contiene el
contrato.

**Pros**: no-repudio criptográfico sobre el contenido concreto; badge "Verified"
visible; reutiliza claves existentes del owner.

**Contras**: la firma GPG certifica el commit, no el review; la política de quién debe
aprobar sigue necesitando lógica propia; curva de configuración de GPG/SSH.

## Decisión (propuesta)

1. **Conservar el anclaje de digests**: es el valor central del gate y es
   plataforma-agnóstico. Ninguna alternativa lo sustituye.
2. **Delegar la identidad a la plataforma**: la opción **B** pasa a ser el mecanismo
   de aprobación por defecto en contextos con GitHub (review APPROVE del owner o
   environment approval rule, verificada por digest).
3. **C como refuerzo opcional**: firma GPG/SSH del contrato para no-repudio sobre el
   contenido, cuando el contexto lo exija.
4. **A queda como fallback offline/bootstrap**, declarando explícitamente que no prueba
   identidad humana ni calidad del plan.

### Nota de implementación (opción B)

El mecanismo entregado es la variante local-first de B: `sf.mjs architecture approve`
escribe un registro `sf-architecture-approval/v1` que ancla `{repo, round,
contractDigest, approver {login, id}, approvedAt}` al digest exacto del contrato,
resolviendo la identidad autenticada vía `gh api user` y exigiendo que el login esté en
la allowlist `SF_APPROVAL_ALLOWED_LOGINS` (fail-closed si no está definida). Cada lectura
de aprobación revalida el digest y re-verifica la identidad en vivo; el keypair Ed25519
(A) sigue disponible como ruta de firma con precedence. Las variantes B-plataforma
(review APPROVE / environment approval rules) quedan como endurecimiento futuro cuando
haga falta evidencia en el propio GitHub.

## Consecuencias

- **Positivas**: la aprobación queda registrada con identidad verificable y audit log;
  desaparece la operación de claves por aprobador; el gate "cambio ⇒ nueva aprobación"
  se conserva intacto.
- **Negativas/aceptadas**: se pierde la verificación offline (mitigable: el contrato
  y los digests se conservan en la rama del round); el runner gana dependencia de
  `gh api` para el gate de aprobación.
- Este ADR complementa al ADR 0006: la autoridad de merge ya era externa a la
  fábrica; la aprobación de contrato pasa a tener una fuente de identidad externa
  verificable, coherente con ese modelo.