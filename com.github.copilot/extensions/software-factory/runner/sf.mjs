#!/usr/bin/env node
// sf.mjs — Software Factory runner CLI.
// Uso: node sf.mjs <command> <repoPath> [args...]
import { resolve } from "node:path";
import { existsSync, statSync } from "node:fs";
import { readFile, writeFile, chmod } from "node:fs/promises";
import {
  loadState,
  saveState,
  updateState,
  defaultState,
  logEvent,
  redactSecrets,
  paths,
  nowIso,
  newTask,
  writeWorkOrder,
  openTasks,
  failedTasks,
  hasResult,
  persistDeliveryEvidence,
  isClosedPr,
  PHASES,
  HARNESSES,
} from "./lib/state.mjs";
import {
  discoverPrompt,
  planPrompt,
  grillPrompt,
  implementPrompt,
  feedbackPrompt,
  reviewPrompt,
  flattenIssueText,
  resumeManifest,
  resumeBootstrapPrompt,
} from "./lib/prompts.mjs";
import {
  createIssuesFromDraft,
  readRepoInventory,
  validateInitInputs,
  getPrBody,
  getPrStatus,
  prStatusFromGh,
  syncPrStatuses,
  collectPrChecks,
  gh,
  repoSlug,
} from "./lib/gh.mjs";
import { syncNativeDependencies } from "./lib/dependencies.mjs";
import { detectCapabilities } from "./lib/capabilities.mjs";
import { validateTaskPrMapping, closingKeywordWarning } from "./lib/mapping.mjs";
import { syncMainCheckout, isCommitInBase } from "./lib/git.mjs";
import { claimableIssues, blockedIssues } from "./lib/graph.mjs";
import {
  collectRoundProjections,
  collectProjectionReview,
  parseProjectionIds,
} from "./lib/projections.mjs";
import {
  architectureEnabled,
  architecturePaths,
  proposeIntentArchitecture,
  prepareArchitecture,
  approveArchitecture,
  architectureGate,
  reviewArchitecture,
  architectureBinding,
  architectureTaskMatches,
  verifyBoundIssue,
  validateArchitecturePr,
} from "./lib/architecture.mjs";
import { refreshDeliveryEvidence, isNonCodeIssue } from "./lib/delivery.mjs";
import {
  readPrReadiness,
  planPrMerge,
  planPrTrain,
  planBehindRebase,
} from "./lib/pr-readiness.mjs";
import { previewPlanOrder } from "./lib/planning.mjs";
import {
  planMigration,
  applyMigration,
  summarizeMigration,
  CURRENT_SCHEMA,
} from "./lib/state-migration.mjs";
import { startGuardError } from "./lib/actions.mjs";
import { cleanResolvedNotes } from "./lib/notes-policy.mjs";
import {
  AUDIT_AXES,
  SEVERITIES,
  auditSummary,
  coveredAxis,
  recordFinding,
  setFindingStatus,
} from "./lib/audit.mjs";
import { checkAuditContract, checkAuditReport, resolveAuditAxis } from "./lib/contracts.mjs";
import {
  acquireClaim,
  renewClaim,
  releaseClaim,
  listClaims,
  assertClaimCurrent,
  claimKeyForTask,
} from "./lib/claim.mjs";

// Los work orders de auditoría han emitido históricamente `audit record <repo>`
// (subcomando antes de la ruta), mientras el CLI canónico es `audit <repo> record`.
// Se aceptan ambos órdenes: si el 2º argumento es un subcomando conocido de audit,
// se normaliza a cmd=audit, repo=<3º arg o ".">, rest=[<subcomando>, ...].
const AUDIT_SUBCOMMANDS = new Set(["record", "show", "summary", "update"]);
const [, , rawCmd, rawRepoOrSub = ".", ...rawRest] = process.argv;
let cmd = rawCmd;
let repoArg = rawRepoOrSub;
let rest = rawRest;
if (rawCmd === "audit" && AUDIT_SUBCOMMANDS.has(rawRepoOrSub)) {
  const sub = rawRepoOrSub;
  const first = rawRest[0];
  const repoFirst = first !== undefined && !first.startsWith("--");
  repoArg = repoFirst ? first : ".";
  rest = repoFirst ? [sub, ...rawRest.slice(1)] : [sub];
}
const repoPath = resolve(repoArg);
const flags = (name) => {
  const i = rest.findIndex((a) => a === `--${name}`);
  return i >= 0 ? (rest[i + 1] && !rest[i + 1].startsWith("--") ? rest[i + 1] : true) : undefined;
};
// --dry y --dry-run son equivalentes: antes "next --dry-run" se ignoraba y creaba issues reales.
const isDryRun = () => flags("dry") !== undefined || flags("dry-run") !== undefined;

// #331: TTL de la evidencia de entrega. Por defecto 90 s (el bucle llama a `next` en
// ráfaga); `SF_DELIVERY_TTL_MS=0` desactiva la caché y fuerza una lectura real.
const deliveryTtlMs = () => {
  const raw = process.env.SF_DELIVERY_TTL_MS;
  if (raw === undefined || raw === "") return 90_000;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 90_000;
};
// La simulación SOLO existe donde está implementada (clon aislado). init/start/
// pause/complete/status no la implementan: deben rechazar la bandera en vez de
// ignorarla en silencio y mutar el estado igualmente.
const DRY_COMMANDS = new Set([
  "next",
  "advance",
  "issues",
  "claim",
  "claims",
  "prs",
  "migrate",
  "resume",
]);

function need(state) {
  if (!state) {
    console.error("Sin state.json. Ejecuta primero: node sf.mjs init <repo> --repo owner/name");
    process.exit(1);
  }
  return state;
}

// PRs del round actual que aún no tienen work order de feedback (#33).
// Loop guard: un solo pase por PR y round; si state.prs está vacío, no se emite nada.
function pendingPrs(state) {
  // Signed single-PR pilot: no autonomous feedback edits before review.
  if (architectureEnabled(state)) return [];
  // Los work orders de feedback se crean vía emitTasks, que propaga la meta al
  // nivel superior de la task (t.pr + t.source_task). cmdPr solo usa t.meta.pr,
  // así que la tarea implement original no confunde al loop guard.
  const seen = new Set(
    state.tasks
      .filter(
        (t) => t.phase === "implement" && t.round === state.round && t.pr?.number && t.source_task,
      )
      .map((t) => Number(t.pr.number)),
  );
  return (state.prs || []).filter(
    (pr) =>
      pr.number &&
      !seen.has(Number(pr.number)) &&
      Number(pr.round ?? state.round) === Number(state.round) &&
      !isClosedPr(pr),
  );
}

// Work orders to emit when entering a phase.
const phasePlan = {
  discover: (s) => [{ title: `Auditoría del repo (round ${s.round})`, prompt: discoverPrompt }],
  plan: (s) => [{ title: `Plan GSD round ${s.round}`, prompt: planPrompt }],
  grill: (s) => [{ title: `Grill-me al plan round ${s.round}`, prompt: grillPrompt }],
  implement: (s) => {
    // Wave gating: solo se emiten work orders de issues reclamables ahora mismo
    // (sin tarea viva y con todas sus dependencias entregadas). El resto se
    // libera en olas posteriores a medida que completan sus dependencias.
    // Las ya emitidas en ESTE round quedan fuera: una tarea failed no se
    // re-clama dentro del mismo round (se conserva el historial de fallos).
    //
    // #176 (GF-07) merge-first WIP=1: no se abre trabajo nuevo mientras haya una
    // entrega en curso. `wip_limit` es opt-in (default 1); con el default, un
    // único issue se implementa y se mergea antes de programar el siguiente.
    // Las tareas de feedback de PRs abiertos SÍ se emiten siempre: drenar el PR
    // train existente no es abrir trabajo nuevo.
    const wipLimitRaw = Number(s.wip_limit);
    const wipLimit = Number.isInteger(wipLimitRaw) && wipLimitRaw > 0 ? wipLimitRaw : 1;
    const liveImplement = s.tasks.filter(
      (t) => t.phase === "implement" && t.status !== "done" && t.status !== "failed",
    ).length;
    const slots = Math.max(0, wipLimit - liveImplement);
    const inRound = new Set(
      s.tasks
        .filter((t) => t.phase === "implement" && t.round === s.round)
        .map((t) => Number(t.issue?.number ?? t.meta?.issue?.number)),
    );
    const bound = architectureEnabled(s) ? architectureBinding(s) : null;
    const work = claimableIssues(s)
      .filter((i) => !architectureEnabled(s) || Number(i.number) === bound?.issue)
      .filter((i) => !inRound.has(Number(i.number)))
      .slice(0, slots)
      .map((i) => ({
        title: `Implementar #${i.number} ${flattenIssueText(i.title)}`,
        prompt: (st, t) => implementPrompt(st, t, i),
        meta: { issue: i, ...(bound ? { architecture_digest: bound.digest } : {}) },
      }));
    // #33: un work order de feedback por PR abierto del round sin pase previo.
    for (const pr of pendingPrs(s)) {
      work.push({
        title: `Feedback PR #${pr.number}`,
        prompt: (st, t) => feedbackPrompt(st, t, pr),
        meta: { pr, source_task: pr.task_id },
      });
    }
    return work;
  },
  review: (s) => [{ title: `Revisión + auditoría round ${s.round}`, prompt: reviewPrompt }],
  issues: () => [], // mechanical phase: no work orders
};

