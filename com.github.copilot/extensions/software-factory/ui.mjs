// Copia vigilada: la fuente autoritativa es runner/lib/state.mjs (PHASES).
// El test de #32 (runner/test/ui-gaps.test.mjs) falla si ambas divergen.
const PHASES = ["discover", "plan", "grill", "issues", "implement", "review"];
const PHASE_LABELS = {
  discover: "Descubrimiento",
  plan: "Plan GSD",
  grill: "Grill-me",
  issues: "Issues + Project",
  implement: "Implementación",
  review: "Revisión/Auditoría",
};
const TASK_STATUSES = new Set(["pending", "awaiting_agent", "done", "failed"]);

// --- Tablero/grafo: fuente canónica runner/lib/graph.mjs (R3/#105) ------------
// El espejo display-only se eliminó: ui.mjs importa la derivación real y la
// re-exporta. http.mjs sirve graph.mjs en /runner/lib/graph.mjs (mismo origen,
// CSP 'self' ok) y expone /board, /graph y /order con la misma lógica server-side.
import {
  asDepList,
  blockedIssues,
  depSatisfied,
  deriveBoard,
  colsForWidth,
  graphLayout,
  issueColumn,
  mergeOrder,
} from "./runner/lib/graph.mjs";
// #414: validación de artefactos de evidencia Projections (misma fuente que el
// harness dry-run y sus tests; sin red, sin ejecución de HTML descargado).
import { parseEvidenceArtifact, normalizeEvidenceUrl } from "./runner/lib/projection-evidence.mjs";
// #179: vistas primarias (árbol de épicas, camino crítico, próxima acción).
import { issueTree, criticalPath, nextActions, leafProgress } from "./runner/lib/views.mjs";
// #350: ledger de auditoría y señal de convergencia (misma fuente que el runner).
import { AUDIT_AXES, auditSummary } from "./runner/lib/audit.mjs";
export { deriveBoard, graphLayout, colsForWidth };

// Estado de selección del master-detail «Por Issue» y del inspector del grafo.
// Vive en el módulo porque la selección es solo de presentación (no persiste).
let selectedIssueNumber = null;
let selectedNodeNumber = null;
// Último filtro aplicado al grafo: solo se desplaza el viewport cuando cambia.
let lastGraphFilter = "";

// #292: renderizado progresivo. Ventana de expansión por lista («Ver más»). Vive
// en el módulo (mismo patrón que selectedIssueNumber) porque la expansión es solo
// de presentación: sobrevive a los re-renders del poll y nunca requiere refetch.
const expandedLists = new Map();

// Topes visibles por superficie. Un repo grande ya no pinta cientos de nodos de
// un golpe: se pintan los primeros N y el resto bajo demanda del usuario.
const LIST_PAGE = {
  issues: 15,
  master: 15,
  board: 12,
  waves: 8,
  order: 20,
  inventory: 20,
};

// Solo para tests: limpia las ventanas expandidas entre casos.
export function resetExpandedLists() {
  expandedLists.clear();
}

// Pinta los primeros `pageSize` items + un botón «Ver más (X restantes)» que
// amplía la ventana client-side y re-renderiza. Devuelve cuántos items pintó.
function renderPaged(doc, container, items, key, pageSize, renderItem, rerender, focusRoot = null) {
  const shown = Math.max(expandedLists.get(key) ?? pageSize, pageSize);
  let rendered = 0;
  for (const item of items) {
    if (rendered >= shown) break;
    container.appendChild(renderItem(item, rendered));
    rendered += 1;
  }
  const remaining = items.length - rendered;
  if (remaining > 0) {
    const btn = doc.createElement("button");
    btn.type = "button";
    btn.className = "btn btn-secondary mini show-more";
    btn.textContent = `Ver más (${remaining} restantes)`;
    // Clave estable para que app.mjs restaure el foco tras cualquier re-render
    // (click o tick SSE), no solo tras este click.
    btn.setAttribute?.("data-focus-key", `more:${key}`);
    btn.addEventListener?.("click", () => {
      expandedLists.set(key, (expandedLists.get(key) ?? pageSize) + pageSize);
      rerender?.();
      // Accesibilidad/teclado: el botón pulsado desaparece con el re-render y el
      // foco caería a <body>. Se devuelve al nuevo «Ver más».
      // `focusRoot` es el contenedor estable (el paginado puede quedar detached).
      restorePagedFocus(focusRoot || container);
    });
    container.appendChild(btn);
  }
  return rendered;
}

// Devuelve el foco tras un re-render paginado al nuevo botón «Ver más» que
// contenga `root` (incluido él mismo). Tolerante a DOM mínimo (tests).
function restorePagedFocus(root) {
  try {
    const isMore = (el) =>
      el && typeof el.textContent === "string" && /^Ver más/.test(el.textContent);
    const walkEl = (el, out = []) => {
      if (!el) return out;
      if (isMore(el)) out.push(el);
      for (const child of el.children || []) walkEl(child, out);
      return out;
    };
    const found = walkEl(root);
    const target = found[found.length - 1];
    if (target && typeof target.focus === "function") target.focus();
  } catch {
    /* el foco es una mejora: nunca debe romper el render */
  }
}

const COLUMN_LABELS = {
  backlog: "Backlog",
  ready: "Listo",
  in_progress: "En curso",
  in_review: "En revisión",
  done: "Hecho",
};

// Índice de la franja de 6 fases según la columna kanban del issue.
const COLUMN_PHASE_INDEX = {
  backlog: 2,
  ready: 3,
  in_progress: 4,
  in_review: 5,
  done: 6,
};

export function createInitPayload({ repo, project, projectOwner, rounds, force }) {
  const payload = {
    repo,
    project,
    project_owner: projectOwner,
    rounds,
  };
  // #88: force solo viaja si está activo, para no alterar el contrato init existente.
  if (force) payload.force = true;
  return payload;
}

export function routeWithRepo(path, repo) {
  return repo ? `${path}?repo=${encodeURIComponent(repo)}` : path;
}

function appendEmpty(container, text, doc) {
  const element = doc.createElement("div");
  element.className = "empty";
  element.textContent = text;
  container.appendChild(element);
}

