# Orden de merge del tren de PRs — registro de ejecución

Este documento registra el orden de merge realmente ejecutado del round 1 de la
Software Factory (linaje 4-dic, issue #194). Sustituye al registro anterior,
que describía un linaje de PRs obsoleto (#45–#72) ya mergeado y cerrado.

Cada PR corresponde a la rama `task/issue-<N>` de la issue `N`.

## Round 1 — orden ejecutado (17 PRs)

Orden del informe `r1-review-47` §3, por dependencias entre ramas:

**#136 → #137 → #138 → #140 → #148 → #150 → #160 → #142 → #144 → #145 → #143 → #141 → #151 → #154 → #183 → #157 → #153**

| # | PR | Issue | Título |
|---|---|---|---|
| 1 | #136 | #124 | chore(ext): eliminar debug-allow.mjs del shipped tree |
| 2 | #137 | #125 | ci: convertir check-external-layout en gate CI fail-fast explícito |
| 3 | #138 | #126 | fix(runner): gate issues-phase excluye solo fallos skipped |
| 4 | #140 | #128 | fix(runner): rebuildGraph rompe ciclos priorizando deps no resueltas |
| 5 | #148 | #113 | ci: add npm audit to Validate workflow |
| 6 | #150 | #115 | ci: dependabot.yml for automatic dependency updates |
| 7 | #160 | #120 | test(desktop): ampliar cobertura de sidecar e integración Tauri |
| 8 | #142 | #127 | fix(canvas): Aviso visible cuando sf pr se usa fuera de fase implement |
| 9 | #144 | #131 | fix(runner): sanear datos de inventario/seeds en prompts y validar pr.url |
| 10 | #145 | #132 | fix(security): allowlist como boundary efectivo + updateState en mutaciones HTTP |
| 11 | #143 | #129 | fix(canvas): contadores y barra de progreso filtrados por round |
| 12 | #141 | #130 | fix(canvas): reset lastGithub al cambiar de repo |
| 13 | #151 | #116 | test(e2e): suite Playwright del canvas + fix run_intake |
| 14 | #154 | #118 | feat: husky pre-commit hook with lint-staged (ESLint + Prettier) |
| 15 | #183 | #122 | test(e2e): regression suite for repo auto-detection + fix showRepoPath |
| 16 | #157 | #119 | security(runner): redact tokens from events.log |
| 17 | #153 | #117 | docs: api, architecture and troubleshooting docs |

Todos se mergearon con `gh pr merge --squash` tras CI verde
(checks `test` e `install` en verde sobre el head SHA de cada rama sincronizada).

## Conflictos resueltos durante la ejecución

- **#154 (task/issue-118)**: `index.html` (versión de main — idéntica salvo
  whitespace), `package.json` y `.github/workflows/validate.yml` (lado de main,
  superconjunto), entrada de CHANGELOG de #118 reinsertada bajo `### Added`.
- **#183 (task/issue-122)**: `validate.yml` y `package.json` (lado de main,
  superconjunto), CHANGELOG: entradas únicas de la rama (Suite E2E de
  auto-detección y fix de `showRepoPath`) reinsertadas bajo `### Added`/`### Fixed`.
- **#157 (task/issue-119)**: solo `CHANGELOG.md`; sección nueva `### Security`
  con la entrada «events.log sin secretos (#119)» insertada al inicio de
  `## Unreleased`.
- **#153 (task/issue-117)**: solo `CHANGELOG.md`; entrada «Documentación de
  usuario y operador (#117)» reinsertada bajo `### Added`. `README.md` auto-mergeó.

En todos los casos la resolución adoptó el contenido de `main` como base y
reinsertó únicamente las entradas/hunks exclusivos de la rama, preservando el
historial completo del CHANGELOG.

## Advertencias

- No mergear ningún PR sin CI verde.
- Revalidar `mergeable` tras cada merge; puede requerir rebase o
  `update-branch` cuando la policy lo permite.
- Para resolver conflictos de CHANGELOG, usar el patrón «base = main +
  bloques exclusivos de la rama reinsertados en su sección» (ver arriba).