async function emitTasks(state, { dryRun = false } = {}) {
  // Optional mechanical evidence before the review work order is written.
  // Never run external commands in preview mode or if not explicitly enabled.
  if (!dryRun && state.phase === "review" && process.env.SF_PROJECTIONS_ENABLED === "1") {
    try {
      state.projections = await collectRoundProjections(state);
    } catch {
      state.projections = {
        round: state.round,
        advisoryOnly: true,
        reviews: [],
        reason: "Projection configuration or evidence unavailable",
      };
    }
  }
  if (!dryRun && state.phase === "review" && architectureEnabled(state)) {
    state.architecture_review = await reviewArchitecture(state);
  }
  if (!dryRun && state.phase === "implement" && architectureEnabled(state))
    await verifyBoundIssue(state);
  const plan = phasePlan[state.phase]?.(state) || [];
  for (const entry of plan) {
    const t = newTask(state, state.phase, entry.title);
    Object.assign(t, entry.meta || {});
    const prompt = entry.prompt(state, t);
    if (dryRun) {
      // Simulación: la preview del prompt vive solo en memoria (el clone nunca se guarda).
      t.prompt_preview = prompt;
      t.status = "awaiting_agent";
    } else {
      await writeWorkOrder(t, prompt);
    }
  }
  return plan.length;
}

async function cmdInit() {
  if (!existsSync(repoPath) || !statSync(repoPath).isDirectory()) {
    console.error(
      `El directorio ${repoPath} no existe. Clona antes el repo y pasa su ruta absoluta.`,
    );
    process.exit(1);
  }
  // Re-init sin --force destruiría el progreso (tasks, issues, fase actual).
  // Incluye state ilegible: existe decision de datos que no debe pisarse en silencio
  // (el canvas también pasa por aquí, sin --force implícito).
  const stateFile = paths(repoPath).state;
  if (existsSync(stateFile) && !flags("force")) {
    const existing = await loadState(repoPath);
    const detail = existing
      ? `fase ${existing.phase}, round ${existing.round}/${existing.max_rounds}, ${existing.tasks?.length ?? "?"} tasks, ${existing.issues?.length ?? "?"} issues`
      : "state.json ilegible (¿JSON corrupto?)";
    console.error(
      `Ya existe estado en ${paths(repoPath).root}: ${detail}. ` +
        `Usa init <repo> ... --force para reiniciar de verdad (perderás el progreso).`,
    );
    process.exit(1);
  }
  const repo = flags("repo") || "";
  const project = flags("project") || "";
  const projectOwner = flags("project-owner") || "";
  const rounds = flags("rounds") || 3;
  const inputErrors = validateInitInputs({ repo, project, projectOwner });
  if (inputErrors.length) {
    for (const m of inputErrors) console.error(m);
    process.exit(1);
  }
  const harness = flags("harness") || "";
  const model = flags("model") || "";
  if (harness && !HARNESSES.includes(harness)) {
    console.error(
      `--harness "${harness}" no es válido. Valores permitidos: ${HARNESSES.join(", ")}.`,
    );
    process.exit(1);
  }
  // #349: override opcional del presupuesto decreciente de hallazgos por round.
  const budgetRaw = flags("audit-budget");
  let auditBudget = null;
  if (budgetRaw !== undefined && budgetRaw !== false) {
    const parsed = Number(budgetRaw);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      console.error(`--audit-budget "${budgetRaw}" debe ser un entero positivo.`);
      process.exit(1);
    }
    auditBudget = parsed;
  }
  const state = defaultState(repoPath, {
    repo,
    project,
    projectOwner,
    rounds,
    harness,
    model,
    auditBudget,
  });
  await saveState(repoPath, state);
  await logEvent(
    repoPath,
    `init repo=${repo} project=${project} rounds=${rounds}` +
      (auditBudget ? ` audit budget override ${auditBudget}` : ""),
  );
  console.log(JSON.stringify({ ok: true, sf: paths(repoPath).root, state: "idle" }, null, 2));
}

// Idea del usuario ("vocal idea"): se guarda como semilla y la próxima fase plan la
// descompone en 1+ issues del draft (origin:user). No lanza un round por sí sola:
// viaja encajada en los rounds existentes.
async function cmdIdea() {
  const state = need(await loadState(repoPath));
  // #189: la idea se persiste en claro en state.json (seed + events.log), así que
  // se redactan secretos antes de cualquier guardado.
  const text = redactSecrets((rest[0] || "").trim());
  if (!text) {
    console.error('Idea vacía. Uso: node sf.mjs idea <repo> "texto de la idea"');
    process.exit(1);
  }
  state.seeds = state.seeds || [];
  const seed = {
    id: `seed${state.seeds.length + 1}`,
    text,
    origin: "user",
    round_added: state.round,
    status: "new", // new -> planned (sale de plan) -> triaged (sale de grill)
    created_at: nowIso(),
  };
  state.seeds.push(seed);
  // Redactar ANTES de truncar: si no, un token cortado por el slice(0,80) deja
  // fragmentos en claro que ya no casan ningún patrón de longitud fija.
  await logEvent(
    repoPath,
    `idea seed ${seed.id} (round ${state.round}): ${redactSecrets(text).slice(0, 80)}`,
  );
  await saveState(repoPath, state);
  console.log(
    JSON.stringify(
      { ok: true, seed, note: "la próxima fase plan la materializará en 1 o más issues" },
      null,
      2,
    ),
  );
}

// Snapshot mecánico del trabajo ya abierto (issues/PRs/Project). readRepoInventory
// degrada cada fuente que falla a [] con nota; solo lanza si el repo no es owner/name,
// y ahí se degrada igualmente a un inventario vacío con nota para no romper el bucle.
async function fetchInventory(state) {
  try {
    return await readRepoInventory(state);
  } catch (e) {
    return {
      fetched_at: nowIso(),
      issues: [],
      prs: [],
      project: [],
      notes: `ingesta fallida: ${e.message}`,
    };
  }
}

// #267: refresh automático del inventory al entrar en una fase nueva. Antes el
// state.inventory solo se refrescaba con `sf intake` manual (o en discover), así
// que plan/implement/review trabajaban con datos obsoletos (debilidad D9 del
// informe r3-discover-32). Misma resiliencia que `sf intake`: una fuente que
// falla se degrada a [] con nota y el refresh nunca bloquea el avance de fase.
async function refreshInventoryOnPhaseEnter(work) {
  work.inventory = await fetchInventory(work);
  await logEvent(
    work.repo_path,
    `intake fase ${work.phase} (round ${work.round}): ${work.inventory.issues.length} issues abiertas, ` +
      `${work.inventory.prs.length} PRs abiertas, ${work.inventory.project.length} items de Project`,
  );
}

async function cmdIntake() {
  const state = need(await loadState(repoPath));
  // #168: detecta capacidades del destino vía el adapter (una sola vez, antes del
  // inventario) y lo guarda en state. Blando: si gh falla, capabilities=[] con nota;
  // si el repo ni siquiera es un slug válido, se degrada igual para no romper intake.
  let caps;
  try {
    caps = await detectCapabilities(state);
  } catch (e) {
    caps = { capabilities: [], byName: {}, notes: `capabilities: ${e.message}` };
  }
  state.capabilities = caps;
  // Snapshot mecánico del trabajo ya abierto (issues/PRs/Project). readRepoInventory
  // degrada cada fuente que falla a [] con nota; solo lanza si el repo no es owner/name.
  let inventory;
  try {
    inventory = await readRepoInventory(state);
  } catch (e) {
    inventory = {
      fetched_at: nowIso(),
      issues: [],
      prs: [],
      project: [],
      notes: `ingesta fallida: ${e.message}`,
    };
  }
  state.inventory = inventory;
  state.updated_at = nowIso();
  const capList = caps.capabilities.join(", ") || "ninguna";
  await logEvent(
    repoPath,
    `intake: ${inventory.issues.length} issues abiertas, ${inventory.prs.length} PRs abiertas, ` +
      `${inventory.project.length} items de Project; capacidades: ${capList}`,
  );
  await saveState(repoPath, state);
  console.log(
    JSON.stringify(
      {
        ok: true,
        capabilities: { supported: caps.capabilities, notes: (caps.notes || "").trim() },
        inventory: {
          issues: inventory.issues.length,
          prs: inventory.prs.length,
          project: inventory.project.length,
          notes: (inventory.notes || "").trim(),
        },
        note: "discover/plan (round 1) usarán el inventario; adopta issues abiertas poniendo su number en el draft",
      },
      null,
      2,
    ),
  );
}

// Ledger de auditoría (#350): `record` alimenta la huella estable por hallazgo;
// `show` devuelve cobertura/presupuesto/convergencia; `update` marca fixed/wontfix.
async function cmdAudit() {
  const state = need(await loadState(repoPath));
  const sub = rest[0] || "show";

  if (sub === "show" || sub === "summary") {
    console.log(JSON.stringify({ ok: true, ...auditSummary(state) }, null, 2));
    return;
  }

  if (sub === "record") {
    const value = (name) => {
      const v = flags(name);
      return typeof v === "string" ? v : undefined;
    };
    let result;
    try {
      result = recordFinding(state.audit, {
        axis: value("axis"),
        file: value("file") ?? value("ref"),
        severity: value("severity"),
        rule: value("rule"),
        issue: value("issue"),
        round: state.round,
      });
    } catch (e) {
      console.error(`audit record: ${e.message}`);
      process.exit(1);
    }
    // #349: guard de convergencia — re-auditar un eje ya cubierto solo se
    // acepta con --force-audit y una justificación explícita (exit 2 para que
    // el canvas distinga "rechazado por guard" de "error").
    if (result.status === "new" && coveredAxis(state.audit, value("axis"))) {
      if (!flags("force-audit")) {
        console.error(
          `audit record: el eje "${value("axis")}" ya está cubierto por el ledger. ` +
            `Si el hallazgo es genuinamente nuevo, repite con --force-audit --reason "<justificación>" (#349).`,
        );
        process.exit(2);
      }
      const reason = value("reason");
      if (!reason || !reason.trim()) {
        console.error('audit record: --force-audit exige --reason "<justificación>" (#349).');
        process.exit(2);
      }
      await logEvent(repoPath, `force-audit reason="${redactSecrets(reason.trim())}"`);
    }
    try {
      state.audit = result.audit;
      await logEvent(repoPath, `audit record ${result.status} ${result.fp}`);
      await saveState(repoPath, state);
      console.log(
        JSON.stringify(
          { ok: true, status: result.status, fp: result.fp, summary: auditSummary(state) },
          null,
          2,
        ),
      );
    } catch (e) {
      console.error(`audit record: ${e.message}`);
      process.exit(1);
    }
    return;
  }

  if (sub === "update") {
    const fp = flags("fp");
    const status = flags("status");
    if (typeof fp !== "string" || typeof status !== "string") {
      console.error(
        "uso: node sf.mjs audit <repo> update --fp <huella> --status fixed|wontfix|known",
      );
      process.exit(1);
    }
    try {
      state.audit = setFindingStatus(state.audit, fp, status);
      await logEvent(repoPath, `audit update ${status} ${fp}`);
      await saveState(repoPath, state);
      console.log(JSON.stringify({ ok: true, summary: auditSummary(state) }, null, 2));
    } catch (e) {
      console.error(`audit update: ${e.message}`);
      process.exit(1);
    }
    return;
  }

  console.error(
    "uso: node sf.mjs audit <repo> record --axis <eje> --file <archivo[:línea]> " +
      "[--severity P1|P2|P3] [--rule <regla>] [--issue N] " +
      '[--force-audit --reason "<justificación>"]',
  );
  console.error("     node sf.mjs audit <repo> show");
  console.error("     node sf.mjs audit <repo> update --fp <huella> --status fixed|wontfix|known");
  console.error(`     ejes: ${AUDIT_AXES.join(", ")} · severidades: ${SEVERITIES.join(", ")}`);
  process.exit(1);
}