function issueHref(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

// Filtro global (#tabFilter): Tablero, Grafo y Orden lo leen al renderizar.
// Acepta número (con o sin «#») o texto del título. Vacío = sin filtro.
function filterQuery(doc) {
  const el = doc.getElementById("tabFilter");
  const raw = String(el?.value ?? "")
    .trim()
    .toLowerCase()
    .replace(/^#/, "");
  return raw || null;
}

function issueMatches(issue, q) {
  if (!q) return true;
  return (
    String(issue.number ?? "").includes(q) ||
    String(issue.title ?? "")
      .toLowerCase()
      .includes(q)
  );
}

export function renderGithub(result, doc = document) {
  // Contenido no confiable (títulos de terceros): siempre textContent; enlaces solo https.
  const issueList = doc.getElementById("ghIssues");
  issueList.replaceChildren();
  const issues = Array.isArray(result?.issues) ? result.issues : [];
  if (!issues.length) {
    appendEmpty(issueList, "Sin issues abiertas (pulsa «Actualizar GitHub»).", doc);
  }
  for (const issue of issues) {
    const row = doc.createElement("div");
    row.className = "issue";
    const href = issueHref(issue.url);
    const link = doc.createElement(href ? "a" : "span");
    if (href) {
      link.href = href;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
    }
    link.textContent = `#${String(issue.number ?? "")} ${String(issue.title ?? "")}`;
    row.appendChild(link);
    for (const label of Array.isArray(issue.labels) ? issue.labels : []) {
      const chip = doc.createElement("span");
      chip.className = "chip";
      chip.textContent = String(label);
      row.appendChild(chip);
    }
    issueList.appendChild(row);
  }

  const pullList = doc.getElementById("ghPulls");
  pullList.replaceChildren();
  const pulls = Array.isArray(result?.pulls) ? result.pulls : [];
  if (!pulls.length) {
    appendEmpty(pullList, "Sin PRs abiertos (pulsa «Actualizar GitHub»).", doc);
  }
  for (const pr of pulls) {
    const row = doc.createElement("div");
    row.className = "issue";
    const href = issueHref(pr.url);
    const link = doc.createElement(href ? "a" : "span");
    if (href) {
      link.href = href;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
    }
    link.textContent = `#${String(pr.number ?? "")} ${String(pr.title ?? "")}`;
    row.appendChild(link);
    const meta = doc.createElement("span");
    meta.className = "chip";
    const flags = [
      pr.isDraft ? "draft" : "",
      pr.mergeable === "CONFLICTING" ? "conflictos" : "",
      pr.checks && pr.checks !== "none" ? pr.checks : "",
    ].filter(Boolean);
    meta.textContent = flags.join(" · ") || "abierto";
    row.appendChild(meta);
    pullList.appendChild(row);
  }
}

// #129: state.tasks acumula TODOS los rounds (el runner no los borra al avanzar).
// La UI debe hablar del round en curso: contadores, pipeline, barra de progreso y
// lista de tareas filtran por task.round === state.round. Las tareas heredadas sin
// campo round (estado anterior al tracking) se consideran del round visible, para no
// vaciar el panel con state.json antiguos.
function currentRound(state) {
  const round = Number(state?.round);
  return Number.isFinite(round) ? round : null;
}

function inRound(task, round) {
  if (round === null) return true;
  const taskRound = Number(task?.round);
  return !Number.isFinite(taskRound) || taskRound === round;
}

// "Round 2/3" (o "Round 2" si max_rounds no es numérico); "" sin round conocido.
export function roundLabel(state) {
  const round = currentRound(state);
  if (round === null) return "";
  const max = Number(state?.max_rounds);
  return Number.isFinite(max) ? `Round ${round}/${max}` : `Round ${round}`;
}

// #350/#349: superficie de convergencia en el canvas. No decide nada por su
// cuenta: pinta el ledger que alimenta `sf audit record` y la derivación pura de
// audit.mjs (misma fuente que el CLI).
const AUDIT_AXIS_LABELS = {
  code: "Código",
  tests: "Tests",
  perf: "Rendimiento",
  security: "Seguridad",
  a11y: "Accesibilidad",
  ux: "UX/casos de uso",
  "feature-gap": "Features",
  docs: "Docs",
};
const CONVERGENCE_REASONS = {
  done: "Fábrica terminada",
  no_new_material_findings: "Sin hallazgos P1/P2 nuevos este round",
  auditing: "Auditando",
  no_evidence_yet: "Sin evidencia todavía",
};

function renderConvergence(state, doc) {
  const host = doc.getElementById("convergence");
  if (!host) return;
  const summary = auditSummary(state || {});
  const badge = doc.getElementById("convergenceBadge");
  if (badge) {
    badge.textContent = summary.converged ? "CONVERGIDA" : summary.stop ? "TOPE" : "EN CURSO";
    badge.className = `chip conv-${summary.converged ? "ok" : summary.stop ? "warn" : "live"}`;
  }

  host.replaceChildren();
  const { budget, findings } = summary;
  const head = doc.createElement("div");
  head.className = "conv-head";
  const reason = doc.createElement("span");
  reason.className = "conv-reason";
  reason.textContent = summary.converged
    ? CONVERGENCE_REASONS[summary.reason] || "Convergida"
    : summary.stop
      ? "Tope de hallazgos alcanzado: no se abre trabajo nuevo"
      : `${CONVERGENCE_REASONS[summary.reason] || "Auditando"} · round ${summary.round}`;
  head.appendChild(reason);
  const counter = doc.createElement("span");
  counter.className = "conv-budget-txt";
  counter.textContent = `${budget.used}/${budget.total} este round · quedan ${budget.remaining}`;
  head.appendChild(counter);
  host.appendChild(head);

  const bar = doc.createElement("div");
  bar.className = "conv-bar";
  bar.setAttribute?.("role", "progressbar");
  bar.setAttribute?.("aria-valuemin", "0");
  bar.setAttribute?.("aria-valuemax", String(budget.total));
  bar.setAttribute?.("aria-valuenow", String(Math.min(budget.used, budget.total)));
  bar.setAttribute?.("aria-label", "Hallazgos nuevos frente al presupuesto del round");
  const fill = doc.createElement("div");
  fill.className = "conv-bar-fill";
  if (fill.style)
    fill.style.width = `${Math.min(100, Math.round((budget.used / budget.total) * 100))}%`;
  bar.appendChild(fill);
  host.appendChild(bar);

  if (!findings.total) {
    appendEmpty(host, "Sin auditorías registradas todavía.", doc);
    return;
  }

  const axisRow = doc.createElement("div");
  axisRow.className = "conv-axes";
  for (const axis of AUDIT_AXES) {
    const stats = summary.axes[axis];
    if (!stats || !stats.total) continue;
    const chip = doc.createElement("span");
    chip.className = "chip conv-axis";
    chip.textContent = `${AUDIT_AXIS_LABELS[axis] || axis} ${stats.open}/${stats.total}`;
    chip.title = `${stats.total} hallazgo(s), ${stats.fixed} corregido(s)`;
    axisRow.appendChild(chip);
  }
  host.appendChild(axisRow);

  const latest = doc.createElement("div");
  latest.className = "conv-latest";
  for (const f of summary.latest) {
    const row = doc.createElement("div");
    row.className = "conv-finding";
    const sev = doc.createElement("span");
    sev.className = `chip conv-sev conv-sev-${f.severity.toLowerCase()}`;
    sev.textContent = f.severity;
    row.appendChild(sev);
    const where = doc.createElement("span");
    where.className = "conv-where";
    where.textContent = `${f.file}${f.line ? `:${f.line}` : ""} · ${f.rule}`;
    where.title = where.textContent;
    row.appendChild(where);
    const stateChip = doc.createElement("span");
    stateChip.className = "chip";
    stateChip.textContent = f.issue ? `#${f.issue}` : f.status;
    row.appendChild(stateChip);
    latest.appendChild(row);
  }
  host.appendChild(latest);
}

// #414: enlace externo de evidencia. Solo https hacia github.com (validado en
// la fuente canónica); el destino NUNCA se ejecuta bajo el origen de Canvas:
// se abre en pestaña nueva sin opener. Devuelve null si la URL es inválida
// (se degrada a nada visible, nunca se fabrica un enlace).
function evidenceLink(parent, href, text, doc) {
  let url = null;
  try {
    url = normalizeEvidenceUrl(href, "evidence");
  } catch {
    return null;
  }
  const link = doc.createElement("a");
  link.href = url;
  link.textContent = text;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  parent.appendChild(link);
  return link;
}

// Etiqueta legible de la caducidad de la evidencia (#413 lifecycle: la
// evidencia caducada no se presenta como actual).
const EXPIRY_LABELS = {
  current: "Vigente hasta",
  expiring: "Caduca pronto:",
  expired: "CADUCADA:",
  unknown: "Sin caducidad declarada.",
};

function renderProjections(state, doc) {
  const host = doc.getElementById("projectionsEvidence");
  if (!host) return;
  host.replaceChildren();
  const evidence = state?.projections;
  if (!evidence || evidence.round !== state.round || !Array.isArray(evidence.reviews) || !evidence.reviews.length) {
    appendEmpty(host, "Sin evidencia estructural para este round; no equivale a una revisión limpia.", doc);
    return;
  }
  for (const review of evidence.reviews.slice(0, 3)) {
    const row = doc.createElement("div");
    row.className = "conv-latest";
    const title = doc.createElement("div");
    title.className = "conv-head";
    const label = doc.createElement("strong");
    label.textContent = "PR #" + Number(review.pr) + " · " + (["findings", "incomplete", "no-structural-change"].includes(review.status) ? review.status : "incomplete");
    title.appendChild(label);
    if (/^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.][A-Za-z0-9_.-]*$/.test(review.repo || "") && Number.isSafeInteger(review.pr) && review.pr > 0) {
      const link = doc.createElement("a");
      link.href = "https://github.com/" + review.repo + "/pull/" + review.pr;
      link.textContent = "Abrir PR y artefactos";
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      title.appendChild(link);
    }
    row.appendChild(title);
    const binding = doc.createElement("div");
    binding.className = "conv-where";
    binding.textContent = /^[a-f0-9]{40}$/.test(review.base || "") && /^[a-f0-9]{40}$/.test(review.head || "") ? review.base.slice(0, 12) + ".." + review.head.slice(0, 12) : "SHA no verificado";
    row.appendChild(binding);
    // #414: si el runner adjunta enlaces de evidencia publicados por CI, se
    // muestran como enlaces externos validados (nunca se incrusta el HTML).
    const ev = review.evidence && typeof review.evidence === "object" ? review.evidence : null;
    if (ev) {
      if (ev.htmlArtifactUrl) evidenceLink(row, ev.htmlArtifactUrl, "Abrir evidencia HTML interactiva (enlace externo)", doc);
      if (ev.pngFallbackUrl) evidenceLink(row, ev.pngFallbackUrl, "PNG de respaldo (enlace externo)", doc);
      const fr = ev.freshness && typeof ev.freshness === "object" ? ev.freshness : null;
      if (fr && (fr.state === "expired" || fr.state === "expiring")) {
        const warn = doc.createElement("div");
        warn.className = "conv-where";
        warn.textContent = (EXPIRY_LABELS[fr.state] || "") + " " + String(fr.expiresAt || "") + (fr.state === "expired" ? " — regenerar contra los SHA actuales." : "");
        row.appendChild(warn);
      }
    }
    if (review.reason) {
      const reason = doc.createElement("div");
      reason.textContent = String(review.reason).slice(0, 140);
      row.appendChild(reason);
    }
    for (const p of (Array.isArray(review.projections) ? review.projections : []).slice(0, 3)) {
      const line = doc.createElement("div");
      line.className = "conv-finding";
      line.textContent = String(p.id).slice(0, 80) + " · +" + Number(p.counts?.added || 0) + " / −" + Number(p.counts?.removed || 0) + " / ~" + Number(p.counts?.modified || 0) + " · " + String(p.status).slice(0, 40);
      row.appendChild(line);
      for (const c of (Array.isArray(p.sample) ? p.sample : []).slice(0, 12)) {
        const change = doc.createElement("div");
        change.className = "conv-where";
        change.textContent = String(c.status).slice(0, 20) + ": " + String(c.id).slice(0, 120);
        row.appendChild(change);
      }
    }
    host.appendChild(row);
  }
  const hint = doc.createElement("p");
  hint.className = "empty";
  hint.textContent = "Advisory: evidencia de los SHA observados, no un permiso de merge. Revalidar si la PR cambia.";
  host.appendChild(hint);
}

// #414: panel reviewer-first. Carga un artefacto projections-dry-run/v1
// seleccionado por el reviewer, lo valida localmente (sin red, sin CLI) y
// renderiza enlace externo exacto al SHA bindeado, PNG de respaldo, estado de
// comparación, cobertura y caducidad. El HTML interactivo nativo NUNCA se
// ejecuta bajo el origen de Canvas: solo se enlaza (target=_blank,
// rel=noopener noreferrer). Devuelve {ok, artifact|error} para tests/consumidores.
export function renderEvidenceArtifact(text, doc = document) {
  const host = doc.getElementById("evidenceArtifact");
  if (!host) return { ok: false, error: "missing host" };
  host.replaceChildren();
  let artifact;
  try {
    artifact = parseEvidenceArtifact(text);
  } catch (err) {
    const message = String(err?.message || err);
    appendEmpty(host, "Artefacto de evidencia no válido: " + message.slice(0, 200), doc);
    return { ok: false, error: message };
  }
  const line = (value, cls = "conv-where") => {
    const el = doc.createElement("div");
    el.className = cls;
    el.textContent = String(value);
    host.appendChild(el);
    return el;
  };
  for (const review of artifact.reviews) {
    line("PR #" + review.pr + (artifact.repo ? " · " + artifact.repo : "") + " · " + review.status, "conv-head");
    line("SHA bindeados: " + review.base.slice(0, 12) + ".." + review.head.slice(0, 12) + " · modo " + artifact.mode + (artifact.generatedAt ? " · " + artifact.generatedAt : ""));
    if (review.reason) line("Motivo: " + review.reason);
    for (const p of review.projections) {
      line(p.id + " · " + p.status + " · cobertura " + p.before + "→" + p.after + " entidades · +" + p.counts.added + " / −" + p.counts.removed + " / ~" + p.counts.modified + (p.reason ? " · " + p.reason : ""), "conv-finding");
      for (const c of p.sample) line(c.status + ": " + c.id);
    }
  }
  const ev = artifact.evidence;
  if (ev.htmlArtifactUrl) {
    evidenceLink(host, ev.htmlArtifactUrl, "Abrir evidencia HTML interactiva (enlace externo)", doc);
  } else {
    line("El artefacto no incluye URL de HTML interactivo; pide a CI que publique el artefacto (docs/projections-review-artifacts.md).");
  }
  if (ev.pngFallbackUrl) evidenceLink(host, ev.pngFallbackUrl, "PNG de respaldo (enlace externo)", doc);
  const fr = ev.freshness;
  line((EXPIRY_LABELS[fr.state] || "Caducidad desconocida") + (fr.expiresAt ? " " + fr.expiresAt : "") + (fr.state === "expired" ? " — no usar como evidencia actual; regenerar contra los SHA actuales." : fr.state === "expiring" ? " — regenerar al renovar la PR." : ""));
  line("Advisory: evidencia de los SHA observados, no un permiso de merge. El HTML nativo nunca se ejecuta bajo el origen de Canvas; visor aislado sandboxed = extensión futura (githubnext/projections#876).", "empty");
  return { ok: true, artifact };
}

export function renderState(state, doc = document, closedNumbers = null) {
  const status = doc.getElementById("status");
  status.textContent = state?.status || "sin estado";
  status.className = `status ${state?.status || ""}`;
  doc.getElementById("round").textContent = state?.round
    ? `round ${state.round} / ${state.max_rounds}`
    : "";
  // Live dot y contadores del header (patrón agent-radar: color + animación de estado).
  // Defensivo: el doc puede no exponer esos ids (entornos de test mínimos).
  const tasks = Array.isArray(state?.tasks) ? state.tasks : [];
  const round = currentRound(state);
  const roundTasks = tasks.filter((task) => inRound(task, round));
  const live = doc.getElementById("live");
  if (live) live.className = `live ${state?.status || "off"}`;
  for (const [id, match] of [
    ["sWorking", (task) => task.status === "awaiting_agent"],
    ["sDone", (task) => task.status === "done"],
    ["sFailed", (task) => task.status === "failed"],
  ]) {
    const element = doc.getElementById(id);
    if (element) {
      element.textContent = String(roundTasks.filter(match).length);
      if (element.setAttribute) {
        element.setAttribute("title", round === null ? "tareas" : `tareas del round ${round}`);
      }
    }
  }

  const tasksByPhase = new Map();
  for (const task of roundTasks) {
    const phaseTasks = tasksByPhase.get(task.phase) || [];
    phaseTasks.push(task);
    tasksByPhase.set(task.phase, phaseTasks);
  }

  const pipeline = doc.getElementById("pipeline");
  pipeline.replaceChildren();
  const phaseIndex = state ? PHASES.indexOf(state.phase) : -1;
  for (const [index, phase] of PHASES.entries()) {
    const element = doc.createElement("div");
    element.className =
      "phase" +
      (state?.phase === phase ? " active" : "") +
      (state && index < phaseIndex ? " donep" : "");

    const label = doc.createElement("b");
    label.textContent = PHASE_LABELS[phase];
    element.appendChild(label);

    const phaseTasks = tasksByPhase.get(phase) || [];
    const count = doc.createElement("span");
    count.textContent = phaseTasks.length
      ? `${phaseTasks.filter((task) => task.status === "done").length}/${phaseTasks.length} tareas`
      : "—";
    element.appendChild(count);
    pipeline.appendChild(element);
  }

  // Barra de progreso de la fase actual: done/total de tareas del round actual.
  const progress = doc.getElementById("roundProgress");
  if (progress) {
    const phaseTasks = roundTasks.filter((task) => task.phase === state?.phase);
    if (state && phaseTasks.length) {
      const done = phaseTasks.filter((task) => task.status === "done").length;
      const pct = Math.round((done / phaseTasks.length) * 100);
      progress.hidden = false;
      progress.setAttribute?.("aria-valuenow", String(pct));
      const fill = doc.getElementById("roundProgressFill");
      if (fill?.style) fill.style.width = `${pct}%`;
      const text = doc.getElementById("roundProgressText");
      const prefix = roundLabel(state);
      if (text)
        text.textContent = `${prefix ? `${prefix} · ` : ""}${done}/${phaseTasks.length} tareas de la fase ${state.phase}`;
    } else {
      progress.hidden = true;
    }
  }

  const taskList = doc.getElementById("tasks");
  taskList.replaceChildren();
  const openTasks = roundTasks.filter((task) => task.phase === state?.phase);
  if (openTasks.length) {
    for (const task of openTasks) {
      const row = doc.createElement("div");
      row.className = "task";

      const dot = doc.createElement("span");
      const taskStatus = TASK_STATUSES.has(task.status) ? task.status : "pending";
      dot.className = `dot ${taskStatus}`;
      dot.ariaHidden = "true"; // el estado ya se lee en el texto id · status
      row.appendChild(dot);

      const title = doc.createElement("span");
      title.className = "t";
      title.textContent = String(task.title ?? "");
      row.appendChild(title);

      const id = doc.createElement("span");
      id.className = "id";
      id.textContent = `${String(task.id ?? "")} · ${String(task.status ?? "")}`;
      row.appendChild(id);
      taskList.appendChild(row);
    }
  } else {
    appendEmpty(
      taskList,
      state
        ? `Fase ${state.phase || "—"} sin tareas. Espera la siguiente fase o pulsa «Arrancar».`
        : "Sin fábrica iniciada: sin tareas todavía. Asigna la carpeta y pulsa «Arrancar».",
      doc,
    );
  }

  const issueList = doc.getElementById("issues");
  issueList.replaceChildren();
  const issues = Array.isArray(state?.issues) ? state.issues : [];
  if (issues.length) {
    // #292: renderizado progresivo — fila + chips de ola/dependencias/estado en una
    // sola pasada; los 15 primeros visibles y «Ver más» amplía sin refetch.
    renderPaged(
      doc,
      issueList,
      issues,
      "pipeline-issues",
      LIST_PAGE.issues,
      (issue) => {
        const row = doc.createElement("div");
        row.className = "issue";
        const href = issueHref(issue.url);
        const link = doc.createElement(href ? "a" : "span");
        if (href) {
          link.href = href;
          link.target = "_blank";
          link.rel = "noopener noreferrer";
        }
        link.textContent = `#${String(issue.number ?? "")} ${String(issue.title ?? "")}`;
        link.title = link.textContent;
        row.appendChild(link);
        if (Number.isFinite(Number(issue.wave))) {
          const chip = doc.createElement("span");
          chip.className = "chip";
          chip.textContent = `W${Number(issue.wave)}`;
          row.appendChild(chip);
        }
        for (const d of Array.isArray(issue.depends_on) ? issue.depends_on : []) {
          const chip = doc.createElement("span");
          chip.className = "chip";
          chip.textContent = `←#${Number(d)}`;
          row.appendChild(chip);
        }
        const col = issueColumn(state || {}, issue, closedNumbers || new Set());
        const statusChip = doc.createElement("span");
        statusChip.className = `chip col-chip-${col}`;
        statusChip.textContent = COLUMN_LABELS[col] || col;
        row.appendChild(statusChip);
        return row;
      },
      () => renderState(state, doc, closedNumbers),
    );
  } else {
    appendEmpty(issueList, "Ninguna todavía.", doc);
  }

  // Ideas del usuario (semillas). Se muestra solo si el contenedor existe: los tests
  // de render usan un doc mínimo sin este id y no deben romperse.
  const seedList = doc.getElementById("seeds");
  if (seedList) {
    seedList.replaceChildren();
    const seeds = Array.isArray(state?.seeds) ? state.seeds : [];
    if (seeds.length) {
      // Escala: las semillas se acumulan toda la vida del repo; se paginan.
      const rerender = () => renderState(state, doc, closedNumbers);
      renderPaged(
        doc,
        seedList,
        seeds,
        "seeds",
        10,
        (seed) => {
          const row = doc.createElement("div");
          row.className = "issue";
          const label = doc.createElement("span");
          label.textContent = `[${String(seed.status ?? "new")}] ${String(seed.text ?? "")}`;
          row.appendChild(label);
          return row;
        },
        rerender,
      );
    } else {
      appendEmpty(seedList, "Ninguna idea todavía.", doc);
    }
  }

  renderProjections(state, doc);
  renderConvergence(state, doc);
  renderDecisionQueue(state, doc, closedNumbers);
  renderRunningNow(state, doc);
  renderIssueMasterDetail(state, doc, closedNumbers);
  renderBoardView(state, doc, closedNumbers);
  renderGraphView(state, doc);
  renderWavesView(state, doc);
  renderOrderView(state, doc);

  // Ingesta del repo: snapshot de trabajo abierto (issues/PRs/Project). Solo si el
  // contenedor existe (los tests de render usan un doc mínimo sin este id).
  const invEl = doc.getElementById("inventory");
  if (invEl) {
    invEl.replaceChildren();
    const inv = state?.inventory;
    if (inv) {
      const issues = Array.isArray(inv.issues) ? inv.issues : [];
      const prs = Array.isArray(inv.prs) ? inv.prs : [];
      const project = Array.isArray(inv.project) ? inv.project : [];
      const head = doc.createElement("div");
      head.className = "issue";
      head.textContent = `Issues abiertas: ${issues.length} · PRs abiertas: ${prs.length} · Items Project: ${project.length}`;
      invEl.appendChild(head);
      // #292: inventario transparente — 20 filas visibles + «Ver más», y si el
      // límite de gh (200) se alcanzó, inv.notes trae el aviso de truncado.
      renderPaged(
        doc,
        invEl,
        issues,
        "inventory-issues",
        LIST_PAGE.inventory,
        (it) => {
          const row = doc.createElement("div");
          row.className = "issue";
          row.textContent = `#${it.number} ${it.title}`;
          return row;
        },
        () => renderState(state, doc, closedNumbers),
      );
      renderPaged(
        doc,
        invEl,
        prs,
        "inventory-prs",
        LIST_PAGE.inventory,
        (pr) => {
          const row = doc.createElement("div");
          row.className = "issue";
          row.textContent = `PR #${pr.number} ${pr.title}`;
          return row;
        },
        () => renderState(state, doc, closedNumbers),
      );
      if (inv.notes) {
        const note = doc.createElement("div");
        note.className = "inv-note";
        note.textContent = inv.notes.trim();
        invEl.appendChild(note);
      }
    } else {
      appendEmpty(invEl, "Sin ingesta todavía (pulsa Ingestar repo).", doc);
    }
  }
}

function makeLink(doc, text, url, className) {
  const href = issueHref(url);
  const el = doc.createElement(href ? "a" : "span");
  if (href) {
    el.href = href;
    el.target = "_blank";
    el.rel = "noopener noreferrer";
  }
  el.textContent = text;
  if (className) el.className = className;
  return el;
}

function makePill(doc, text, kind) {
  const el = doc.createElement("span");
  el.className = `pill${kind ? ` pill-${kind}` : ""}`;
  el.textContent = text;
  return el;
}

// Cola de decisión del Centro: qué necesita un humano ahora (fallidos, PRs en
// revisión, issues bloqueados por dependencias). Solo lectura + enlace a GitHub.
function renderDecisionQueue(state, doc, closedNumbers = null) {
  const host = doc.getElementById("decisionQueue");
  if (!host) return;
  host.replaceChildren();
  const tasks = Array.isArray(state?.tasks) ? state.tasks : [];
  const issues = Array.isArray(state?.issues) ? state.issues : [];
  const cards = [];
  for (const task of tasks.filter((t) => t.status === "failed")) {
    cards.push({
      kind: "error",
      pill: "Fallido · requiere decisión",
      title: String(task.title ?? task.id ?? "tarea"),
      desc: `Fase ${String(task.phase ?? "—")}. Revisa el log y arranca de nuevo para reencolar.`,
    });
  }
  // Escala/prioridad: «bloqueado por dependencia» no es una decisión humana — se
  // libera sola cuando se entrega el bloqueador. Antes generaba una tarjeta por issue
  // (180 en un repo de 500, ocupando toda la cola) y enterraba las decisiones reales.
  const blocked = blockedIssues(state || {});
  if (blocked.length) {
    const sample = blocked
      .slice(0, 3)
      .map((i) => `#${Number(i.number)}`)
      .join(", ");
    cards.push({
      kind: "secondary",
      pill: `Bloqueado · ${blocked.length} issue(s)`,
      title: `${blocked.length} issue(s) esperan a sus dependencias`,
      desc: `Se liberan solas al entregarse (${sample}${blocked.length > 3 ? ", …" : ""}). Detalle por ola en «Olas y merge».`,
    });
  }
  const closed = closedNumbers || new Set();
  for (const issue of issues) {
    if (issueColumn(state || {}, issue, closed) === "in_review") {
      cards.push({
        kind: "tertiary",
        pill: "En revisión · PR lista",
        title: `#${Number(issue.number)} ${String(issue.title ?? "")}`,
        desc: `Wave ${Number(issue.wave ?? 0)} · auditoría final y merge del tren.`,
        url: issue.url,
      });
    }
  }
  if (!cards.length) {
    appendEmpty(host, "Nada esperando decisión: la fábrica avanza sola.", doc);
    return;
  }
  for (const card of cards.slice(0, 8)) {
    const el = doc.createElement("article");
    el.className = `decision-card decision-${card.kind}`;
    el.appendChild(makePill(doc, card.pill, card.kind));
    const title = doc.createElement("b");
    title.textContent = card.title;
    el.appendChild(title);
    const desc = doc.createElement("span");
    desc.className = "decision-desc";
    desc.textContent = card.desc;
    el.appendChild(desc);
    if (card.url)
      el.appendChild(makeLink(doc, "Abrir en GitHub", card.url, "btn btn-secondary mini"));
    host.appendChild(el);
  }
  // Escala: la cola no trunca en silencio; el operador sabe que hay más.
  const hidden = cards.length - Math.min(cards.length, 8);
  if (hidden > 0) {
    const more = doc.createElement("p");
    more.className = "hint decision-more";
    more.textContent = `… y ${hidden} decisión(es) más sin mostrar (ver «Por Issue»).`;
    host.appendChild(more);
  }
}

// «En ejecución ahora»: tareas activas del phase actual (awaiting_agent primero).
function renderRunningNow(state, doc) {
  const host = doc.getElementById("runningNow");
  if (!host) return;
  host.replaceChildren();
  const tasks = Array.isArray(state?.tasks) ? state.tasks : [];
  const running = tasks
    .filter((t) => t.status === "awaiting_agent" || t.status === "pending")
    .filter((t) => !state?.phase || t.phase === state.phase)
    .sort(
      (a, b) => (a.status === "awaiting_agent" ? -1 : 1) - (b.status === "awaiting_agent" ? -1 : 1),
    );
  if (!running.length) {
    appendEmpty(host, "Nada en ejecución ahora. Pulsa «Arrancar» en el pipeline.", doc);
    return;
  }
  for (const task of running.slice(0, 6)) {
    const row = doc.createElement("div");
    row.className = "running-row";
    const dot = doc.createElement("span");
    dot.className = `dot ${TASK_STATUSES.has(task.status) ? task.status : "pending"}`;
    dot.ariaHidden = "true";
    row.appendChild(dot);
    const title = doc.createElement("b");
    title.textContent = String(task.title ?? task.id ?? "");
    row.appendChild(title);
    const meta = doc.createElement("span");
    meta.className = "running-meta";
    meta.textContent = `${String(task.phase ?? "")} · ${String(task.status ?? "")}`;
    row.appendChild(meta);
    host.appendChild(row);
  }
}

// Master-detail «Por Issue»: lista clicable + panel de detalle del issue elegido.
function renderIssueMasterDetail(state, doc, closedNumbers = null) {
  const list = doc.getElementById("issueList");
  const detail = doc.getElementById("issueDetail");
  if (!list || !detail) return;
  list.replaceChildren();
  detail.replaceChildren();
  const issues = (Array.isArray(state?.issues) ? state.issues : [])
    .filter((i) => Number.isFinite(Number(i.number)))
    .sort((a, b) => (a.wave ?? 0) - (b.wave ?? 0) || a.number - b.number);
  if (!issues.length) {
    appendEmpty(list, "Sin issues. Espera la fase issues.", doc);
    appendEmpty(detail, "Selecciona un issue para ver su detalle.", doc);
    return;
  }
  const closed = closedNumbers || new Set();
  const byNumber = new Map(issues.map((i) => [Number(i.number), i]));
  if (!selectedIssueNumber || !byNumber.has(selectedIssueNumber)) {
    selectedIssueNumber = Number(issues[0].number);
  }
  // #292: lista «Por Issue» progresiva — 15 visibles + «Ver más».
  renderPaged(
    doc,
    list,
    issues,
    "issue-master",
    LIST_PAGE.master,
    (issue) => {
      const n = Number(issue.number);
      const col = issueColumn(state || {}, issue, closed);
      const row = doc.createElement("div");
      row.className = `issue-row${n === selectedIssueNumber ? " selected" : ""}`;
      row.setAttribute?.("role", "button");
      row.tabIndex = 0;
      const num = doc.createElement("span");
      num.className = "ir-num";
      num.textContent = `#${n}`;
      row.appendChild(num);
      const title = doc.createElement("span");
      title.className = "ir-title";
      title.textContent = String(issue.title ?? "");
      title.title = title.textContent;
      row.appendChild(title);
      row.appendChild(makePill(doc, `W${Number(issue.wave ?? 0)}`, "wave"));
      row.appendChild(makePill(doc, COLUMN_LABELS[col] || col, `col-${col}`));
      const select = () => {
        selectedIssueNumber = n;
        renderIssueMasterDetail(state, doc, closed);
      };
      row.addEventListener?.("click", select);
      row.addEventListener?.("keydown", (ev) => {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          select();
        }
      });
      return row;
    },
    () => renderIssueMasterDetail(state, doc, closed),
  );

  const issue = byNumber.get(selectedIssueNumber);
  const n = selectedIssueNumber;
  const col = issueColumn(state || {}, issue, closed);
  const head = doc.createElement("div");
  head.className = "detail-head";
  const meta = doc.createElement("span");
  meta.className = "mono";
  meta.textContent = `#${n} · Wave ${Number(issue.wave ?? 0)}`;
  head.appendChild(meta);
  head.appendChild(makePill(doc, COLUMN_LABELS[col] || col, `col-${col}`));
  detail.appendChild(head);
  const title = doc.createElement("b");
  title.className = "detail-title";
  title.textContent = String(issue.title ?? "");
  detail.appendChild(title);

  // Franja de 6 fases: hechas (tertiary), actual (secondary), pendientes.
  const strip = doc.createElement("div");
  strip.className = "phase-strip";
  strip.setAttribute?.("aria-label", "Progreso del issue por fase");
  const activeIdx = COLUMN_PHASE_INDEX[col] ?? 0;
  for (let i = 0; i < PHASES.length; i++) {
    const seg = doc.createElement("span");
    seg.className = i < activeIdx ? "seg done" : i === activeIdx ? "seg active" : "seg";
    seg.title = PHASE_LABELS[PHASES[i]];
    strip.appendChild(seg);
  }
  detail.appendChild(strip);

  const cols = doc.createElement("div");
  cols.className = "detail-cols";
  const req = doc.createElement("div");
  const reqHead = doc.createElement("h4");
  reqHead.textContent = "Requiere completado antes";
  req.appendChild(reqHead);
  const deps = Array.isArray(issue.depends_on) ? issue.depends_on : [];
  if (!deps.length) appendEmpty(req, "Sin dependencias: arranca cuando la ola lo pida.", doc);
  for (const d of deps) {
    const depIssue = byNumber.get(Number(d));
    const done = depSatisfied(state || {}, d);
    const row = doc.createElement("div");
    row.className = "dep-row";
    const label = doc.createElement("span");
    label.textContent = depIssue
      ? `#${Number(d)} ${String(depIssue.title ?? "")}`
      : `#${Number(d)}`;
    row.appendChild(label);
    row.appendChild(makePill(doc, done ? "Hecha" : "Pendiente", done ? "tertiary" : "secondary"));
    req.appendChild(row);
  }
  cols.appendChild(req);
  const unlocks = doc.createElement("div");
  const unlocksHead = doc.createElement("h4");
  unlocksHead.textContent = "Habilita a continuación";
  unlocks.appendChild(unlocksHead);
  const unlocksList = issues.filter((i) => asDepList(i.depends_on).some((d) => Number(d) === n));
  if (!unlocksList.length) appendEmpty(unlocks, "No desbloquea ningún issue pendiente.", doc);
  for (const i of unlocksList) {
    const row = doc.createElement("div");
    row.className = "dep-row";
    const label = doc.createElement("span");
    label.textContent = `#${Number(i.number)} ${String(i.title ?? "")}`;
    row.appendChild(label);
    row.appendChild(makePill(doc, `W${Number(i.wave ?? 0)}`, "wave"));
    unlocks.appendChild(row);
  }
  cols.appendChild(unlocks);
  detail.appendChild(cols);
  if (issue.url)
    detail.appendChild(makeLink(doc, "Abrir en GitHub", issue.url, "btn btn-secondary mini"));
}

