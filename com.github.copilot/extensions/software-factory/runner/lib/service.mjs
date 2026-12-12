// Lógica compartida (estado, SSE, acciones) usada por el canvas de Copilot y por server.mjs.
// Sin dependencia del SDK de Copilot: el ejecutor de "play" se inyecta con onPlay.
import { readFile } from "node:fs/promises";
import { statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { createFactoryServer } from "./http.mjs";
import { initRunnerArgs, ideaRunnerArgs, intakeRunnerArgs, startGuardError } from "./actions.mjs";
import { deriveGithubRepo } from "./git.mjs";
import {
  listLinkedProjects,
  getGithubStatus,
  importOpenIssues,
  createProjectBoard,
  syncProjectStatuses,
} from "./gh.mjs";
import { deriveBoard } from "./graph.mjs";
import { updateState, sameIssue } from "./state.mjs";
import { inspectArchitecture } from "./architecture.mjs";
import { resumeManifest, resumeBootstrapPrompt } from "./prompts.mjs";

const RUNNER_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
export const RUNNER = join(RUNNER_DIR, "sf.mjs");
export const EXTENSION_DIR = join(RUNNER_DIR, "..");
const run = promisify(execFile);

export class ActionError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
    // Marca explícita de error intencional: http.mjs solo difunde mensaje de
    // errores con esta marca, nunca de errores crudos de fs/red con `.code`.
    this.ownCode = true;
  }
}