async function cmdStatus() {
  const state = need(await loadState(repoPath));
  // #349: la señal de convergencia se expone también en top-level para que el
  // canvas y scripts la lean sin hurgar en `audit`.
  const audit = auditSummary(state);
  const summary = {
    harness: state.harness || "",
    model: state.model || "",
    status: state.status,
    round: state.round,
    max_rounds: state.max_rounds,
    phase: state.phase,
    phase_index: `${PHASES.indexOf(state.phase) + 1}/${PHASES.length}`,
    tasks_open: openTasks(state).length,
    tasks_done: state.tasks.filter((t) => t.status === "done").length,
    tasks_failed: state.tasks.filter((t) => t.status === "failed").length,
    issues_created: state.issues.length,
    // #350: resumen del ledger de auditoría (convergencia, cobertura por eje,
    // presupuesto de hallazgos nuevos).
    audit,
    // #349: campos top-level de convergencia y presupuesto restante.
    converged: audit.converged,
    reason: audit.reason,
    budget_remaining: audit.budget.remaining,
    // #175: relaciones no bloqueantes (informativas). Nunca alteran depends_on.
    nonblocking_relations: (state.issues || []).reduce(
      (n, it) => n + (Array.isArray(it.relations) ? it.relations.length : 0),
      0,
    ),
    updated_at: state.updated_at,
    notes: (state.notes || "").trim(),
  };
  console.log(JSON.stringify(summary, null, 2));
}

// El canvas y el agente leen el próximo paso: tareas pendientes con su work order.
// En simulación (--dry/--dry-run) todo se calcula sobre un clon aislado: no se
// guarda state.json, no se escriben work orders, no se toca events.log ni gh.
async function cmdNext() {
  let state0 = need(await loadState(repoPath));
  const pp = flags("print-prompt");
  const printPrompt = pp !== undefined;
  const wantedId =
    flags("task") !== undefined && flags("task") !== true
      ? flags("task")
      : typeof pp === "string"
        ? pp
        : null;
  if (state0.status !== "running") {
    const hint =
      state0.status === "done"
        ? "Fábrica terminada. Ejecuta init <repo> --repo owner/repo para una nueva ejecución."
        : "Ejecuta: node sf.mjs start <repo>";
    if (printPrompt) {
      console.error(`status=${state0.status}. ${hint}`);
      process.exitCode = 3;
      return;
    }
    console.log(
      JSON.stringify(
        { status: state0.status, round: state0.round, phase: state0.phase, tasks: [], hint },
        null,
        2,
      ),
    );
    return;
  }
  // #266: sincronizar el status real de los PRs del estado (gh pr view --json
  // state,mergedAt) antes de calcular trabajo pendiente: un PR merged/closed no
  // debe generar feedback ni aparecer como trabajo pendiente. Solo en ejecuciones
  // reales (la simulación no toca gh) y best-effort: si gh falla se sigue con el
  // status conocido y next nunca se bloquea por la sincronización.
  if (!isDryRun() && (state0.prs || []).some((p) => !isClosedPr(p))) {
    try {
      const sync = await syncPrStatuses(repoPath);
      if (sync.updated) state0 = (await loadState(repoPath)) ?? state0;
    } catch {
      /* best-effort: nunca bloquea next */
    }
  }
  // #174 (GF-06): antes de decidir qué issue es reclamable, reconcilia la
  // evidencia de entrega contra GitHub (PR que cierra la issue, base objetivo,
  // commit de merge integrado). Solo `merged` libera dependientes. Best-effort:
  // un fallo de gh deja la evidencia previa (o el fallback local), nunca
  // desbloquea silenciosamente.
  if (!isDryRun() && state0.phase === "implement" && (state0.issues || []).length) {
    try {
      const slug = repoSlug(state0);
      const targetBase = state0.base_branch || "main";
      // #358: ancla las notas previas para poder trasladar solo lo añadido en esta
      // ejecución al persistir bajo lock (ver persistDeliveryEvidence).
      const notesBeforeDelivery = state0.notes || "";
      // #482: además de las dependencias referenciadas, refresca las issues
      // reclamables para detectar `issueState: closed` (la caché TTL acota el coste;
      // el cap `maxIssues` acota las llamadas por invocación).
      const claimableExtras = new Set(
        claimableIssues(state0)
          .map((i) => Number(i.number))
          .filter((n) => Number.isInteger(n) && n > 0),
      );
      const delivery = await refreshDeliveryEvidence(state0, {
        slug,
        runGh: gh,
        targetBase,
        // #331: reutiliza evidencia más reciente que el TTL para no repetir decenas de
        // llamadas `gh` en cada invocación del bucle (solo puede retrasar, nunca liberar
        // sin evidencia). `SF_DELIVERY_TTL_MS=0` fuerza a releer siempre.
        maxAgeMs: deliveryTtlMs(),
        extraNumbers: claimableExtras,
        checkContained: (sha) => isCommitInBase(repoPath, sha, targetBase),
        nonCodeFor: (it) => isNonCodeIssue(it),
        onNote: (msg) => {
          state0.notes = (state0.notes || "") + `\n${msg}`;
        },
      });
      // #358: persiste bajo read-modify-write y recarga el estado para que el resto
      // de `next` vea cualquier escritura concurrente (p.ej. un complete durante la
      // ventana de gh), en vez de pisarla con el snapshot rancio.
      if (delivery.changed || delivery.noted) {
        await persistDeliveryEvidence(repoPath, state0, notesBeforeDelivery);
        state0 = (await loadState(repoPath)) ?? state0;
      }
      // La caché del TTL solo puede retrasar un desbloqueo, así que NUNCA debe hacer que
      // el round avance de fase con evidencia rancia: si no queda trabajo reclamable y se
      // saltó alguna lectura, se repite sin caché antes de decidir (una vez por `next`).
      if (delivery.skipped > 0 && !claimableIssues(state0).length) {
        const notesBeforeForced = state0.notes || "";
        const forced = await refreshDeliveryEvidence(state0, {
          slug,
          runGh: gh,
          targetBase,
          maxAgeMs: 0,
          checkContained: (sha) => isCommitInBase(repoPath, sha, targetBase),
          nonCodeFor: (it) => isNonCodeIssue(it),
          onNote: (msg) => {
            state0.notes = (state0.notes || "") + `\n${msg}`;
          },
        });
        if (forced.changed || forced.noted) {
          await persistDeliveryEvidence(repoPath, state0, notesBeforeForced);
          state0 = (await loadState(repoPath)) ?? state0;
        }
      }
      if (delivery.targets) {
        await logEvent(
          repoPath,
          `delivery round ${state0.round}: ${delivery.checked} dependencia(s) verificada(s) ` +
            `(${Object.entries(delivery.tally)
              .filter(([, v]) => v > 0)
              .map(([k, v]) => `${k}=${v}`)
              .join(", ")})`,
        );
      }
    } catch {
      /* best-effort: nunca bloquea next */
    }
  }
  const dry = isDryRun();
  const state = dry ? structuredClone(state0) : state0;
  const persist = () => (dry ? Promise.resolve() : saveState(repoPath, state));
  const log = (msg) => (dry ? Promise.resolve() : logEvent(repoPath, msg));
  // Si la fase no tiene tareas: si ya tuvo y están done, avanza; si no tuvo, se generan.
  const hasPhaseTasks = () =>
    state.tasks.some((t) => t.phase === state.phase && t.round === state.round);
  const noteBlocked = async () => {
    if (state.phase !== "implement") return;
    const blocked = blockedIssues(state);
    if (!blocked.length) return;
    state.notes =
      (state.notes || "") +
      `\nround ${state.round} implement: ${blocked.length} issue(s) bloqueada(s) por dependencias: ` +
      blocked.map((b) => `#${b.number}←[${(b.depends_on || []).join(",")}]`).join(" ");
    await log(
      `implement round ${state.round}: bloqueadas ${blocked.map((b) => `#${b.number}`).join(",")}`,
    );
  };
  let advancePreview = null;
  if (openTasks(state).length === 0) {
    // En implement, antes de avanzar: si hay issues newly reclamables (ola
    // desbloqueada al completarse una dependencia) o PRs del round sin pase de
    // feedback (#33), se emiten y NO se avanza.
    if (
      state.phase === "implement" &&
      (claimableIssues(state).length > 0 || pendingPrs(state).length > 0)
    ) {
      const n = await emitTasks(state, { dryRun: dry });
      if (n > 0)
        await log(
          `implement round ${state.round}: emitidas ${n} tarea(s) (olas desbloqueadas / feedback PR)`,
        );
    }
    if (state.status === "running" && openTasks(state).length === 0) {
      if (hasPhaseTasks()) {
        // Tareas fallidas no se re-claman, pero el avance no puede ser silencioso.
        const failed = failedTasks(state);
        if (failed.length) {
          state.notes =
            (state.notes || "") +
            `\nround ${state.round} ${state.phase}: ${failed.length} tarea(s) fallida(s): ${failed.map((f) => f.id).join(", ")}`;
          await log(
            `fase ${state.phase} (round ${state.round}) avanza con fallidas: ${failed.map((f) => f.id).join(", ")}`,
          );
        }
        await noteBlocked();
        advancePreview = await advance(state, {
          dryRun: dry,
          noIntake: flags("no-intake") !== undefined,
        });
      }
      // advance puede terminar la fábrica (status=done): entonces no se emite nada más.
      if (state.status === "running" && openTasks(state).length === 0 && !hasPhaseTasks()) {
        const n = await emitTasks(state, { dryRun: dry });
        if (n === 0) {
          await noteBlocked(); // fases mecánicas o sin contenido (issues, implement sin reclamables)
          advancePreview = await advance(state, {
            dryRun: dry,
            noIntake: flags("no-intake") !== undefined,
          });
        }
      }
    }
  }
  const open = openTasks(state);
  if (state.phase === "implement" && architectureEnabled(state)) {
    if (open.some((t) => !architectureTaskMatches(state, t)))
      throw Error("Unbound implementation work order");
    if (!dry && open.length) await verifyBoundIssue(state);
  }
  const failedNow = failedTasks(state).map((f) => ({ id: f.id, title: f.title }));
  const base = { dry_run: dry, ...(advancePreview ? { advance: advancePreview } : {}) };
  // #178: previsualización del orden roadmap en simulación (no muta nada).
  if (dry && state.phase === "implement") base.planning_preview = previewPlanOrder(state);
  if (state.phase === "implement" && state.status === "running") {
    const blockedNow = blockedIssues(state).map((b) => ({
      number: b.number,
      title: b.title,
      wave: b.wave ?? 0,
      depends_on: b.depends_on || [],
    }));
    if (blockedNow.length) base.blocked = blockedNow;
  }
  if (printPrompt) {
    const t = wantedId ? open.find((x) => x.id === wantedId) : open[0];
    if (!t) {
      console.error(
        wantedId
          ? `Tarea abierta no encontrada: ${wantedId}`
          : `Sin tareas abiertas (fase ${state.phase}).`,
      );
      process.exitCode = 3;
      return;
    }
    let prompt = t.prompt_preview ?? null;
    if (prompt === null) {
      try {
        prompt = await readFile(t.prompt_file, "utf8");
      } catch {
        /* pending */
      }
    }
    if (prompt === null) {
      console.error(`Sin prompt disponible para ${t.id}`);
      process.exitCode = 3;
      return;
    }
    await persist();
    process.stdout.write(prompt);
    return;
  }
  if (open.length === 0) {
    console.log(
      JSON.stringify(
        { status: state.status, phase: state.phase, tasks: [], failed: failedNow, ...base },
        null,
        2,
      ),
    );
    return;
  }
  const out = [];
  for (const t of open) {
    let prompt = t.prompt_preview ?? null;
    if (prompt === null) {
      try {
        prompt = await readFile(t.prompt_file, "utf8");
      } catch {
        /* pending */
      }
    }
    out.push({ id: t.id, phase: t.phase, title: t.title, status: t.status, prompt });
  }
  await persist();
  console.log(
    JSON.stringify(
      {
        status: state.status,
        round: state.round,
        phase: state.phase,
        tasks: out,
        failed: failedNow,
        ...base,
      },
      null,
      2,
    ),
  );
}