// Swimlanes por olas (pestaña Olas y merge): una fila por ola con sus issues.
function renderWavesView(state, doc, closedNumbers = null) {
  const host = doc.getElementById("waves");
  if (!host) return;
  host.replaceChildren();
  const q = filterQuery(doc);
  const blocks = mergeOrder(state || {})
    .map((b) => ({
      wave: b.wave,
      issues: q ? b.issues.filter((i) => issueMatches(i, q)) : b.issues,
    }))
    .filter((b) => b.issues.length);
  if (!blocks.length) {
    appendEmpty(host, "Sin olas todavía: el plan GSD las asigna en la fase issues.", doc);
    return;
  }
  const closed = closedNumbers || new Set();
  for (const { wave, issues } of blocks) {
    const lane = doc.createElement("div");
    lane.className = "wave-lane";
    const head = doc.createElement("h4");
    head.textContent = `Wave ${wave}`;
    head.appendChild(makePill(doc, `${issues.length} en paralelo`, "wave"));
    lane.appendChild(head);
    const cards = doc.createElement("div");
    cards.className = "wave-cards";
    // #292: una ola con decenas de issues no pinta todo de un golpe.
    renderPaged(
      doc,
      cards,
      issues,
      `waves-${wave}`,
      LIST_PAGE.waves,
      (issue) => {
        const card = doc.createElement("div");
        card.className = "wcard";
        const num = doc.createElement("span");
        num.className = "ir-num";
        num.textContent = `#${Number(issue.number)}`;
        card.appendChild(num);
        const title = doc.createElement("span");
        title.className = "ir-title";
        title.textContent = String(issue.title ?? "");
        card.appendChild(title);
        card.appendChild(
          makePill(
            doc,
            COLUMN_LABELS[issueColumn(state || {}, issue, closed)] || "",
            `col-${issueColumn(state || {}, issue, closed)}`,
          ),
        );
        return card;
      },
      () => renderState(state, doc, closedNumbers),
    );
    lane.appendChild(cards);
    host.appendChild(lane);
  }
}

