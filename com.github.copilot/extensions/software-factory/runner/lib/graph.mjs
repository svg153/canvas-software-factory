// Software Factory runner — dependency graph over state.issues.
// Pure functions (no fs, no gh): the mechanical "issues" phase fills depends_on,
// implement waves are computed here, and the implement phase gates on them so the
// factory never implements everything at once (merge-conflict trains).
//
// R3 (#105): normTitle / unclaimedIssues movidas aquí (desde state.mjs) para que
// este módulo sea puro y navegable en el navegador (http.mjs lo sirve en
// /runner/lib/graph.mjs) y la UI no duplica la derivación.
import { isContainerType } from "./sub-issues.mjs";

export function normTitle(title) {
  return String(title ?? "").normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

// Una issue es reclamable si no tiene tarea implement, o si la última terminó en
// failed. done (o una tarea aún viva) la mantiene excluida; el historial de fallos
// se conserva.
// #169: los contenedores (type epic/phase) NUNCA son ejecutables — solo agrupan a sus
// sub-issues y muestran progreso agregado. Se filtran aquí, fuente única del gate de
// implement, así claimableIssues/blockedIssues nunca los emiten como work order.
export function unclaimedIssues(state) {
  const latest = new Map();
  for (const task of state.tasks.filter((t) => t.phase === "implement")) {
    const n = task.issue?.number || task.meta?.issue?.number;
    if (n) latest.set(Number(n), task);
  }
  return (state.issues || []).filter((issue) => {
    if (!issue.number) return false;
    if (isContainerType(issue.type)) return false;
    const task = latest.get(Number(issue.number));
    return !task || task.status === "failed";
  });
}

// Refs allowed in draft depends_on: draft id ("d1"), issue number (12 or "#12"),
// or exact draft title. Anything else is an unknown ref and gets dropped (with a
// note) rather than silently blocking the wave forever.
export function resolveDepRef(ref, { byDraftId, numbers, byTitle }) {
  if (ref === null || ref === undefined) return null;
  if (typeof ref === "number" && Number.isFinite(ref)) {
    const n = Math.trunc(ref);
    return numbers.has(n) ? n : null;
  }
  const s = String(ref).trim();
  if (!s) return null;
  if (byDraftId.has(s)) return byDraftId.get(s);
  const m = /^#?(\d+)$/.exec(s);
  if (m) {
    const n = Number(m[1]);
    return numbers.has(n) ? n : null;
  }
  const t = normTitle(s);
  return byTitle.has(t) ? byTitle.get(t) : null;
}

// Rebuilds depends_on (normalized to real numbers) + wave per issue, in place.
// wave = 1 + max(wave of deps) (Kahn longest-path layering). Cycles are broken
// deterministically: the edge pointing to the highest-numbered node of the cycle
// is dropped and reported. Unknown/self refs are dropped and reported.
// Returns { waves, dropped, changed }.
export function rebuildGraph(state) {
  const issues = Array.isArray(state.issues) ? state.issues : [];
  const numbers = new Map();
  const byDraftId = new Map();
  const byTitle = new Map();
  for (const it of issues) {
    const n = Number(it.number);
    if (!Number.isFinite(n)) continue;
    numbers.set(n, it);
    if (it.draft_id) byDraftId.set(String(it.draft_id), n);
    const t = normTitle(it.title);
    if (t && !byTitle.has(t)) byTitle.set(t, n);
  }
  const dropped = [];
  const edges = new Map(); // number -> Set(numbers)
  for (const it of issues) {
    const n = Number(it.number);
    if (!Number.isFinite(n)) continue;
    const deps = new Set();
    for (const raw of Array.isArray(it.depends_on) ? it.depends_on : []) {
      const d = resolveDepRef(raw, { byDraftId, numbers, byTitle });
      if (d === null || d === n) { dropped.push({ issue: n, ref: String(raw ?? "") }); continue; }
      if (deps.has(d)) continue;
      deps.add(d);
    }
    edges.set(n, deps);
  }
  // Kahn layering with deterministic cycle breaking.
  const wave = new Map();
  let progress = true;
  while (progress) {
    progress = false;
    for (const [n, deps] of edges) {
      if (wave.has(n)) continue;
      let w = 0;
      let ready = true;
      for (const d of deps) {
        if (!wave.has(d)) { ready = false; break; }
        w = Math.max(w, wave.get(d) + 1);
      }
      if (ready) { wave.set(n, w); progress = true; }
    }
    if (!progress && edges.size > wave.size) {
      // Remaining nodes form (or feed) cycles. Prefer breaking an edge that
      // points at a NOT-yet-resolved dep: dropping an edge into an already
      // completed dependency (task.status === "done") would reshuffle that
      // issue's wave for no reason. Among equal-resolution candidates the edge
      // into the highest-numbered dep of the lowest-numbered stuck node is
      // dropped, keeping the break deterministic. stuck is a Set so the
      // per-dep membership test stays O(1).
      const stuck = [];
      const stuckSet = new Set();
      for (const n of edges.keys()) {
        if (!wave.has(n)) { stuck.push(n); stuckSet.add(n); }
      }
      stuck.sort((a, b) => a - b);
      const node = stuck[0];
      const candidates = [...edges.get(node)].filter((d) => !stuckSet.has(d) || d > node);
      const pool = candidates.length ? candidates : [...edges.get(node)];
      const unresolved = pool.filter((d) => !depSatisfied(state, d));
      const badDep = (unresolved.length ? unresolved : pool).sort((a, b) => b - a)[0];
      edges.get(node).delete(badDep);
      dropped.push({ issue: node, ref: `#${badDep}`, cycle: true });
      progress = true;
    }
  }
  let changed = false;
  let waves = 0;
  for (const it of issues) {
    const n = Number(it.number);
    const w = Number.isFinite(n) && wave.has(n) ? wave.get(n) : 0;
    const deps = Number.isFinite(n) && edges.has(n) ? [...edges.get(n)].sort((a, b) => a - b) : [];
    waves = Math.max(waves, w + 1);
    if (it.wave !== w || JSON.stringify(it.depends_on ?? []) !== JSON.stringify(deps)) {
      it.wave = w;
      it.depends_on = deps;
      changed = true;
    }
  }
  return { waves, dropped, changed };
}

// Latest implement task for an issue number (done/failed/pending alike).
export function latestImplementTask(state, number) {
  let latest = null;
  for (const t of state.tasks || []) {
    if (t.phase !== "implement") continue;
    const n = t.issue?.number || t.meta?.issue?.number;
    if (Number(n) === Number(number)) latest = t;
  }
  return latest;
}

// A dependency counts as satisfied when its implement task finished done, or when
// it is not part of this run's graph (e.g. an issue closed outside the factory).
export function depSatisfied(state, depNumber) {
  const issue = (state.issues || []).find((i) => Number(i.number) === Number(depNumber));
  if (!issue) return true;
  const task = latestImplementTask(state, depNumber);
  return task?.status === "done";
}

export function depsSatisfied(state, issue) {
  return (issue.depends_on || []).every((d) => depSatisfied(state, d));
}

// Issues ready to be claimed right now: no live implement task AND every dependency
// already implemented. Sorted by wave (top-down order) then number for determinism.
export function claimableIssues(state) {
  return unclaimedIssues(state)
    .filter((i) => depsSatisfied(state, i))
    .sort((a, b) => (a.wave ?? 0) - (b.wave ?? 0) || a.number - b.number);
}

// Unclaimed issues waiting on dependencies whose implement task did not finish done.
export function blockedIssues(state) {
  return unclaimedIssues(state)
    .filter((i) => !depsSatisfied(state, i))
    .sort((a, b) => (a.wave ?? 0) - (b.wave ?? 0) || a.number - b.number);
}

// Kanban columns derived from state (same derivation the canvas shows, and the
// GitHub Project sync uses). closedNumbers: optional Set of issue numbers known
// closed in GitHub.
export const BOARD_COLUMNS = [
  { key: "backlog", label: "Backlog" },
  { key: "ready", label: "Ready" },
  { key: "in_progress", label: "In Progress" },
  { key: "in_review", label: "In Review" },
  { key: "done", label: "Done" },
];

export function issueColumn(state, issue, closedNumbers) {
  const n = Number(issue.number);
  if (closedNumbers?.has(n)) return "done";
  const task = latestImplementTask(state, n);
  if (task) {
    if (task.status === "done") return "in_review"; // PR opened by the work order; merge is human
    if (task.status === "awaiting_agent" || task.status === "pending") return "in_progress";
    // failed: re-claimable, back to the queue
  }
  return depsSatisfied(state, issue) ? "ready" : "backlog";
}

export function deriveBoard(state, closedNumbers) {
  const buckets = new Map(BOARD_COLUMNS.map((c) => [c.key, []]));
  for (const issue of state?.issues || []) {
    if (!Number.isFinite(Number(issue.number))) continue;
    buckets.get(issueColumn(state, issue, closedNumbers)).push({
      number: Number(issue.number),
      title: String(issue.title ?? ""),
      url: String(issue.url ?? ""),
      wave: Number(issue.wave ?? 0),
      depends_on: Array.isArray(issue.depends_on) ? issue.depends_on : [],
    });
  }
  for (const list of buckets.values()) list.sort((a, b) => a.wave - b.wave || a.number - b.number);
  return { columns: BOARD_COLUMNS.map((c) => ({ ...c, cards: buckets.get(c.key) })) };
}

// Layout del DAG por olas (movido desde ui.mjs, R3/#105): fila = wave, de arriba a
// abajo. Coordenadas listas para SVG; la UI solo las dibuja.
export function graphLayout(state) {
  const issues = (state?.issues || []).filter((i) => Number.isFinite(Number(i.number)));
  const nodeW = 170, nodeH = 46, gapX = 30, gapY = 90, pad = 20;
  const byWave = new Map();
  for (const i of issues) {
    const w = Number(i.wave ?? 0);
    if (!byWave.has(w)) byWave.set(w, []);
    byWave.get(w).push(i);
  }
  const waves = [...byWave.keys()].sort((a, b) => a - b);
  const nodes = new Map();
  let widest = 0;
  for (const w of waves) {
    const list = byWave.get(w).sort((a, b) => Number(a.number) - Number(b.number));
    widest = Math.max(widest, list.length);
    list.forEach((i, col) => {
      nodes.set(Number(i.number), {
        number: Number(i.number),
        title: String(i.title ?? ""),
        wave: w,
        x: pad + col * (nodeW + gapX),
        y: pad + waves.indexOf(w) * (nodeH + gapY),
      });
    });
  }
  const edges = [];
  for (const i of issues) {
    for (const d of i.depends_on || []) {
      const from = nodes.get(Number(d));
      const to = nodes.get(Number(i.number));
      if (from && to) edges.push({ from: from.number, to: to.number });
    }
  }
  return {
    nodes: [...nodes.values()],
    edges,
    nodeW, nodeH,
    width: pad * 2 + Math.max(1, widest) * nodeW + Math.max(0, widest - 1) * gapX,
    height: pad * 2 + Math.max(1, waves.length) * nodeH + Math.max(0, waves.length - 1) * gapY,
    waves: waves.length,
  };
}

// Orden de merge canónico (R3/#105): issues agrupadas por ola (la fase issues ya
// fijó wave), olas ascendentes y número ascendente dentro de cada ola. Fuente única
// del panel "Orden" de la UI y del endpoint /order.
export function mergeOrder(state) {
  const issues = (state?.issues || []).filter((i) => Number.isFinite(Number(i.number)));
  const byWave = new Map();
  for (const i of issues) {
    const w = Number(i.wave ?? 0);
    if (!byWave.has(w)) byWave.set(w, []);
    byWave.get(w).push({
      number: Number(i.number),
      title: String(i.title ?? ""),
      url: String(i.url ?? ""),
      depends_on: Array.isArray(i.depends_on) ? i.depends_on : [],
    });
  }
  return [...byWave.keys()]
    .sort((a, b) => a - b)
    .map((wave) => ({ wave, issues: byWave.get(wave).sort((a, b) => a.number - b.number) }));
}