// Avanza la máquina de fases. Con dryRun NO muta el state recibido, NO guarda en
// disco y NO registra eventos: opera sobre un clon desechable y devuelve una
// previsualización explícita (incluidas las issues ficticias del draft). Así una
// simulación no puede dejar la fase `issues` por delante de una ejecución real.
async function advancePhase(state, { dryRun = isDryRun(), noIntake = false } = {}) {
  const work = dryRun ? structuredClone(state) : state;
  const preview = {
    dryRun,
    from: work.phase,
    to: work.phase,
    advanced: false,
    status: work.status,
    round: work.round,
    issues: [],
  };
  if (work.status === "done") return preview; // fábrica terminada: no avanza ni crea rondas extra
  let approvedDraftRaw, architectureDigest;
  if (["grill", "issues"].includes(work.phase) && architectureEnabled(work)) {
    const gate = await architectureGate(work, { includeDraft: work.phase === "issues" });
    if (gate?.status !== "signed") {
      preview.blocked = { reason: "architecture_contract_required" };
      return preview;
    }
    approvedDraftRaw = gate.draftRaw;
    architectureDigest = gate.digest;
  }
  if (work.phase === "issues") {
    const created = await createIssuesFromDraft(work, {
      approvedDraftRaw,
      architectureDigest,
      dryRun,
      persistState: dryRun ? async () => {} : () => saveState(work.repo_path, work),
    });
    preview.issues = created;
    preview.failures = created.failures;
    if (architectureEnabled(work) && (created.length !== 1 || created.failures?.length)) {
      preview.blocked = { reason: "architecture_issue_unbound" };
      return preview;
    }
    if (architectureEnabled(work) && !dryRun) await verifyBoundIssue(work);
    if (!dryRun) await logEvent(work.repo_path, `issues phase: ${created.length} issues`);
    // #27: con fallos transitorios pendientes de reintento la fase NO avanza; se
    // reintenta en la proxima pasada. Los fallos ya descartados (deterministas o
    // agotados) no bloquean: quedan registrados en notes/preview como resultado explícito.
    // #126: el gate excluye SOLO lo descartado (skipped). Un transitorio no-skipped
    // debe seguir bloqueando (fail-fast) hasta resolverse; filtrar por f.transient
    // aqui dejaria avanzar la fase con un transitorio pendiente.
    const retryable = (created.failures || []).filter((f) => !f.skipped);
    if (!dryRun && retryable.length > 0) {
      preview.to = "issues";
      preview.blocked = { reason: "issue_creation_retry", retryable: retryable.length };
      work.notes =
        (work.notes || "") +
        `\nissues phase: ${retryable.length} fallo(s) transitorio(s) pendiente(s) de reintento (fase sin avanzar)`;
      await saveState(work.repo_path, work);
      return preview;
    }
  }
  if (work.phase === "implement" && architectureEnabled(work)) {
    const b = architectureBinding(work);
    const prs = (work.prs || []).filter((p) => p.round === work.round);
    const task = prs.length === 1 && work.tasks.find((t) => t.id === prs[0].task_id);
    if (
      !b ||
      !task ||
      !architectureTaskMatches(work, task) ||
      task.status !== "done" ||
      prs[0].architecture_digest !== b.digest
    ) {
      preview.blocked = { reason: "architecture_delivery_required" };
      return preview;
    }
    if (!dryRun) await validateArchitecturePr(work, task, prs[0].number);
  }
  if (work.phase === "review") {
    // #349: parada por rendimientos decrecientes. Si el ledger no reporta
    // hallazgos materiales nuevos (P1/P2) en el round en curso, la fábrica
    // converge aunque queden rounds: no se abre otra ronda de descubrimiento.
    const convergence = auditSummary(work);
    if (convergence.converged) {
      work.status = "done";
      work.phase = "review";
      work.converged = true;
      work.converge_reason = convergence.reason;
      preview.to = "review";
      preview.status = "done";
      preview.converged = true;
      preview.reason = convergence.reason;
      preview.budget_remaining = convergence.budget.remaining;
      if (!dryRun) {
        await logEvent(
          work.repo_path,
          `factory converged tras round ${work.round}: ${convergence.reason}`,
        );
        await saveState(work.repo_path, work);
      }
      return preview;
    }
    if (work.round >= work.max_rounds) {
      // round se queda en max_rounds: done no debe dejar una ronda extra visible.
      work.status = "done";
      work.phase = "review";
      preview.to = "review";
      preview.status = "done";
      if (!dryRun) {
        await logEvent(work.repo_path, `factory done tras ${work.max_rounds} rounds`);
        await saveState(work.repo_path, work);
      }
      return preview;
    }
    work.round += 1;
    work.phase = "discover";
    preview.to = "discover";
    preview.round = work.round;
    preview.advanced = true;
    // #325: al arrancar el round, el checkout principal queda al dia con su remote.
    // En dry-run NO se ejecuta git: solo se anuncia en la preview (pureza de la simulacion).
    if (dryRun) {
      preview.sync = { planned: true, dry_run: true };
    } else {
      // stderr: el stdout del CLI es JSON y no puede contaminarse.
      const sync = await syncMainCheckout(work.repo_path, {
        log: (m) => process.stderr.write(`${m}\n`),
      });
      preview.sync = sync;
      const syncNote = sync.ok
        ? `${sync.before.slice(0, 7) || "unborn"}->${sync.after.slice(0, 7)}${sync.stashed ? " (stashed)" : ""}`
        : `aviso: ${sync.warnings.join("; ") || "sin sync"}`;
      await logEvent(work.repo_path, `round ${work.round} iniciado; sync checkout: ${syncNote}`);
      // #267: al entrar en la fase nueva del round, el inventory se refresca.
      if (!noIntake) await refreshInventoryOnPhaseEnter(work);
      await saveState(work.repo_path, work);
    }
    return preview;
  }
  // Semillas de usuario: al salir de plan, las "new" que ya existían cuando se emitió
  // el work order de plan pasan a "planned" (una idea añadida a mitad de round no se
  // marca como consumida: espera a la próxima fase plan). Al salir de grill, "planned"
  // -> "triaged" (ya superó la autocrítica). La deduplicación por título en la fase
  // issues evita duplicados si una idea llegara a re-planificarse.
  if (work.phase === "plan") {
    const planTask = (work.tasks || []).find((t) => t.phase === "plan" && t.round === work.round);
    const cutoff = planTask?.created_at;
    for (const s of work.seeds || []) {
      if (s.status === "new" && (!cutoff || s.created_at <= cutoff)) s.status = "planned";
    }
  }
  if (work.phase === "grill") {
    for (const s of work.seeds || []) if (s.status === "planned") s.status = "triaged";
  }
  const idx = PHASES.indexOf(work.phase);
  work.phase = PHASES[idx + 1] || PHASES[0];
  preview.to = work.phase;
  preview.advanced = true;
  if (!dryRun) {
    await logEvent(work.repo_path, `fase -> ${work.phase} (round ${work.round})`);
    // #267: entrar en una fase refresca el inventory (issues/PRs/Project abiertos)
    // para que plan/implement/review no trabajen con un snapshot obsoleto.
    // --no-intake lo omite para ejecuciones manuales. En dry-run nunca se llama a gh.
    if (!noIntake) await refreshInventoryOnPhaseEnter(work);
    await saveState(work.repo_path, work);
  }
  return preview;
}