function renderBoardView(state, doc, closedNumbers) {
  const host = doc.getElementById("board");
  if (!host) return;
  const q = filterQuery(doc);
  const board = deriveBoard(state || {}, closedNumbers);
  host.replaceChildren();
  for (const col of board.columns) {
    const section = doc.createElement("div");
    section.className = `col col-${col.key}`;
    const head = doc.createElement("h3");
    const cards = q ? col.cards.filter((card) => issueMatches(card, q)) : col.cards;
    head.textContent = `${col.label} (${cards.length})`;
    section.appendChild(head);
    // #292: columna kanban progresiva — 12 tarjetas visibles + «Ver más».
    renderPaged(
      doc,
      section,
      cards,
      `board-${col.key}`,
      LIST_PAGE.board,
      (card) => {
        const el = doc.createElement("div");
        el.className = "card";
        const href = issueHref(card.url);
        const link = doc.createElement(href ? "a" : "span");
        if (href) {
          link.href = href;
          link.target = "_blank";
          link.rel = "noopener noreferrer";
        }
        link.textContent = `#${card.number} ${card.title}`;
        el.appendChild(link);
        const chips = [`W${card.wave}`];
        for (const d of card.depends_on) chips.push(`←#${d}`);
        for (const text of chips) {
          const chip = doc.createElement("span");
          chip.className = "chip";
          chip.textContent = text;
          el.appendChild(chip);
        }
        return el;
      },
      () => renderState(state, doc, closedNumbers),
    );
    if (!cards.length) appendEmpty(section, "—", doc);
    host.appendChild(section);
  }
}

