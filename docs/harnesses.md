# Arneses (harnesses): matriz CLI / flags / modelos

La fábrica es agnóstica del arnés: el runner (`sf.mjs`) solo gestiona estado y emite prompts; cualquier CLI de agente con modo headless puede ejecutarlos.
Los flags de lanzamiento **sí** están centralizados en el runner: `runner/lib/harnesses.mjs` (`HARNESSES`) es la fuente de verdad de binario, subcomando, flag de modelo y uso de stdin; esta tabla los documenta.

> ⚠️ Los flags cambian entre versiones. Antes de usar un arnés, ejecuta `<cli> --help` y contrasta con `harnesses.mjs`.
> Verificado contra `--help` solo para los CLI instalados (ver "Verificado con"); el resto queda con nota al pie ¹. Hay adaptadores headless en `runner/lib/adapters/` (`core.mjs`, `index.mjs`) usados por `sf-run.mjs`.

## Matriz

| Arnés      | Comando headless                          | Prompt | Modelo                  | Permisos / seguridad                                           | Ruta de instalación del skill                                                  |
| ---------- | ----------------------------------------- | ------ | ----------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `copilot`  | `copilot -p`                              | stdin  | `--model <id>`          | `--allow-all-tools` (o `--allow-tool`/`--deny-tool`)           | `~/.copilot/skills/software-factory/`                                          |
| `claude`   | `claude -p --permission-mode acceptEdits` | stdin  | `--model <alias\|id>`   | `--permission-mode acceptEdits` / `--allowedTools "<lista>"` ¹ | `~/.claude/skills/software-factory/`                                           |
| `codex`    | `codex exec --sandbox workspace-write`    | stdin  | `--model <id>`          | `--sandbox workspace-write` (sandbox de escritura en el workspace) | `~/.codex/` (vía `AGENTS.md`)                                                  |
| `opencode` | `opencode run`                            | stdin  | `-m <proveedor/modelo>` | permisos en `opencode.json`; `--auto` auto-aprueba (peligroso) | `~/.config/opencode/`                                                          |
| `gemini`   | `gemini -p`                               | stdin  | `--model <id>`          | `--yolo` (aprueba todo; solo en entornos aislados) ¹           | `~/.gemini/` (vía `GEMINI.md`) ¹                                               |
| `vscode`   | — (stub: sin modo headless)               | —      | —                       | —                                                              | Sin instalación; solo reserva el nombre (el runner lo rechaza con error claro) |

## Caveats conocidos por versión

| CLI      | Caveat                                                                                              | Cómo comprobarlo      |
| -------- | --------------------------------------------------------------------------------------------------- | --------------------- |
| copilot  | Los flags de permisos han cambiado entre releases; en no interactivo hace falta `--allow-all-tools` | `copilot --help`      |
| claude   | `-p` es el modo no interactivo; el formato de `--allowedTools` varía                                | `claude --help`       |
| codex    | `exec` es el subcomando no interactivo; los nombres de sandbox han variado                          | `codex exec --help`   |
| opencode | El modelo se expresa como `proveedor/modelo`                                                        | `opencode run --help` |
| gemini   | `--yolo` desactiva confirmaciones                                                                   | `gemini --help`       |

## Verificado con

| CLI      | Versión           | Fecha      | Verificado con `--help`                                                                                                                                                                                                                                                                                |
| -------- | ----------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| copilot  | 1.0.106-2         | 2026-11-02 | `-p/--prompt`, `--model`, `--allow-all-tools`, `--allow-tool`, `--deny-tool` (existen también `--allow-all`/`--yolo`)                                                                                                                                                                                  |
| codex    | codex-cli 0.155.1 | 2026-11-02 | `codex exec [PROMPT]` (stdin si no hay prompt; si ambos, stdin se añade como bloque `<stdin>`), `-m/--model`, `-s/--sandbox`. **`--full-auto` no aparece en `codex exec --help`** en esa versión: `harnesses.mjs` lo usaba; ahora usa `--sandbox workspace-write` |
| codex    | codex-cli 0.174.0 | 2026-12-13 | `codex exec [OPTIONS] [PROMPT]` (stdin si no hay prompt), `-m/--model`, `-s/--sandbox` (`read-only` \| `workspace-write` \| `danger-full-access`). **`--full-auto` es rechazado** (`unexpected argument`): confirmado en la demo de Fase E; `harnesses.mjs` usa `--sandbox workspace-write` |
| opencode | 1.18.31           | 2026-11-02 | `opencode run [message..]`, `-m/--model` (`provider/model`), `--auto`                                                                                                                                                                                                                                  |
| claude   | —                 | —          | ¹                                                                                                                                                                                                                                                                                                      |
| gemini   | —                 | —          | ¹                                                                                                                                                                                                                                                                                                      |

¹ Pendiente de verificación con --help (2026-11-02, máquina Windows sin claude ni gemini). Las celdas de estas filas reflejan conocimiento previo, no una prueba.

Nota: la existencia de `~/.codex/`, `~/.config/opencode/` y `~/.copilot/skills/` en esta máquina es lo único comprobado sobre rutas de skills; no se ha verificado cómo cada CLI las carga.

## Quickstart headless (sin Copilot App)

Requisitos: Node.js 20+, `git`, `gh` autenticado y el CLI del arnés elegido.

> **Dos layouts de instalación (no los confundas)**
>
> - `install.ps1` → **canvas de la app** en `~/.copilot/extensions/software-factory`
>   (+ `SKILL.md` en `~/.copilot/skills/software-factory`). Verifica con `install.ps1 -Check`.
> - `node tools/sf-install.mjs --harness <x>` → **runner + skill dentro del skill** del arnés
>   (p. ej. `~/.claude/skills/software-factory/runner`), para uso headless fuera de la app.
>   Verifica con `--check`; es un destino distinto, así que `--harness copilot --check`
>   puede fallar aunque el canvas esté perfectamente instalado.

```bash
sf=com.github.copilot/extensions/software-factory/runner/sf.mjs

# 1. Instalar el skill en el arnés
node tools/sf-install.mjs --harness claude

# 2. Inicializar la fábrica en el repo objetivo
node $sf init /ruta/al/repo --repo owner/repo

# 3. Bucle: siguiente work order -> CLI -> marcar completado
node $sf next /ruta/al/repo --print-prompt | claude -p
node $sf complete /ruta/al/repo <taskId>
node $sf status /ruta/al/repo
```

También existe el ejecutor headless automatizado `sf-run.mjs` (usa `runner/lib/adapters`), que encadena `next` → adaptador → `complete` hasta agotar tareas o `--max-tasks`:

```bash
node com.github.copilot/extensions/software-factory/runner/sf-run.mjs /ruta/al/repo --harness claude --max-tasks 5
```

Sustituye `claude -p` por el comando de tu arnés de la matriz. Lista completa de comandos: `node $sf` (sin argumentos).