// #349: toda salida de advance (y por extensión el JSON de `next`) expone
// converged/reason/budget_remaining, derivados del ledger. advancePhase puede
// fijarlos ya en el caso de parada por convergencia; aquí se completa el resto.
async function advance(state, opts = {}) {
  const preview = await advancePhase(state, opts);
  if (preview.converged === undefined) {
    // La convergencia se evalúa sobre el round EN CURSO (el del state entrante):
    // preview.round puede ya ser el siguiente round y falsearía la señal.
    const summary = auditSummary({
      ...state,
      status: preview.status ?? state.status,
    });
    preview.converged = summary.converged;
    preview.reason = summary.reason;
    preview.budget_remaining = summary.budget.remaining;
  }
  return preview;
}

async function cmdComplete() {
  const [taskId, ...extra] = rest;
  const state = need(await loadState(repoPath));
  const t = state.tasks.find((x) => x.id === taskId);
  if (!t) {
    console.error(`task ${taskId} no existe`);
    process.exit(1);
  }
  // #171: claim exclusivo por task; --attempt valida que este proceso lo posee.
  const attemptToken = flags("attempt");
  let claimKey = null;
  if (typeof attemptToken === "string") {
    const ck = flags("claim-key");
    claimKey = typeof ck === "string" ? ck : claimKeyForTask(t);
    try {
      await assertClaimCurrent(repoPath, claimKey, attemptToken);
    } catch (e) {
      console.error(`complete rechazado: ${e.message}`);
      process.exit(1);
    }
  }
  const fail = extra.includes("--fail");
  // Contract de la skill y de los work orders: cerrar "done" exige el informe
  // escrito en result_file. --force es la alternativa explícita y documentada.
  if (!fail && !extra.includes("--force") && !(await hasResult(t))) {
    console.error(
      `Sin informe utilizable en ${t.result_file} (no existe o esta vacio). Escribe el resultado de la tarea antes de cerrarla ` +
        `(o usa complete <repo> <taskId> --force como alternativa explícita).`,
    );
    process.exit(1);
  }
  // #348/F3: contrato de auditoría. Un informe no vacío NO basta para cerrar una
  // auditoría: la tarea de un eje declarado debe llevar las secciones de su eje y
  // al menos una evidencia `archivo:línea`; sin eje declarado (discover/review) se
  // exige al menos la evidencia. --fail y --force (alternativa explícita) omiten.
  if (!fail && !extra.includes("--force")) {
    const axis = resolveAuditAxis(t);
    if (axis || t.phase === "discover" || t.phase === "review") {
      let content = "";
      try {
        content = await readFile(t.result_file, "utf8");
      } catch {
        content = "";
      }
      const verdict = axis ? checkAuditContract(content, axis) : checkAuditReport(content);
      if (!verdict.ok) {
        const scope = axis ? `del eje "${axis}"` : "de auditoría (sin eje declarado)";
        console.error(
          `Contrato de auditoría ${scope} no satisfecho en ${t.result_file}: ${verdict.reasons.join("; ")}. ` +
            `Añade las secciones y la evidencia archivo:línea (o usa --force como alternativa explícita).`,
        );
        process.exit(1);
      }
    }
  }
  t.status = fail ? "failed" : "done";
  t.completed_at = new Date().toISOString();
  await logEvent(repoPath, `task ${taskId} -> ${t.status}`);
  await saveState(repoPath, state);
  // #171: liberar el claim si este proceso lo poseía
  if (claimKey) {
    await releaseClaim(repoPath, claimKey, attemptToken).catch(() => {});
  }
  const remaining = openTasks(state);
  console.log(
    JSON.stringify(
      {
        ok: true,
        task: taskId,
        status: t.status,
        open_in_phase: remaining.length,
        ...(claimKey ? { claim_released: claimKey } : {}),
      },
      null,
      2,
    ),
  );
}

// #131: solo se registran URLs de PR en github.com con forma canónica; cualquier otra
// cosa (otro dominio, rutas extra, números no numéricos) se rechaza antes de escribir state.
const PR_URL_RE = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/;