const SVG_NS = "http://www.w3.org/2000/svg";

// #179: resumen accionable encima del grafo (próxima issue, slot activo,
// bloqueos con motivo y progreso de hojas entregadas).
function renderGraphNext(state, doc) {
  const host = doc.getElementById("graphNext");
  if (!host) return;
  host.replaceChildren();
  const summary = nextActions(state);
  const progress = leafProgress(Array.isArray(state?.issues) ? state.issues : []);
  if (summary.active) {
    host.appendChild(makePill(doc, `En curso: #${summary.active.issue ?? "?"}`, "wave"));
  }
  if (summary.next) {
    host.appendChild(makePill(doc, `Siguiente: #${summary.next.number}`, "wave"));
  }
  host.appendChild(makePill(doc, `Hojas entregadas ${progress.done}/${progress.total}`, "wave"));
  if (summary.blocked.length) {
    const list = doc.createElement("ul");
    list.className = "graph-blocked";
    const visible = summary.blocked.slice(0, 8);
    for (const blocked of visible) {
      const item = doc.createElement("li");
      item.textContent = `#${blocked.number} (ola ${blocked.wave}): ${blocked.reason || "bloqueada"}`;
      list.appendChild(item);
    }
    const hidden = summary.blocked.length - visible.length;
    if (hidden > 0) {
      const item = doc.createElement("li");
      item.className = "more";
      item.textContent = `… y ${hidden} más (ver panel «Olas y merge»).`;
      list.appendChild(item);
    }
    host.appendChild(list);
  }
}

