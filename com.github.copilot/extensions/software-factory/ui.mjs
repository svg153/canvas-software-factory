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
import { deriveBoard, graphLayout, mergeOrder } from "./runner/lib/graph.mjs";
export { deriveBoard, graphLayout };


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
  const raw = String(el?.value ?? "").trim().toLowerCase().replace(/^#/, "");
  return raw || null;
}

function issueMatches(issue, q) {
  if (!q) return true;
  return String(issue.number ?? "").includes(q)
    || String(issue.title ?? "").toLowerCase().includes(q);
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
    element.className = "phase"
      + (state?.phase === phase ? " active" : "")
      + (state && index < phaseIndex ? " donep" : "");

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
      if (text) text.textContent = `${prefix ? `${prefix} · ` : ""}${done}/${phaseTasks.length} tareas de la fase ${state.phase}`;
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
    appendEmpty(taskList, state
      ? `Fase ${state.phase || "—"} sin tareas. Espera la siguiente fase o pulsa «Arrancar».`
      : "Sin fábrica iniciada: sin tareas todavía. Asigna la carpeta y pulsa «Arrancar».", doc);
  }

  const issueList = doc.getElementById("issues");
  issueList.replaceChildren();
  const issues = Array.isArray(state?.issues) ? state.issues : [];
  if (issues.length) {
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
      link.title = link.textContent;
      row.appendChild(link);
      issueList.appendChild(row);
    }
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
      for (const seed of seeds) {
        const row = doc.createElement("div");
        row.className = "issue";
        const label = doc.createElement("span");
        label.textContent = `[${String(seed.status ?? "new")}] ${String(seed.text ?? "")}`;
        row.appendChild(label);
        seedList.appendChild(row);
      }
    } else {
      appendEmpty(seedList, "Ninguna idea todavía.", doc);
    }
  }

  // Chips de ola/dependencias en la lista de issues + paneles kanban/grafo/orden.
  if (issues.length) {
    for (const [index, issue] of issues.entries()) {
      const row = issueList.children[index];
      if (!row) break;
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
    }
  }
  renderBoardView(state, doc, closedNumbers);
  renderGraphView(state, doc);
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
      for (const it of issues.slice(0, 20)) {
        const row = doc.createElement("div");
        row.className = "issue";
        row.textContent = `#${it.number} ${it.title}`;
        invEl.appendChild(row);
      }
      for (const pr of prs.slice(0, 20)) {
        const row = doc.createElement("div");
        row.className = "issue";
        row.textContent = `PR #${pr.number} ${pr.title}`;
        invEl.appendChild(row);
      }
    } else {
      appendEmpty(invEl, "Sin ingesta todavía (pulsa Ingestar repo).", doc);
    }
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
    for (const card of cards) {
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
      section.appendChild(el);
    }
    if (!cards.length) appendEmpty(section, "—", doc);
    host.appendChild(section);
  }
}

const SVG_NS = "http://www.w3.org/2000/svg";

function renderGraphView(state, doc) {
  const host = doc.getElementById("graph");
  if (!host || typeof doc.createElementNS !== "function") return;
  const layout = graphLayout(state || {});
  host.replaceChildren();
  if (!layout.nodes.length) {
    appendEmpty(host, "Sin issues con grafo de dependencias todavía (fase issues las normaliza).", doc);
    return;
  }
  const svg = doc.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", `0 0 ${layout.width} ${layout.height}`);
  svg.setAttribute("width", String(layout.width));
  svg.setAttribute("height", String(layout.height));
  svg.setAttribute("class", "dag");
  const byNumber = new Map(layout.nodes.map((n) => [n.number, n]));
  const q = filterQuery(doc);
  const matched = new Set(layout.nodes.filter((n) => issueMatches(n, q)).map((n) => n.number));
  for (const edge of layout.edges) {
    const a = byNumber.get(edge.from);
    const b = byNumber.get(edge.to);
    const path = doc.createElementNS(SVG_NS, "path");
    const x1 = a.x + layout.nodeW / 2, y1 = a.y + layout.nodeH;
    const x2 = b.x + layout.nodeW / 2, y2 = b.y;
    const bend = Math.max(20, (y2 - y1) / 2);
    path.setAttribute("d", `M ${x1} ${y1} C ${x1} ${y1 + bend}, ${x2} ${y2 - bend}, ${x2} ${y2}`);
    path.setAttribute("class", `dagEdge${matched.has(edge.from) && matched.has(edge.to) ? "" : " dim"}`);
    svg.appendChild(path);
  }
  for (const node of layout.nodes) {
    const g = doc.createElementNS(SVG_NS, "g");
    g.setAttribute("class", `dagNode wave${node.wave % 4}${matched.has(node.number) ? "" : " dim"}`);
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
    svg.appendChild(g);
  }
  host.appendChild(svg);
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
    .map((b) => ({ wave: b.wave, issues: q ? b.issues.filter((i) => issueMatches(i, q)) : b.issues }))
    .filter((b) => b.issues.length);
  if (!blocks.length) {
    appendEmpty(host, `Ningún issue coincide con «${q}».`, doc);
    return;
  }
  for (const { wave: w, issues } of blocks) {
    const block = doc.createElement("div");
    block.className = "waveBlock";
    const head = doc.createElement("h3");
    head.textContent = `Ola ${w} — se implementa en paralelo (sin dependencias pendientes)`;
    block.appendChild(head);
    const list = doc.createElement("ol");
    for (const i of issues) {
      const li = doc.createElement("li");
      li.className = "issue";
      const href = issueHref(i.url);
      const link = doc.createElement(href ? "a" : "span");
      if (href) {
        link.href = href;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
      }
      link.textContent = `#${String(i.number)} ${String(i.title ?? "")}`;
      li.appendChild(link);
      for (const d of Array.isArray(i.depends_on) ? i.depends_on : []) {
        const chip = doc.createElement("span");
        chip.className = "chip";
        chip.textContent = `←#${Number(d)}`;
        li.appendChild(chip);
      }
      list.appendChild(li);
    }
    block.appendChild(list);
    host.appendChild(block);
  }
}