async function cmdPr() {
  const [taskId, urlArg] = rest;
  if (!taskId || !urlArg) {
    console.error("uso: node sf.mjs pr <repo> <taskId> <url-o-número-del-PR>");
    process.exit(2);
  }
  const state = need(await loadState(repoPath));
  const t = state.tasks.find((x) => x.id === taskId);
  if (!t) {
    console.error(`task ${taskId} no existe`);
    process.exit(1);
  }
  const m = /\/pull\/(\d+)/.exec(String(urlArg)) || /^(\d+)$/.exec(String(urlArg).trim());
  if (!m) {
    console.error(`No puedo extraer el número de PR de: ${urlArg}`);
    process.exit(1);
  }
  const number = Number(m[1]);
  let url;
  if (/^https?:\/\//i.test(urlArg)) {
    url = String(urlArg)
      .trim()
      .replace(/[?#].*$/, "");
    if (!PR_URL_RE.test(url)) {
      console.error(
        `URL de PR no válida: ${urlArg}. Esperada https://github.com/<owner>/<repo>/pull/<número> (sin rutas ni parámetros extra).`,
      );
      process.exit(1);
    }
  } else {
    url = state.repo ? `https://github.com/${state.repo}/pull/${number}` : "";
  }
  let architectureRegistration;
  if (architectureEnabled(state)) {
    if (
      state.phase !== "implement" ||
      url !== "https://github.com/" + state.repo + "/pull/" + number
    )
      throw Error(
        "Architecture PR must be registered during implementation in the target repository",
      );
    architectureRegistration = await validateArchitecturePr(state, t, number);
  }
  state.prs = state.prs || [];
  const entry = {
    number,
    url,
    round: state.round,
    task_id: taskId,
    recorded_at: nowIso(),
    ...(architectureRegistration ? { architecture_digest: architectureRegistration.digest } : {}),
  };
  const existing = state.prs.find((p) => Number(p.number) === number);
  // #266: persistir los campos reales del PR (head y status open/merged/closed).
  // Best-effort como la validación de mapeo (#324): sin gh o sin PR legible el
  // registro sigue adelante. Solo se asigna status cuando gh devuelve una señal
  // utilizable, para no pisar en re-registros un status ya sincronizado
  // (p.ej. merged); un PR nuevo sin señal arranca como "open".
  let prInfo = null;
  try {
    const slug0 = /^[\w.-]+\/[\w.-]+$/.test(state.repo || "") ? state.repo : null;
    if (slug0) prInfo = await getPrStatus(slug0, number);
  } catch {
    /* best-effort */
  }
  if (prInfo) {
    if (prInfo.head) entry.head = prInfo.head;
    if (prInfo.githubState || prInfo.mergedAt) entry.status = prStatusFromGh(prInfo);
  }
  if (!entry.status && !(existing && existing.status)) entry.status = "open";
  if (existing) Object.assign(existing, entry);
  else state.prs.push(entry);
  t.meta = { ...(t.meta || {}), pr: { number, url, round: state.round } };

  // #324: valida que el "Closes #N" del PR apunte a la issue que la tarea declara.
  // Best-effort: si no se puede leer el body o no hay keyword de cierre, el registro
  // sigue adelante sin validación (nunca bloquea el alta del PR).
  // #370: si getPrBody devuelve null (gh falló transitoriamente), no se borra ni
  // actualiza el mapping_warning: se conserva la senal de rounds previos.
  const target = existing || entry;
  let mapping = { ok: true, warning: null, closes: [], expected: null };
  let bodyRead = false;
  let body = null;
  try {
    const slug = /^[\w.-]+\/[\w.-]+$/.test(state.repo || "") ? state.repo : null;
    if (slug) {
      body = await getPrBody(slug, number);
      // #370: solo una lectura con exito real (string) permite borrar un warning
      // previo; con null el warning persiste (fallos transitorios de gh).
      if (typeof body === "string") {
        bodyRead = true;
        mapping = validateTaskPrMapping(t, body, slug);
      }
    }
  } catch {
    /* sin body utilizable: se omite la validación */
  }
  // Solo se persiste el diagnóstico cuando hay señal (closes detectados o mismatch).
  if (mapping.closes.length) target.closes = mapping.closes;
  if (bodyRead) {
    if (mapping.ok) delete target.mapping_warning;
    else target.mapping_warning = mapping.warning;
  }

  // #369: detecta si el body NO tiene keyword de cierre valido (GitHub solo cierra
  // issues con "Closes|Fixes|Resolves #N", no con "Implements" ni placeholders "Closes #").
  // Best-effort: sin body no se afirma nada. Por defecto solo avisa (no bloquea).
  const closeWarn = body !== null ? closingKeywordWarning(body) : null;
  if (closeWarn) {
    target.close_keyword_warning = closeWarn;
    // --require-close-keyword: opt-in para bloquear el alta si no hay keyword valido.
    if (flags("require-close-keyword")) {
      console.error(
        `ERROR: el body del PR #${number} no tiene keyword de cierre valido. ` +
          closeWarn +
          "\nCorrige con: gh pr edit " +
          number +
          " --body-file <file>",
      );
      process.exit(1);
    }
  } else if (body !== null) {
    delete target.close_keyword_warning;
  }

  await logEvent(repoPath, `PR #${number} registrado en ${taskId} (round ${state.round})`);
  if (!mapping.ok) {
    await logEvent(
      repoPath,
      `AVISO: mapeo task↔issue inconsistente en PR #${number} (${taskId}): ${mapping.warning}`,
    );
  }
  if (closeWarn) {
    await logEvent(repoPath, `AVISO: PR #${number} sin keyword de cierre valido: ${closeWarn}`);
  }
  await saveState(repoPath, state);
  // #127: aviso visible cuando 'sf pr' se usa fuera de la fase implement. El bucle solo
  // genera work orders de feedback (y cierre automatico de la issue) para PRs registrados
  // durante implement; registrar uno en otra fase no tiene sentido y no cerrara la issue.
  let notice;
  if (state.phase !== "implement") {
    notice =
      `Aviso: 'sf pr' se ejecuto en fase '${state.phase}', no en 'implement'. ` +
      "El bucle solo cierra la issue asociada cuando el PR se registra durante implement; " +
      "este PR queda registrado pero no producira feedback ni cierre automatico. " +
      "Ejecuta 'sf pr' desde la fase implement del round actual.";
    await logEvent(
      repoPath,
      `AVISO: PR #${number} registrado fuera de implement (fase ${state.phase})`,
    );
  }
  // El mismatch de mapeo (#324) se añade al aviso final si no bloqueó ya otro aviso.
  if (!mapping.ok) notice = notice ? `${notice} | ${mapping.warning}` : mapping.warning;
  // El aviso de close keyword (#369) se añade al notice.
  if (closeWarn) notice = notice ? `${notice} | ${closeWarn}` : closeWarn;
  console.log(
    JSON.stringify(
      {
        ok: true,
        task: taskId,
        pr: existing || entry,
        prs: state.prs.length,
        ...(notice ? { notice } : {}),
      },
      null,
      2,
    ),
  );
}

async function cmdSetStatus(next) {
  const state = need(await loadState(repoPath));
  if (next === "running") {
    const guard = startGuardError(state);
    if (guard) {
      console.error(guard);
      process.exit(1);
    }
  }
  state.status = next;
  // No re-emitir si la fase actual ya tuvo tareas (aunque estén todas done): next las cierra.
  const phaseHasTasks = state.tasks.some((t) => t.phase === state.phase && t.round === state.round);
  if (next === "running" && !openTasks(state).length && !phaseHasTasks) await emitTasks(state);
  await logEvent(repoPath, `status -> ${next}`);
  await saveState(repoPath, state);
  console.log(JSON.stringify({ ok: true, status: state.status, phase: state.phase }, null, 2));
}

async function cmdIssues() {
  const state0 = need(await loadState(repoPath));
  const dry = isDryRun();
  // Simulación aislada: el clon nunca se persiste ni genera eventos.
  const state = dry ? structuredClone(state0) : state0;
  let approvedDraftRaw, architectureDigest;
  if (architectureEnabled(state)) {
    const gate = await architectureGate(state, { includeDraft: true });
    if (state.phase !== "issues" || gate?.status !== "signed")
      throw Error("Architecture mode requires a signed contract and issues phase");
    approvedDraftRaw = gate.draftRaw;
    architectureDigest = gate.digest;
  }
  const created = await createIssuesFromDraft(state, {
    approvedDraftRaw,
    architectureDigest,
    dryRun: dry,
    persistState: () => (dry ? Promise.resolve() : saveState(state.repo_path, state)),
  });
  if (architectureEnabled(state) && (created.length !== 1 || created.failures?.length))
    throw Error("Architecture issue unbound");
  if (architectureEnabled(state) && !dry) await verifyBoundIssue(state);
  if (!dry) {
    await logEvent(repoPath, `issues manual: ${created.length}`);
    await saveState(repoPath, state);
  }
  console.log(
    JSON.stringify(
      {
        ok: true,
        dry_run: dry,
        created: created.length,
        urls: created,
        failures: created.failures,
      },
      null,
      2,
    ),
  );
}

// #370: republish de los depends_on de state.issues como blocked_by nativo para issues
// que NO pasaron por la fase issues (import con estructura de #333, issues manuales o
// adoptadas). Reutiliza la misma orquestación de la fase issues (syncNativeDependencies:
// persistBlockedBy idempotente por arista + reconciliación de dep_state); un fallo de gh
// por arista se registra en el tally/notes y no aborta el resto.
async function cmdSyncDeps() {
  const state = need(await loadState(repoPath));
  const notes = [];
  let dep;
  try {
    dep = await syncNativeDependencies(state, { runGh: gh, onNote: (m) => notes.push(m) });
  } catch (e) {
    console.error(JSON.stringify({ ok: false, error: redactSecrets(e.message) }, null, 2));
    process.exit(1);
  }
  await saveState(repoPath, state);
  const t = dep.tally || {};
  const tally = {
    linked: t.linked || 0,
    already: t.already || 0,
    external: t.external || 0,
    unsupported: t.unsupported || 0,
    cyclic: t.cyclic || 0,
    // syncNativeDependencies cuenta los fallos clasificados "error" bajo la key
    // `errors` (plural, ver tally inicializado en lib/dependencies.mjs); el
    // fallback a `error` (singular) es defensivo.
    errors: (t.error || 0) + (t.errors || 0),
    inaccessible: t.inaccessible || 0,
    unknown: t.unknown || 0,
    removed: t.removed || 0,
  };
  await logEvent(
    repoPath,
    `sync-deps: legacy=${dep.legacy} linked=${tally.linked} already=${tally.already} ` +
      `external=${tally.external} unsupported=${tally.unsupported} cyclic=${tally.cyclic} errors=${tally.errors}`,
  );
  console.log(
    JSON.stringify(
      { ok: true, legacy: dep.legacy, tally, notes, problems: dep.problems, cyclic: dep.cyclic },
      null,
      2,
    ),
  );
}

// #171: comandos de claims para runner/headless — adquirir, renovar, liberar y listar.
async function cmdClaim() {
  const key = rest.find((a) => !a.startsWith("--"));
  if (!key) {
    console.error("uso: node sf.mjs claim <repo> <key> [--owner OWNER] [--ttl SECONDS] [--dry]");
    process.exit(2);
  }
  if (isDryRun()) {
    const claims = await listClaims(repoPath);
    const cur = claims.find((c) => c.key === key);
    console.log(
      JSON.stringify(
        {
          ok: true,
          dry_run: true,
          key,
          would_acquire: !cur || cur.stale,
          current: cur || null,
        },
        null,
        2,
      ),
    );
    return;
  }
  const owner = typeof flags("owner") === "string" ? flags("owner") : `sf-cli:${process.pid}`;
  const ttlArg = flags("ttl");
  const ttl =
    typeof ttlArg === "string" && !Number.isNaN(Number(ttlArg)) ? Number(ttlArg) * 1000 : undefined;
  const result = await acquireClaim(repoPath, key, { owner, ttlMs: ttl });
  await logEvent(repoPath, `claim ${key} -> ${result.acquired ? "acquired" : "denied"}`);
  console.log(JSON.stringify(result, null, 2));
  if (!result.acquired) process.exitCode = 3;
}

async function cmdRenew() {
  const key = rest.find((a) => !a.startsWith("--"));
  if (!key) {
    console.error("uso: node sf.mjs renew <repo> <key> --attempt TOKEN [--ttl SECONDS]");
    process.exit(2);
  }
  const token = flags("attempt");
  if (typeof token !== "string") {
    console.error("renew requiere --attempt TOKEN");
    process.exit(2);
  }
  const ttlArg = flags("ttl");
  const ttl =
    typeof ttlArg === "string" && !Number.isNaN(Number(ttlArg)) ? Number(ttlArg) * 1000 : undefined;
  const result = await renewClaim(repoPath, key, token, { ttlMs: ttl });
  console.log(JSON.stringify(result, null, 2));
  if (!result.renewed) process.exitCode = 3;
}

async function cmdRelease() {
  const key = rest.find((a) => !a.startsWith("--"));
  if (!key) {
    console.error("uso: node sf.mjs release <repo> <key> --attempt TOKEN");
    process.exit(2);
  }
  const token = flags("attempt");
  if (typeof token !== "string") {
    console.error("release requiere --attempt TOKEN");
    process.exit(2);
  }
  const result = await releaseClaim(repoPath, key, token);
  if (result.released) await logEvent(repoPath, `claim ${key} -> released`);
  console.log(JSON.stringify(result, null, 2));
  if (!result.released) process.exitCode = 3;
}

async function cmdClaims() {
  const claims = await listClaims(repoPath);
  console.log(JSON.stringify({ ok: true, claims }, null, 2));
}

// #362: `notes <repo>` muestra state.notes; `--clean` aplica la política
// (dedupe project-add + rotación con techo, preservando bloqueos) y persiste
// si algo cambió. Comando de mantenimiento, no forma parte del bucle.
async function cmdNotes() {
  const state = await loadState(repoPath);
  const notes = state.notes || "";
  if (flags("clean") === undefined) {
    console.log(notes);
    return;
  }
  const result = cleanResolvedNotes(notes);
  if (result.changed) {
    state.notes = result.notes;
    await saveState(repoPath, state);
    await logEvent(repoPath, `notes cleaned: deduped ${result.deduped}, removed ${result.removed}`);
  }
  console.log(
    JSON.stringify(
      {
        ok: true,
        changed: result.changed,
        deduped: result.deduped,
        removed: result.removed,
        notes: result.notes,
      },
      null,
      2,
    ),
  );
}

async function cmdPrs() {
  const state = need(await loadState(repoPath));
  const slug = repoSlug(state);
  const targetBase = state.base_branch || "main";
  // Mapa PR → issue para ordenar el train por ola de dependencia.
  const issueByPr = new Map();
  for (const pr of state.prs || []) {
    const t = (state.tasks || []).find((x) => x.id === pr.task_id);
    const num = Number(t?.issue?.number ?? t?.meta?.issue?.number);
    const issue = (state.issues || []).find((i) => Number(i.number) === num);
    if (issue) issueByPr.set(Number(pr.number), issue);
  }
  const train = planPrTrain(state.prs || [], { issueByPr });
  const out = [];
  for (const item of train) {
    let readiness = { state: item.status === "open" ? "unknown" : item.status, reason: null };
    if (item.status === "open" && !isDryRun()) {
      readiness = await readPrReadiness(slug, item.number, { runGh: gh, targetBase });
    }
    const merge = planPrMerge(
      { ...readiness, pr: item.number },
      { autoMerge: state.auto_merge === true, repo: slug },
    );
    out.push({
      ...item,
      readiness: readiness.state,
      reason: readiness.reason ?? null,
      checks: readiness.checks ?? null,
      merge: merge.allowed
        ? { allowed: true, mode: merge.mode, args: ["gh", ...merge.args] }
        : { allowed: false, reason: merge.reason },
      rebase: planBehindRebase(readiness),
    });
  }
  console.log(JSON.stringify({ ok: true, target_base: targetBase, train: out }, null, 2));
}

// #401: `checks <repo>` — de solo lectura: estado de CI de los PRs abiertos de
// state.prs. Emite JSON válido; los errores transitorios de gh (rate limit, 504,
// red) se reintentan acotadamente y un fallo persistente de un PR se reporta en
// su campo error sin romper el comando ni escribir estado.
async function cmdChecks() {
  need(await loadState(repoPath));
  const result = await collectPrChecks(repoPath);
  console.log(JSON.stringify(result, null, 2));
}

// #177: merge de un PR con política explícita. Por defecto NO ejecuta: muestra
// el plan y exige --yes (manual) o --auto (auto-merge nativo opt-in). Nunca pasa
// --admin ni --no-verify: las reglas del repo son autoritativas.
async function cmdMerge() {
  const target = rest.find((a) => !a.startsWith("--"));
  if (!target) {
    console.error(
      "uso: node sf.mjs merge <repo> <pr> [--yes] [--auto] [--squash|--rebase] [--no-delete-branch]",
    );
    process.exit(2);
  }
  const number = Number(String(target).replace(/^.*\/pull\//, ""));
  if (!Number.isInteger(number) || number < 1) {
    console.error(`número de PR inválido: ${target}`);
    process.exit(1);
  }
  const state = need(await loadState(repoPath));
  const slug = repoSlug(state);
  const targetBase = state.base_branch || "main";
  const readiness = await readPrReadiness(slug, number, { runGh: gh, targetBase });
  const auto = flags("auto") !== undefined || state.auto_merge === true;
  const method = flags("squash") ? "squash" : flags("rebase") ? "rebase" : "merge";
  const deleteBranch = flags("no-delete-branch") === undefined;
  const plan = planPrMerge(
    { ...readiness, pr: number },
    { autoMerge: auto, method, deleteBranch, repo: slug },
  );
  if (!plan.allowed) {
    console.error(`merge rechazado: ${plan.reason}`);
    process.exitCode = 1;
    return;
  }
  const confirmed = flags("yes") !== undefined || flags("auto") !== undefined;
  if (!confirmed) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          dry_run: true,
          readiness: readiness.state,
          would_run: ["gh", ...plan.args],
          hint: "añade --yes (merge manual) o --auto (auto-merge nativo) para ejecutar",
        },
        null,
        2,
      ),
    );
    return;
  }
  await gh(plan.args);
  const sync = await syncPrStatuses(repoPath);
  console.log(
    JSON.stringify(
      { ok: true, merged: number, mode: plan.mode, statuses_updated: sync.updated },
      null,
      2,
    ),
  );
}