// #179: árbol de épicas → fases → hojas. La jerarquía NO altera el DAG; es una
// vista distinta de las mismas issues.
// #179/#escala: el árbol se aplana (depth-first) y se pagina con el mismo
// `renderPaged` del resto del canvas. Sin esto, un repo con cientos de issues
// pintaba todos los nodos en cada evento SSE. La profundidad se acota para
// evitar cadenas absurdas y desbordamiento de pila.
const TREE_MAX_DEPTH = 12;
const TREE_PAGE_SIZE = 40;

function flattenTree(roots, childrenOf) {
  const flat = [];
  const stack = (roots || [])
    .slice()
    .reverse()
    .map((issue) => ({ issue, depth: 0 }));
  while (stack.length) {
    const { issue, depth } = stack.pop();
    flat.push({ issue, depth });
    if (depth >= TREE_MAX_DEPTH) continue;
    const children = childrenOf.get(Number(issue.number)) || [];
    for (let i = children.length - 1; i >= 0; i -= 1) {
      stack.push({ issue: children[i], depth: depth + 1 });
    }
  }
  return flat;
}

function renderTreeView(state, doc) {
  const host = doc.getElementById("treeView");
  if (!host) return;
  host.replaceChildren();
  const issues = Array.isArray(state?.issues) ? state.issues : [];
  const { roots, childrenOf, orphans } = issueTree(issues);
  if (!roots.length) {
    appendEmpty(host, "Sin jerarquía todavía (ninguna issue tiene parent_id).", doc);
    return;
  }
  // ARIA: `role="tree"` solo admite treeitem/group como hijos. La nota de
  // huérfanos y el botón «Ver más» van FUERA del árbol (antes rompían la
  // estructura y el lector de pantalla podía saltarse el botón).
  if (orphans > 0) {
    const note = doc.createElement("p");
    note.className = "hint";
    note.textContent = `${orphans} issue(s) con padre inexistente se muestran como raíz.`;
    host.appendChild(note);
  }
  const treeRoot = doc.createElement("div");
  treeRoot.setAttribute?.("role", "tree");
  treeRoot.setAttribute?.("aria-label", "Árbol de épicas y fases");
  host.appendChild(treeRoot);
  const flat = flattenTree(roots, childrenOf);
  const total = flat.length;
  const rerender = () => renderTreeView(state, doc);
  const renderItem = ({ issue, depth }, index) => {
    const item = doc.createElement("div");
    item.className = `tree-node depth${Math.min(depth, 6)}`;
    item.setAttribute?.("role", "treeitem");
    item.setAttribute?.("aria-level", String(depth + 1));
    // Setsize/posinset: el árbol está paginado y el AT debe saberlo.
    item.setAttribute?.("aria-setsize", String(total));
    item.setAttribute?.("aria-posinset", String(index + 1));
    item.setAttribute?.("data-focus-key", `tree:${issue.number}`);
    const label = doc.createElement("span");
    label.textContent = `#${issue.number} ${issue.title ?? ""}`.trim();
    item.appendChild(label);
    return item;
  };
  renderPaged(doc, treeRoot, flat, "tree", TREE_PAGE_SIZE, renderItem, rerender, host);
  // El «Ver más» lo añade renderPaged al contenedor del árbol; se mueve fuera
  // para mantener el árbol ARIA válido y se conserva su comportamiento.
  const children = treeRoot.children || [];
  for (let i = children.length - 1; i >= 0; i -= 1) {
    const child = children[i];
    if (child && typeof child.textContent === "string" && /^Ver más/.test(child.textContent)) {
      treeRoot.removeChild?.(child);
      host.appendChild(child);
    }
  }
}