export function createFactoryService({
  defaultRepo,
  onPlay,
  resolveRepo,
  playMessage,
  allowHosts,
  runGh,
  eventTicketTtlMs,
} = {}) {
  const subscribers = new Map();
  const watchers = new Map();
  const statePath = (repoDir) => join(repoDir, ".software-factory", "state.json");

  async function readState(repoDir) {
    try {
      return JSON.parse(await readFile(statePath(repoDir), "utf8"));
    } catch {
      return null;
    }
  }

  function broadcast(repoDir, state) {
    const subs = subscribers.get(repoDir);
    if (!subs) return;
    const payload = `data: ${JSON.stringify(state)}\n\n`;
    for (const res of subs) res.write(payload);
  }

  // El timer se libera cuando el repo se queda sin suscriptores.
  function ensureWatch(repoDir) {
    if (watchers.has(repoDir)) return;
    const timer = setInterval(async () => {
      if (!subscribers.get(repoDir)?.size) {
        clearInterval(timer);
        watchers.delete(repoDir);
        return;
      }
      const state = await readState(repoDir);
      if (state) broadcast(repoDir, state);
    }, 2500);
    timer.unref?.();
    watchers.set(repoDir, timer);
  }

  async function writeStatus(repoDir, status) {
    if (!(await readState(repoDir)))
      throw new ActionError(
        "sf_no_state",
        "Ejecuta primero: node <runner>/sf.mjs init <repo> --repo owner/repo",
      );
    // Escritura bajo lock: paneles/runner concurrentes no se pisan (main #writeStatus).
    const state = await updateState(repoDir, (s) => {
      s.status = status;
      s.updated_at = new Date().toISOString();
      return s;
    });
    broadcast(repoDir, state);
    return state;
  }

  async function applyAction(repoDir, actionName, input = {}) {
    if (actionName === "get_state") {
      const state = await readState(repoDir);
      return {
        status: state ? `${state.phase} (round ${state.round})` : "sin estado",
        state,
        notes: state?.notes || "",
        runner: RUNNER,
      };
    }
    if (actionName === "play") {
      const guard = startGuardError(await readState(repoDir));
      if (guard) throw new ActionError("sf_done", guard);
      const state = await writeStatus(repoDir, "running");
      const launched = onPlay ? await onPlay(repoDir, state) : false;
      return {
        status: launched
          ? "Fábrica lanzada — el agente recibió el prompt de arranque"
          : playMessage,
        state,
      };
    }
    if (actionName === "pause") {
      return { status: "Fábrica en pausa", state: await writeStatus(repoDir, "paused") };
    }
    if (actionName === "init") {
      let out;
      try {
        out = await run("node", [RUNNER, ...initRunnerArgs(repoDir, input)], { windowsHide: true });
      } catch (e) {
        // #88: el runner aborta exit 1 con un mensaje accionable (p. ej. estado existente
        // sin --force). Sin este catch el usuario solo veía el código genérico.
        const detail = String(e.stderr || e.stdout || e.message || "")
          .trim()
          .split("\n")
          .filter(Boolean)
          .join(" ")
          .slice(0, 300);
        if (/--force/.test(detail)) return { status: "aviso", needs_force: true, message: detail };
        throw new ActionError("sf_init_fallo", detail);
      }
      return { status: "inicializado", output: out.stdout.trim() };
    }
    if (actionName === "autofill") {
      // #82/#83: derivar owner/repo del remote y detectar el Project vinculado.
      const githubRepo = await deriveGithubRepo(repoDir);
      const out = { status: "autofill", github_repo: githubRepo, projects: [] };
      if (githubRepo) {
        try {
          out.projects = await listLinkedProjects(githubRepo);
        } catch (e) {
          out.note = `gh api falló: ${String(e.message).slice(0, 160)}`;
        }
      } else {
        // Diferenciar entre "no es git repo" y "es git repo pero sin remote github.com"
        try {
          statSync(join(repoDir, ".git"));
          out.note = "el repo no tiene remote origin en github.com";
        } catch {
          out.note = "el directorio no es un repositorio git";
        }
      }
      return out;
    }
    if (actionName === "idea" || actionName === "add_idea") {
      const out = await run("node", [RUNNER, ...ideaRunnerArgs(repoDir, input)], {
        windowsHide: true,
      });
      return JSON.parse(out.stdout.trim());
    }
    if (actionName === "intake" || actionName === "run_intake") {
      // Ingesta del repo (#56) → state.inventory. "run_intake" es el nombre que expone el canvas.
      const out = await run("node", [RUNNER, ...intakeRunnerArgs(repoDir)], { windowsHide: true });
      return JSON.parse(out.stdout.trim());
    }
    if (actionName === "github_status") {
      // #90: el panel debe poder continuar trabajo ya existente en GitHub: muestra las
      // issues/PRs abiertas reales del repo, no solo las del state.json del run actual.
      const state = await readState(repoDir);
      const rawRepo = typeof state?.repo === "string" ? state.repo : "";
      // state.repo puede ser basura (o faltar en un run sin Init): fallback al remote.
      const slug = /^[\w.-]+\/[\w.-]+$/.test(rawRepo) ? rawRepo : await deriveGithubRepo(repoDir);
      if (!slug) {
        return {
          status: "github_status",
          issues: [],
          pulls: [],
          note: "sin owner/repo: pulsa «Detectar» o completa Init",
        };
      }
      // getGithubStatus es blando: nunca lanza, devuelve listas + nota parcial.
      const out = await getGithubStatus(slug);
      return { status: "github_status", slug, ...out };
    }
    if (actionName === "import_issues") {
      // #90: vincula las issues abiertas al run para que la fase issues no las duplique.
      const state = await readState(repoDir);
      if (!state)
        throw new ActionError(
          "sf_no_state",
          "Ejecuta primero: node <runner>/sf.mjs init <repo> --repo owner/repo",
        );
      let out;
      try {
        out = await importOpenIssues(state, {
          ...(runGh ? { runGh } : {}),
          // #132: en vez de saveState ciego (sobrescribe con la lectura previa y pisa
          // cambios concurrentes del runner), la mutación se re-aplica sobre el estado
          // actual bajo lock (updateState). Si el estado desapareció, se rechaza.
          persistState: async () => {
            const merged = await updateState(repoDir, (current) => {
              if (!current) return false;
              if (!Array.isArray(current.issues)) current.issues = [];
              for (const issue of state.issues || []) {
                if (!current.issues.some((known) => sameIssue(known, issue)))
                  current.issues.push(issue);
              }
              return current;
            });
            if (!merged)
              throw new ActionError(
                "sf_no_state",
                "state.json desapareció o no es legible: mutación rechazada",
              );
            broadcast(repoDir, merged);
          },
        });
      } catch (e) {
        // #132: el rechazo explícito de mutación inválida se propaga tal cual.
        if (e instanceof ActionError) throw e;
        // Mensaje fijo: los errores de repoSlug/gh pueden citar valores del estado.
        throw new ActionError(
          "sf_import_fallo",
          "no se pudieron vincular las issues: revisa owner/repo con «Detectar»",
        );
      }
      // Si el repo ya está organizado con un Project vinculado y el run no tiene, se
      // adopta (continuar donde lo dejó en vez de crear otro board). Best-effort: un
      // fallo de detección no invalida la importación de issues ya persistida.
      let project = null;
      try {
        if (!state.project_id) {
          const projects = await listLinkedProjects(state.repo, runGh ? { runGh } : {});
          if (projects.length === 1) {
            const p = projects[0];
            const merged = await updateState(repoDir, (current) => {
              if (!current) return false;
              if (current.project_id) return current; // adoptado en paralelo: no pisar
              current.project_id = String(p.number);
              current.project_pvt_id = p.id || null;
              current.project_url = p.url || null;
              current.project_owner = p.owner || state.repo.split("/")[0];
              return current;
            });
            if (merged) {
              broadcast(repoDir, merged);
              // #371: el reporte lee el current FINAL devuelto por el mutador. En una
              // carrera (otro import puso project_id primero) el mutador devuelve current
              // tal cual y merged sigue truthy: se cita el project_id efectivamente
              // adoptado, no los datos del import actual.
              const adoptedNumber = Number(merged.project_id);
              project = {
                adopted: {
                  number: adoptedNumber,
                  title: projects.find((x) => Number(x.number) === adoptedNumber)?.title ?? null,
                },
              };
            }
          } else if (projects.length > 1) {
            project = {
              available: projects.map((p) => ({ number: p.number, title: p.title, owner: p.owner })),
            };
          }
        }
      } catch {
        /* sin Projects detectables: la importación de issues sigue adelante */
      }
      return { status: "import_issues", ...out, ...(project ? { project } : {}) };
    }
    if (actionName === "architecture_inspect") {
      const state = await readState(repoDir);
      // Do not honor a repo_path supplied by a mutable state file or request.
      const inspection = await inspectArchitecture(state ? { ...state, repo_path: repoDir } : null);
      return { status: "architecture_inspect", inspection };
    }
    if (actionName === "next") {
      const out = await run("node", [RUNNER, "next", repoDir], { windowsHide: true });
      return JSON.parse(out.stdout.trim());
    }
    if (actionName === "create_project") {
      // Board kanban de GitHub: si el run no tiene project_id, se crea un Project V2
      // (estados por defecto = kanban) y se enlaza al repo. Idempotente: si ya hay
      // project_id no crea nada, solo informa.
      const state = await readState(repoDir);
      if (!state)
        throw new ActionError(
          "sf_no_state",
          "Ejecuta primero: node <runner>/sf.mjs init <repo> --repo owner/repo",
        );
      let out;
      try {
        out = await createProjectBoard(state, {
          ...(runGh ? { runGh } : {}),
          // #132: mutación validada bajo lock (updateState): solo se escriben los campos
          // del Project sobre el estado actual, sin pisar el resto ni revivir un estado
          // eliminado (mutación inválida → se rechaza).
          persistState: async () => {
            const merged = await updateState(repoDir, (current) => {
              if (!current) return false;
              current.project_id = state.project_id;
              current.project_pvt_id = state.project_pvt_id ?? null;
              current.project_url = state.project_url ?? null;
              current.project_owner = state.project_owner;
              return current;
            });
            if (!merged)
              throw new ActionError(
                "sf_no_state",
                "state.json desapareció o no es legible: mutación rechazada",
              );
            broadcast(repoDir, merged);
          },
        });
      } catch (e) {
        if (e instanceof ActionError) throw e;
        throw new ActionError(
          "sf_project_fallo",
          `no se pudo crear el board: ${String(e.message).slice(0, 200)}`,
        );
      }
      return { status: "create_project", ...out };
    }
    if (actionName === "sync_project") {
      // Empuja el estado kanban derivado del state al campo Status del Project.
      // Blando: los items que fallan (no están en el board, sin permiso) se listan.
      const state = await readState(repoDir);
      if (!state)
        throw new ActionError(
          "sf_no_state",
          "Ejecuta primero: node <runner>/sf.mjs init <repo> --repo owner/repo",
        );
      if (!state.project_id)
        throw new ActionError(
          "sf_no_project",
          "no hay Project vinculado; pulsa «Crear board GitHub» primero",
        );
      let closedNumbers;
      try {
        const ghStatus = await getGithubStatus(state.repo);
        const open = new Set((ghStatus.issues || []).map((i) => Number(i.number)));
        closedNumbers = new Set(
          (state.issues || [])
            .map((i) => Number(i.number))
            .filter((n) => Number.isFinite(n) && !open.has(n)),
        );
      } catch {
        /* sin info de GitHub: se sincroniza solo con el state */
      }
      const board = deriveBoard(state, closedNumbers);
      const toStatus = {
        backlog: "Backlog",
        ready: "Todo",
        in_progress: "In Progress",
        in_review: "In Review",
        done: "Done",
      };
      const edits = [];
      for (const col of board.columns) {
        for (const card of col.cards) {
          if (card.url && card.url !== "(dry-run)")
            edits.push({ url: card.url, status: toStatus[col.key] });
        }
      }
      // #170: syncProjectStatuses filtra escrituras terminales (Done) a través de
      // planProjectStatusWrites. Como el board se deriva del estado real de
      // GitHub, las transiciones Done son intencionales y no incidentales.
      const out = await syncProjectStatuses(state, edits, {
        allowClosingStatuses: true,
      });
      if (out.skipped?.length) {
        await updateState(repoDir, (s) => {
          s.notes =
            (s.notes || "") +
            `\nsync project: ${out.skipped.length} escritura(s) de Status omitida(s): ${out.skipped
              .slice(0, 3)
              .map((f) => f.reason)
              .join(" | ")
              .slice(0, 200)}`;
          return s;
        })
          .then((s) => broadcast(repoDir, s))
          .catch(() => {});
      }
      if (out.failures.length) {
        await updateState(repoDir, (s) => {
          s.notes =
            (s.notes || "") +
            `\nsync project: ${out.failures.length} fallo(s): ${out.failures
              .slice(0, 3)
              .map((f) => f.error)
              .join(" | ")
              .slice(0, 200)}`;
          return s;
        })
          .then((s) => broadcast(repoDir, s))
          .catch(() => {});
      }
      return {
        status: "sync_project",
        updated: out.updated,
        failures: out.failures.length,
        skipped: out.skipped?.length || 0,
        columns: board.columns.map((c) => ({ key: c.key, count: c.cards.length })),
      };
    }
    if (actionName === "resume") {
      // #347: "Copiar continuación" — manifiesto determinista y de solo lectura:
      // no llama a gh ni escribe estado; `text` es el bootstrap pegable.
      const state = await readState(repoDir);
      if (!state)
        throw new ActionError(
          "sf_no_state",
          "No hay estado en el repo: ejecuta primero init (o la ingesta) para poder generar el manifiesto de continuación",
        );
      return { status: "resume", manifest: resumeManifest(state), text: resumeBootstrapPrompt(state) };
    }
    throw new ActionError("sf_unknown_action", `Acción desconocida: ${actionName}`);
  }

  const server = createFactoryServer({
    extensionDir: EXTENSION_DIR,
    defaultRepo,
    resolveRepo,
    allowHosts,
    eventTicketTtlMs,
    readState,
    ensureWatch,
    applyAction,
    subscribe(repoDir, res) {
      if (!subscribers.has(repoDir)) subscribers.set(repoDir, new Set());
      subscribers.get(repoDir).add(res);
      res.on("close", () => subscribers.get(repoDir)?.delete(res));
    },
  });

  async function listen(port = 0) {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", resolve);
    });
    return `http://127.0.0.1:${server.address().port}`;
  }

  return { server, listen, applyAction, readState };
}