// #180: migración versionada del estado. --dry muestra el plan; sin --yes no
// escribe. Con --yes, guarda un backup redactado y aplica la migración. Nunca
// borra issues/tareas/seeds/PRs ni cambia status/phase/round.
async function cmdMigrate() {
  const state = need(await loadState(repoPath));
  const plan = planMigration(state);
  const summary = summarizeMigration(plan);
  if (!plan.needed) {
    console.log(
      JSON.stringify(
        { ok: true, schema: CURRENT_SCHEMA, ...summary, message: "ya migrado" },
        null,
        2,
      ),
    );
    return;
  }
  if (!isDryRun() && flags("yes") === undefined) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          dry_run: true,
          ...summary,
          conflicts: plan.conflicts,
          hint: "añade --dry para detalle o --yes para escribir backup y migrar",
        },
        null,
        2,
      ),
    );
    return;
  }
  if (isDryRun()) {
    console.log(
      JSON.stringify(
        { ok: true, dry_run: true, ...summary, changes: plan.changes, conflicts: plan.conflicts },
        null,
        2,
      ),
    );
    return;
  }
  const statePath = paths(repoPath).state;
  const backupPath = `${statePath}.bak-${Date.now()}`;
  const raw = await readFile(statePath, "utf8");
  // Mismos permisos que atomicWrite/events.log: el backup no debe ser legible
  // por otros usuarios locales (en Windows chmod es no-op; documentado).
  await writeFile(backupPath, redactSecrets(raw), { encoding: "utf8", mode: 0o600 });
  await chmod(backupPath, 0o600).catch(() => {});
  const { state: next, applied } = applyMigration(state);
  if (applied) await saveState(repoPath, next);
  await logEvent(
    repoPath,
    `schema migrate ${plan.from} -> ${CURRENT_SCHEMA} (backup ${backupPath})`,
  );
  console.log(
    JSON.stringify({ ok: true, applied, backup: backupPath, ...summarizeMigration(plan) }, null, 2),
  );
}

async function cmdProjections() {
  const state = need(await loadState(repoPath));
  const ids = parseProjectionIds(flags("ids") || process.env.SF_PROJECTIONS_IDS);
  const number = flags("pr");
  const evidence = number
    ? {
        round: state.round,
        advisoryOnly: true,
        reviews: [
          await collectProjectionReview({
            repoPath,
            repo: repoSlug(state),
            pr: Number(number),
            ids,
          }),
        ],
      }
    : await collectRoundProjections(state, { rawIds: ids.join(",") });
  await updateState(repoPath, (current) => {
    if (!current || current.round !== state.round || current.repo !== state.repo) return false;
    current.projections = evidence;
    return current;
  });
  console.log(JSON.stringify(evidence, null, 2));
}