function renderGraphView(state, doc) {
  const host = doc.getElementById("graph");
  if (!host || typeof doc.createElementNS !== "function") return;
  // Escala: el número de columnas se deriva del ancho real de la ventana descontando
  // el chrome del dock (márgenes 48px + padding del panel 48px + padding de la tarjeta
  // y bordes ≈ 100px). Así el SVG nunca excede el contenedor y el texto de los nodos no
  // se encoge. Si no hay viewport fiable, se usa el máximo por defecto.
  const viewport = Number((doc.defaultView || globalThis).innerWidth) || 0;
  const hostW = Number(host.clientWidth) || 0;
  const available = hostW > 0 ? hostW : viewport > 0 ? Math.max(320, viewport - 208) : 0;
  const maxCols = available ? colsForWidth(available) : 8;
  const layout = graphLayout(state || {}, { maxCols });
  // El filtro atenúa (no oculta) para no perder la forma del DAG, así que hace falta
  // decir cuántos nodos coinciden: con 500 nodos el recuento de chips no lo revela.
  const q = filterQuery(doc);
  const matched = new Set(layout.nodes.filter((n) => issueMatches(n, q)).map((n) => n.number));
  const stats = doc.getElementById("graphStats");
  if (stats) {
    stats.replaceChildren();
    if (layout.nodes.length) {
      stats.appendChild(makePill(doc, `${layout.waves} olas`, "wave"));
      stats.appendChild(makePill(doc, `${layout.nodes.length} nodos`, "wave"));
      stats.appendChild(makePill(doc, `${layout.edges.length} aristas`, "wave"));
      if (q)
        stats.appendChild(
          makePill(
            doc,
            matched.size
              ? `${matched.size} de ${layout.nodes.length} coincidencias`
              : `sin coincidencias para «${q}»`,
            "wave",
          ),
        );
    }
  }
  renderGraphNext(state || {}, doc);
  renderTreeView(state || {}, doc);
  const critical = new Set(criticalPath(state?.issues || []).path);
  host.replaceChildren();
  if (!layout.nodes.length) {
    appendEmpty(
      host,
      "Sin issues con grafo de dependencias todavía (fase issues las normaliza).",
      doc,
    );
    return;
  }
  const svg = doc.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", `0 0 ${layout.width} ${layout.height}`);
  svg.setAttribute("width", String(layout.width));
  svg.setAttribute("height", String(layout.height));
  svg.setAttribute("class", "dag");
  const byNumber = new Map(layout.nodes.map((n) => [n.number, n]));
  for (const edge of layout.edges) {
    const a = byNumber.get(edge.from);
    const b = byNumber.get(edge.to);
    const path = doc.createElementNS(SVG_NS, "path");
    const x1 = a.x + layout.nodeW / 2,
      y1 = a.y + layout.nodeH;
    const x2 = b.x + layout.nodeW / 2,
      y2 = b.y;
    const bend = Math.max(20, (y2 - y1) / 2);
    path.setAttribute("d", `M ${x1} ${y1} C ${x1} ${y1 + bend}, ${x2} ${y2 - bend}, ${x2} ${y2}`);
    path.setAttribute(
      "class",
      `dagEdge${matched.has(edge.from) && matched.has(edge.to) ? "" : " dim"}`,
    );
    svg.appendChild(path);
  }
  for (const node of layout.nodes) {
    const g = doc.createElementNS(SVG_NS, "g");
    g.setAttribute(
      "class",
      `dagNode wave${node.wave % 4}${matched.has(node.number) ? "" : " dim"}${node.number === selectedNodeNumber ? " selected" : ""}${critical.has(node.number) ? " critical" : ""}`,
    );
    // Accesibilidad: el inspector de nodo debe alcanzarse por teclado, no solo
    // con ratón. El <g> recibe foco y responde a Enter/Espacio como un botón.
    g.setAttribute("tabindex", "0");
    g.setAttribute("role", "button");
    g.setAttribute("data-focus-key", `node:${node.number}`);
    g.setAttribute(
      "aria-label",
      `Issue #${node.number} ${node.title} (ola ${node.wave}). Abrir inspector`,
    );
    g.setAttribute("transform", `translate(${node.x},${node.y})`);
    const rect = doc.createElementNS(SVG_NS, "rect");
    rect.setAttribute("width", String(layout.nodeW));
    rect.setAttribute("height", String(layout.nodeH));
    rect.setAttribute("rx", "8");
    g.appendChild(rect);
    const num = doc.createElementNS(SVG_NS, "text");
    num.setAttribute("x", "10");
    num.setAttribute("y", "18");
    num.setAttribute("class", "dagNum");
    num.textContent = `#${node.number} · ola ${node.wave}`;
    g.appendChild(num);
    const title = doc.createElementNS(SVG_NS, "text");
    title.setAttribute("x", "10");
    title.setAttribute("y", "36");
    title.setAttribute("class", "dagTitle");
    title.textContent = node.title.length > 26 ? `${node.title.slice(0, 25)}…` : node.title;
    g.appendChild(title);
    g.addEventListener?.("click", () => {
      selectedNodeNumber = node.number;
      renderNodeInspector(state || {}, doc);
    });
    g.addEventListener?.("keydown", (event) => {
      if (event?.key !== "Enter" && event?.key !== " ") return;
      event.preventDefault?.();
      selectedNodeNumber = node.number;
      renderNodeInspector(state || {}, doc);
    });
    svg.appendChild(g);
  }
  host.appendChild(svg);
  // Escala: el primer resultado puede estar a miles de píxeles; sin desplazar el
  // viewport el filtro parece no funcionar. Solo se reposiciona cuando el filtro
  // cambia, para no pelear con el scroll del usuario en cada tick SSE.
  if (q && q !== lastGraphFilter) {
    lastGraphFilter = q;
    const first = layout.nodes.find((n) => matched.has(n.number));
    if (first) host.scrollTop = Math.max(0, first.y - 8);
  } else if (!q) lastGraphFilter = "";
  if (selectedNodeNumber && byNumber.has(selectedNodeNumber)) renderNodeInspector(state || {}, doc);
}

