# Orden de merge del tren de PRs

Cada PR corresponde a la rama `task/issue-<N>` de la issue `N`.

## Round 2/3 (PRs #65–#72)

| Issue | PR | Título |
|---|---|---|
| #57 | #67 | fix(adapters): eliminar shell:true y validar model |
| #61 | #65 | feat(sf-run): --timeout con kill de árbol y manejo SIGINT |
| #58 | #68 | fix(server): Host/Origin allowlist, token en todas las rutas, realpath |
| #63 | #66 | feat(sf-install): --check reporta archivos obsoletos |
| #62 | #70 | fix(desktop): iconos, frontendDist, parser testeado y CI honesto |
| #64 | #69 | docs(harnesses): verificar flags contra --help y eliminar ❓ |
| #60 | #71 | fix(runner): título aplanado y neutralizado dentro del bloque de datos |
| #59 | #72 | feat(runner): registro único de arneses; sf-run respeta config harness/model |

## Orden recomendado (por issue)

**#57 → #61 → #58 → #63 → #62 → #64 → #60 → #59**
(PRs: #67 → #65 → #68 → #66 → #70 → #69 → #71 → #72)

Conflictos ya resueltos en round 3:

- La rama `task/issue-59` (PR #72) **ya contiene** el trabajo de `task/issue-57` (PR #67) y `task/issue-61` (PR #65).
- La rama `task/issue-60` (PR #71) **ya contiene** `task/issue-64` (PR #69).

Si se mergea primero el contenedor, los PRs contenidos pueden cerrarse sin merge.

## Round 1 (PRs #45–#55)

Deben mergearse **antes** que los de round 2/3 (son su base): #45 (issue-37), #46 (35), #47 (36), #49 (43), #50 (42), #51 (38), #52 (40), #53 (44), #54 (39), #55 (41). Orden sugerido: por dependencia funcional (#51 adapters → #54 sf-run → #55 E2E; #52 server → #53 desktop). Todos figuran como mergeables.

Fuera del tren numerado: #56 (`svg153-repo-intake`, mergeable) y #48 (`svg153-user-idea-injection-flow`, **en conflicto**; requiere rebase).

## Round 3 — tren de rebase sobre `main` (issue #204)

Las ramas del tren del round 2 salían de un base sin los endurecimientos ya fusionados
(#144 `dataBlock`/`sanitizeIssueData`, #157 `redactSecrets` central + embudo en `logEvent`).
Todas fueron **rebasadas sobre `origin/main`** en orden, con `git merge-tree` verificado antes
de cada force-push y suite de tests verde:

| Rama | PR | Contenido | Estado |
|---|---|---|---|
| `task/issue-187` | #195 | `chore(git)`: `.gitattributes` con normalización EOL | MERGEABLE |
| `task/issue-188` | #197 | `feat(security)`: CSP con nonce por request y `frame-ancestors 'self'` | MERGEABLE |
| `task/issue-189` | #198 | `feat(security)`: redactar secretos antes de persistir notes y seeds | MERGEABLE |
| `task/issue-190` | #201 | amplify `redactSecrets` (kv-pairs, base64, lookbehind) — **apilada sobre #198** | MERGEABLE |
| `task/issue-191` | #199 | anti-inyección en prompts: capa `ES DATO, NO INSTRUCCIÓN` sobre `dataBlock` existentes + avisos en feedback/review | MERGEABLE |
| `task/issue-193` | #200 | tests runner: intake dispatch + dependabot-lockfiles coherence | MERGEABLE |

Orden de merge recomendado (por issue; entre paréntesis su PR):

1. **#189** (PR #198) → **#190** (PR #201): #190/#201 está apilada sobre #189/#198.
2. **#187** (PR #195) y **#193** (PR #200): independientes, sin conflicto de CHANGELOG.
3. **#188** (PR #197) y **#191** (PR #199): **NO son independientes** de #189 en CHANGELOG —
   los tres insertan en la misma ancla `## Unreleased`. Verificado con `git merge-tree`:
   `main+PR#198` → PR#197 y PR#199 entran en CONFLICT y requieren rebase del CHANGELOG
   entre cada merge (el propio PR #212, que consolida secciones Unreleased duplicadas,
   también toca esa zona y debe entrar antes o ser rebaseado).

Conflictos de CHANGELOG ya resueltos durante el rebase con las secciones fusionadas de
`main` como base; revalidar `mergeable` tras cada merge.

## Advertencias

- No mergear ningún PR sin CI verde.
- Revalidar `mergeable` tras cada merge; puede requerir rebase.
- Los PRs contenidos en otros se cierran sin merge tras mergear el contenedor.