async function cmdArchitecture() {
  const operation = rest[0] || "status";
  const state = need(await loadState(repoPath));
  if (operation === "enable") {
    if (!["discover", "plan", "grill"].includes(state.phase))
      throw Error("Enable architecture mode before issues");
    await updateState(repoPath, (current) => {
      if (
        !current ||
        current.round !== state.round ||
        !["discover", "plan", "grill"].includes(current.phase)
      )
        throw Error("Phase changed");
      current.architecture_required = true;
      return current;
    });
    console.log(JSON.stringify({ enabled: true, files: architecturePaths(state) }, null, 2));
    return;
  }
  if (operation === "intent") {
    // #453 deadlock fix: propose the structural intent plan BEFORE sealing.
    // Persists the plan next to the contract and prints its canonical digest
    // for the owner to review; the approval gate recomputes it later from the
    // persisted payload, so arbitrary digests can never be bound at prepare.
    const objective = flags("objective");
    if (typeof objective !== "string" || !objective.length)
      throw Error("architecture intent requires --objective <text>");
    const head = typeof flags("head") === "string" ? flags("head") : null;
    console.log(
      JSON.stringify(await proposeIntentArchitecture(state, { objective, head }), null, 2),
    );
    return;
  }
  if (operation === "prepare") {
    // #453: the sealed intent digest must match a persisted intent plan
    // (--intent-plan, or one previously proposed via `architecture intent`).
    // --intent-digest only confirms that recomputed digest; never derived
    // from a bare value, and never signed here.
    const intentPlan = typeof flags("intent-plan") === "string" ? flags("intent-plan") : null;
    const intentDigest =
      flags("intent-digest") || process.env.SF_ARCHITECTURE_INTENT_DIGEST || null;
    console.log(
      JSON.stringify(await prepareArchitecture(state, { intentPlan, intentDigest }), null, 2),
    );
    return;
  }
  if (operation === "approve") {
    console.log(JSON.stringify(await approveArchitecture(state), null, 2));
    return;
  }
  if (operation === "status") {
    console.log(
      JSON.stringify(
        {
          enabled: architectureEnabled(state),
          files: architecturePaths(state),
          gate: await architectureGate(state),
        },
        null,
        2,
      ),
    );
    return;
  }
  if (operation === "review") {
    if (!architectureEnabled(state) || state.phase !== "review")
      throw Error("Architecture review requires review phase");
    const result = await reviewArchitecture(state);
    await updateState(repoPath, (current) => {
      if (!current || current.round !== state.round || current.phase !== "review")
        throw Error("Phase changed");
      current.architecture_review = result;
      return current;
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  throw Error("architecture: enable | intent | prepare | approve | status | review");
}

// Manifiesto de continuación (#347): determinista y de solo lectura (no escribe
// estado, no llama a gh). `--json` devuelve el manifiesto; por defecto el texto
// listo para pegar como bootstrap de una sesión nueva.
async function cmdResume() {
  const state = need(await loadState(repoPath));
  if (flags("json")) {
    console.log(JSON.stringify(resumeManifest(state), null, 2));
    return;
  }
  console.log(resumeBootstrapPrompt(state));
}

async function main() {
  // Rechazo explícito ANTES de cualquier escritura: un comando sin previsualización
  // real no puede fingir que simula (antes start/pause/init/complete ignoraban la
  // bandera y mutaban el estado igualmente).
  if (isDryRun() && !DRY_COMMANDS.has(cmd)) {
    console.error(
      `--dry/--dry-run solo se admite en ${[...DRY_COMMANDS].join("/")}; '${cmd || "?"}' no tiene previsualizacion y mutaria el estado. ` +
        "Quita la bandera para ejecutar de verdad, o usa next <repo> --dry para previsualizar el proximo paso.",
    );
    process.exit(2);
  }
  switch (cmd) {
    case "serve": {
      const { startStandalone } = await import("./server.mjs");
      const { url, repo } = await startStandalone(["--repo", repoPath, ...rest]);
      console.log(`Software Factory panel: ${url}/ (repo ${repo})`);
      return;
    }
    case "init":
      return cmdInit();
    case "idea":
      return cmdIdea();
    case "intake":
      return cmdIntake();
    case "status":
      return cmdStatus();
    case "resume":
      return cmdResume();
    case "audit":
      return cmdAudit();
    case "projections":
      return cmdProjections();
    case "architecture":
      return cmdArchitecture();
    case "next":
      return cmdNext();
    case "complete":
      return cmdComplete();
    case "pr":
      return cmdPr();
    case "prs":
      return cmdPrs();
    case "checks":
      return cmdChecks();
    case "migrate":
      return cmdMigrate();
    case "merge":
      return cmdMerge();
    case "start":
      return cmdSetStatus("running");
    case "pause":
      return cmdSetStatus("paused");
    case "issues":
      return cmdIssues();
    case "sync-deps":
      return cmdSyncDeps();
    case "claim":
      return cmdClaim();
    case "renew":
      return cmdRenew();
    case "release":
      return cmdRelease();
    case "claims":
      return cmdClaims();
    case "notes":
      return cmdNotes();
    case "advance": {
      const s = need(await loadState(repoPath));
      const preview = await advance(s, {
        dryRun: isDryRun(),
        noIntake: flags("no-intake") !== undefined,
      });
      console.log(JSON.stringify({ ok: true, ...preview }, null, 2));
      return;
    }
    default:
      console.log(`sf.mjs — Software Factory runner
Comandos:
  init <repo> --repo owner/repo [--project NNN] [--project-owner owner] [--rounds 3] [--audit-budget N] [--harness copilot|claude|codex|opencode|gemini|vscode] [--model id] [--force]
      (sin --force no toca un estado existente; reiniciar es decision explicita)
  idea <repo> "texto"  (guarda una idea del usuario como semilla; la proxima fase plan
      la descompone en 1+ issues origin:user que pasan por grill/issues/implement igual
      que las de la auditoria; no lanza un round propio)
  architecture <repo> enable|prepare|status|review (opt-in single-PR signed topology contract)\n  projections <repo> --ids factory-ci[,other] [--pr N] (evidencia estructural advisory; CLI 0.4.0 instalado, sin trust)\n  intake <repo>  (detecta primero las capacidades del destino via el adapter capabilities
      (#168: projectsV2, issue types, custom fields; degrada a [] con nota si gh falla) y
      despues lee con gh el trabajo YA abierto del repo: issues abiertas, PRs abiertas
      e items del Project; lo guarda en state.inventory. Es de SOLO LECTURA y resiliente
      (una fuente que falla se degrada a [] con nota). discover/plan (round 1) lo usan para
      continuar un repo "a medias" y NO recrear issues existentes; para adoptar una issue
      abierta ya creada, pon su number real en el draft y issues la registra sin crear otra)
  audit <repo> [show] | record --axis <eje> --file <archivo[:línea]> [--severity P1|P2|P3]
      [--rule <regla>] [--issue N] [--force-audit --reason "<justificación>"]
      | update --fp <huella> --status fixed|wontfix|known
      (ledger de auditoría: huella estable eje|archivo|línea|regla. Un hallazgo ya
      registrado se devuelve como "known" y no debe generar una issue nueva; el canvas
      muestra cobertura por eje, presupuesto decreciente y señal de convergencia.
      #349: re-auditar un eje ya cubierto exige --force-audit --reason; advance
      converge cuando no hay hallazgos materiales (P1/P2) nuevos en el round)
  start|pause|status|next <repo>
      (next/advance refrescan el inventory automaticamente al entrar en cada fase (#267);
       --no-intake omite ese refresh para ejecuciones manuales)
  resume <repo> [--json]
      (manifiesto de continuación determinista y de solo lectura (#347): round/fase,
      issues abiertas por eje, cobertura y huecos del ledger, presupuesto restante y
      siguiente work order. --json devuelve el manifiesto; por defecto el texto listo
      para pegar como bootstrap de una sesion nueva tras un handoff. No re-audita los
      ejes ya cubiertos por el ledger y no escribe estado ni llama a gh)
  serve <repo> [--port N] [--allow-repo <ruta>] [--ticket-ttl-ms N]  (panel web standalone, alias de runner/server.mjs)
  complete <repo> <taskId> [--fail|--force] [--attempt TOKEN] [--claim-key KEY]
      (done exige informe no vacio en result_file; --force es la alternativa explicita.
       En auditorías — fase discover/review o tarea con eje (meta.axis o label
       audit:<eje>) — exige además el contrato por eje: secciones obligatorias +
       evidencia archivo:línea, determinista y sin LLM (#348, docs/audit-convergence.md))
       --attempt/--claim-key liberan el claim exclusivo de la task — solo runner)
  pr <repo> <taskId> <url-o-número>  (registra el PR abierto por una tarea de implement en
      state.prs y task.meta.pr; la fase implement emite entonces un work order de feedback
      por PR del round — un solo pase por PR y round — que consume reviews, comentarios e
      hilos de revisión sin resolver antes de cerrar la fase)
  prs <repo> [--dry]  (readiness del PR train en orden de ola + plan de merge y rebase;
      solo lectura: nunca mergea ni escribe estado)
  checks <repo>  (estado de CI de los PRs abiertos de state.prs: gh pr view
      statusCheckRollup+mergeable, checks normalizados a pass/fail/pending. Solo
      lectura: retry acotado en errores transitorios (rate limit, 5xx, red) y
      un PR que falle se reporta con error sin romper el comando)
  merge <repo> <pr> [--yes|--auto] [--squash|--rebase] [--no-delete-branch]
      (plan de merge con --repo explicito; SIN --yes/--auto solo imprime el comando.
      --auto usa auto-merge nativo opt-in. Nunca --admin ni --no-verify)
  issues <repo> [--dry|--dry-run]  (crea issues del draft + añade al Project; la simulacion
      no escribe en state.issues ni llama a gh: solo devuelve la previsualizacion)
  sync-deps <repo>  (#370: republish de los depends_on de state.issues como blocked_by
      nativo, para issues creadas fuera de la fase issues (import #333, manuales o
      adoptadas). Idempotente: las aristas ya publicadas cuentan como "already"; un fallo
      de gh por arista se registra y no aborta. Imprime tally JSON
      {linked, already, external, unsupported, cyclic, errors} y guarda dep_state)
  advance <repo> [--dry|--dry-run] (fuerza avance de fase; en simulacion solo previsualiza,
      NO avanza ni guarda: la fase real sigue intacta para la ejecucion posterior)
  claim <repo> <key> [--owner OWNER] [--ttl SECONDS] [--dry|--dry-run]
      (adquiere un claim exclusivo por issue/task; --dry devuelve info sin adquirir)
  renew <repo> <key> --attempt TOKEN [--ttl SECONDS]  (renueva el TTL del claim)
  release <repo> <key> --attempt TOKEN  (libera el claim; lo libera tambien el shutdown)
  claims <repo>  (lista todos los claims activos; comando de solo lectura)
  notes <repo> [--clean]  (#362: muestra state.notes; --clean aplica la política
      de notas — dedupe de project-add idénticas + rotación al límite con
      preservación de notas de bloqueo — y persiste solo si algo cambió)
  migrate <repo> [--dry|--dry-run] [--yes]
      (migra el estado al esquema vigente; --dry imprime el plan, sin --yes no escribe,
      con --yes guarda backup 0600 y aplica. Idempotente y no destructivo)
Simulacion: --dry y --dry-run son equivalentes y se admiten en next/advance/issues/prs/
  claim/claims/migrate (claims y prs son de solo lectura; migrate exige --yes para escribir).
  En seco operan sobre un clon aislado:
  no modifican state.json, events.log ni work orders. init/start/pause/complete/status
  rechazan la bandera (exit 2) sin escribir.
Produccion no tiene modo simulado: ninguna variable de entorno desvia las llamadas a
  gh. Las pruebas e2e simulan gh con un preload exclusivo de tests
  (test-support/fake-gh-preload.mjs, via NODE_OPTIONS=--import) que sustituye execFile en el
  proceso de prueba; los tests unitarios inyectan runGh.
Tareas --fail: no se re-claman; el fallo queda en status/notes/events.log.`);
  }
}

main().catch((e) => {
  console.error("ERROR:", e.message);
  process.exit(1);
});