// Inspector del grafo: blockers/unlocks del nodo clicado, derivados del estado.
function renderNodeInspector(state, doc) {
  const host = doc.getElementById("nodeInspector");
  if (!host) return;
  if (!selectedNodeNumber) {
    host.hidden = true;
    return;
  }
  host.hidden = false;
  const issues = Array.isArray(state.issues) ? state.issues : [];
  const issue = issues.find((i) => Number(i.number) === selectedNodeNumber);
  const node = (graphLayout(state).nodes || []).find((n) => n.number === selectedNodeNumber);
  if (!issue && !node) {
    host.hidden = true;
    return;
  }
  const wave = node?.wave ?? Number(issue?.wave ?? 0);
  host.replaceChildren();
  const head = doc.createElement("div");
  head.className = "detail-head";
  const meta = doc.createElement("span");
  meta.className = "mono";
  meta.textContent = `#${selectedNodeNumber}`;
  head.appendChild(meta);
  head.appendChild(makePill(doc, `Wave ${wave}`, "wave"));
  host.appendChild(head);
  const title = doc.createElement("b");
  title.className = "detail-title";
  title.textContent = String(issue?.title ?? node?.title ?? "");
  host.appendChild(title);
  const deps = Array.isArray(issue?.depends_on) ? issue.depends_on : [];
  const depsWrap = doc.createElement("div");
  const depsHead = doc.createElement("h4");
  depsHead.textContent = "Depende de (blockers)";
  depsWrap.appendChild(depsHead);
  if (!deps.length) appendEmpty(depsWrap, "Sin dependencias: es raíz de una ola.", doc);
  for (const d of deps) {
    const depIssue = issues.find((i) => Number(i.number) === Number(d));
    const done = depSatisfied(state, d);
    const chip = doc.createElement("span");
    chip.className = `chip dep-chip${done ? " ok" : ""}`;
    chip.textContent = `#${Number(d)} ${depIssue ? String(depIssue.title ?? "").slice(0, 24) : ""} · ${done ? "Hecha" : "Pendiente"}`;
    depsWrap.appendChild(chip);
  }
  host.appendChild(depsWrap);
  const unlocks = issues.filter((i) =>
    asDepList(i.depends_on).some((d) => Number(d) === selectedNodeNumber),
  );
  const unlocksWrap = doc.createElement("div");
  const unlocksHead = doc.createElement("h4");
  unlocksHead.textContent = "Desbloquea a";
  unlocksWrap.appendChild(unlocksHead);
  if (!unlocks.length) appendEmpty(unlocksWrap, "No desbloquea ningún issue pendiente.", doc);
  for (const i of unlocks) {
    const chip = doc.createElement("span");
    chip.className = "chip dep-chip";
    chip.textContent = `#${Number(i.number)} ${String(i.title ?? "").slice(0, 24)}`;
    unlocksWrap.appendChild(chip);
  }
  host.appendChild(unlocksWrap);
  if (issue?.url)
    host.appendChild(makeLink(doc, "Abrir en GitHub", issue.url, "btn btn-secondary mini"));
}

function renderOrderView(state, doc) {
  const host = doc.getElementById("order");
  if (!host) return;
  host.replaceChildren();
  const q = filterQuery(doc);
  const allIssues = state?.issues || [];
  if (!allIssues.some((i) => Number.isFinite(Number(i.number)))) {
    appendEmpty(host, "Sin issues todavía: el orden aparece tras la fase issues.", doc);
    return;
  }
  // mergeOrder es la fuente canónica (graph.mjs): olas asc, número asc dentro.
  const blocks = mergeOrder(state)
    .map((b) => ({
      wave: b.wave,
      issues: q ? b.issues.filter((i) => issueMatches(i, q)) : b.issues,
    }))
    .filter((b) => b.issues.length);
  if (!blocks.length) {
    appendEmpty(host, `Ningún issue coincide con «${q}».`, doc);
    return;
  }
  const train = doc.createElement("div");
  train.className = "train";
  // #292: el tren de merge es progresivo (20 pasos visibles + «Ver más»).
  const flat = [];
  for (const { wave: w, issues } of blocks) {
    for (const i of issues) flat.push({ w, i });
  }
  renderPaged(
    doc,
    train,
    flat,
    "merge-order",
    LIST_PAGE.order,
    ({ w, i }, index) => {
      const art = doc.createElement("article");
      art.className = "train-step";
      if (art.style) art.style.marginLeft = `${(Number(w) - 1) * 24}px`;
      const numEl = doc.createElement("span");
      numEl.className = "step-num";
      numEl.textContent = String(index + 1);
      art.appendChild(numEl);
      const body = doc.createElement("div");
      body.className = "step-body";
      body.appendChild(
        makeLink(doc, `#${String(i.number)} ${String(i.title ?? "")}`, i.url, "step-link"),
      );
      const meta = doc.createElement("span");
      meta.className = "step-meta";
      const deps = Array.isArray(i.depends_on) ? i.depends_on : [];
      meta.textContent = deps.length
        ? `Ola ${w} · bloqueado por ${deps.map((d) => `#${Number(d)}`).join(", ")}`
        : `Ola ${w} · raíz de ola (paralelo)`;
      body.appendChild(meta);
      art.appendChild(body);
      return art;
    },
    () => renderOrderView(state, doc),
  );
  host.appendChild(train);
}


// The inspection is an explicit read-only snapshot, not an approval button.
// Use textContent even for IDs/plan/draft supplied by untrusted repository files.
export function renderArchitectureInspection(inspection, doc = document) {
  const host=doc.getElementById("architectureInspection");
  if (!host) return;
  host.replaceChildren();
  if (!inspection) { appendEmpty(host,"Pulsa «Inspeccionar contrato» para leer y verificar los archivos actuales.",doc);return; }
  const line=(parent,value,cls="conv-where")=>{
    const el=doc.createElement("div");el.className=cls;el.textContent=String(value);parent.appendChild(el);return el;
  };
  if (!inspection.enabled) {appendEmpty(host,"Modo arquitectónico desactivado.",doc);return;}
  const labels={"unavailable":"Contrato no disponible","awaiting-signature":"Pendiente de firma válida","signature-valid":"Firma verificada","inputs-changed":"Entradas modificadas"};
  line(host,labels[inspection.status]||"Estado desconocido","conv-head");
  line(host,"Instantánea de lectura: vuelve a inspeccionar antes de firmar o tras un cambio.");
  if (!inspection.digest) return;
  line(host,"SHA-256 del contrato: "+inspection.digest);
  line(host,"Base: "+inspection.base+" · Proyección: "+inspection.projection);
  if (inspection.gate) line(host,"Gate de fase: "+(inspection.gate==="signed"?"permite avanzar":"bloqueado"));
  line(host,"Plan: "+(inspection.planMatches?"hash coincide":"hash distinto"));
  line(host,"Borrador: "+(inspection.draftMatches?"hash coincide":"distinto / no disponible (puede evolucionar tras Issues)"));
  const grid=doc.createElement("div");grid.className="grid";
  const graph=(title,g)=>{
    const col=doc.createElement("div");col.className="conv-latest";
    line(col,title,"conv-head");
    if (!g) {line(col,"Extracción no disponible");grid.appendChild(col);return;}
    line(col,g.entityCount+" componentes · "+g.relationshipCount+" relaciones");
    for (const e of g.entities||[]) line(col,e.kind+" · "+e.id);
    for (const r of g.relationships||[]) line(col,r.from+" → "+r.to+" ("+r.kind+")");
    if(g.entityCount>(g.entities||[]).length||g.relationshipCount>(g.relationships||[]).length)line(col,"Vista parcial; consulta el contrato completo.");
    grid.appendChild(col);
  };
  graph("Arquitectura actual",inspection.baseline);
  graph("Arquitectura objetivo",inspection.target);
  host.appendChild(grid);
  if(inspection.delta){
    line(host,"Cambios esperados: "+inspection.delta.count,"conv-head");
    for(const c of inspection.delta.changes||[])line(host,c.status+" · "+c.collection+" · "+c.id);
    if(inspection.delta.count>(inspection.delta.changes||[]).length)line(host,"Lista parcial.");
  }
  for(const [title,preview,truncated] of [["Plan",inspection.planPreview,inspection.planTruncated],["Borrador de issue",inspection.draftPreview,inspection.draftTruncated]]){
    if(typeof preview!=="string")continue;
    const details=doc.createElement("details"),summary=doc.createElement("summary"),pre=doc.createElement("pre");
    summary.textContent=title+" (vista redactada"+(truncated?", parcial":"")+")";
    pre.textContent=preview;pre.className="architecture-preview";
    details.appendChild(summary);details.appendChild(pre);host.appendChild(details);
  }
  if(inspection.review){
    line(host,"Última revisión registrada: "+inspection.review.status+" · SHA "+(inspection.review.head||"no verificado"),"conv-head");
    line(host,"No se ha comprobado si la PR sigue en ese SHA. No equivale a aprobación.");
  }
  for(const l of inspection.limitations||[])line(host,l);
  line(host,"Firma externa: verifica los archivos originales y su digest en el entorno de confianza. La vista no firma ni modifica el contrato.");
}
