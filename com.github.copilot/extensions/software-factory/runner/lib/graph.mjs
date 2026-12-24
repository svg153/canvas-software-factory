// Software Factory runner — dependency graph over state.issues.
// Pure functions (no fs, no gh): the mechanical "issues" phase fills depends_on,
// implement waves are computed here, and the implement phase gates on them so the
// factory never implements everything at once (merge-conflict trains).
//
// R3 (#105): normTitle / unclaimedIssues movidas aquí (desde state.mjs) para que
// este módulo sea puro y navegable en el navegador (http.mjs lo sirve en
// /runner/lib/graph.mjs) y la UI no duplica la derivación.
//
// GF-03 (#172): las dependencias nativas blocked-by/blocking pasan a ser la fuente
// de verdad del DAG. Se añaden funciones PURAS (navegables, sin gh) para el orden
// topológico NO destructivo — un ciclo se DETECTA y se MARCA, nunca se rompe en
// silencio (a diferencia de rebuildGraph, que sigue siendo la ruta legacy del draft)
// — y para reconciliar aristas leídas de GitHub con el state sin pisar ediciones
// manuales ni tratar "ausente" como "satisfecha".
import { isContainerType } from "./sub-issues.mjs";

export function normTitle(title) {
  return String(title ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

// Una issue es reclamable si no tiene tarea implement, o si la última terminó en
// failed. done (o una tarea aún viva) la mantiene excluida; el historial de fallos
// se conserva.
// #169: los contenedores (type epic/phase) NUNCA son ejecutables — solo agrupan a sus
// sub-issues y muestran progreso agregado. Se filtran aquí, fuente única del gate de
// implement, así claimableIssues/blockedIssues nunca los emiten como work order.
export function unclaimedIssues(state) {
  const latest = new Map();
  for (const task of (state.tasks || []).filter((t) => t.phase === "implement")) {
    const n = task.issue?.number || task.meta?.issue?.number;
    if (n) latest.set(Number(n), task);
  }
  return (state.issues || []).filter((issue) => {
    if (!issue.number) return false;
    if (isContainerType(issue.type)) return false;
    // #174: una issue ya entregada (merge verificado) no se vuelve a reclamar,
    // aunque el bookkeeping de la tarea se haya perdido (crash/restart).
    if (issue.delivery?.state === "merged") return false;
    // #482: issue cerrada en GitHub con evidencia reciente = trabajo ya entregado o
    // cerrado a propósito. Sin este gate, una issue cerrada cuya evidencia sea
    // stale/ausente (`blocked`, `failed` o sin delivery) seguía reclamable y el
    // runner re-despachaba work orders de implement sobre issues cerradas.
    if (issue.delivery?.issueState === "closed") return false;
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
      if (d === null || d === n) {
        dropped.push({ issue: n, ref: String(raw ?? "") });
        continue;
      }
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
        if (!wave.has(d)) {
          ready = false;
          break;
        }
        w = Math.max(w, wave.get(d) + 1);
      }
      if (ready) {
        wave.set(n, w);
        progress = true;
      }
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
        if (!wave.has(n)) {
          stuck.push(n);
          stuckSet.add(n);
        }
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

// A dependency counts as satisfied only with delivery evidence (#174, GF-06):
// when the issue has a persisted `delivery` verdict, ONLY `merged` satisfies.
// Without evidence (legacy state, draft route) the historical local-task rule
// applies as a conservative fallback, and an issue outside this run counts as
// satisfied (it was closed before the run started).
// Rationale: local `implement` done is "work exists", not "work delivered";
// releasing dependents on it was the defect this replaces.
export function depSatisfied(state, depNumber) {
  const issue = (state.issues || []).find((i) => Number(i.number) === Number(depNumber));
  if (!issue) return true;
  const evidence = issue.delivery;
  if (evidence && typeof evidence === "object" && typeof evidence.state === "string") {
    return evidence.state === "merged";
  }
  const task = latestImplementTask(state, depNumber);
  return task?.status === "done";
}

// Estados que BLOCAN el avance de forma conservadora (#172): una dependencia nativa
// cuya identidad no se puede confirmar como un issue real y satisfecho NO puede
// asumirse "cumplida" solo porque falta. Un issue con cualquiera de estos estados en
// una de sus dependencias queda bloqueado hasta que se resuelva (reintento idempotente).
// "satisfied"/"pending" son los únicos estados progresables: "pending" se resuelve por
// task-status con depSatisfied; "satisfied" llega ya cumplido desde la reconciliación.
export const DEP_STATES = [
  "satisfied",
  "pending",
  "external",
  "inaccessible",
  "unknown",
  "removed",
  "cyclic",
];
const UNRESOLVED_BLOCKING = new Set(["external", "inaccessible", "unknown", "removed", "cyclic"]);
// Estados que un emparejamiento manual/legacy nunca debe tratar como satisfechos.
export function isBlockingDepState(state) {
  return UNRESOLVED_BLOCKING.has(state);
}

function isInRun(state, depNumber) {
  return (state.issues || []).some((i) => Number(i.number) === Number(depNumber));
}

// Robustez (escala/estado legacy): `depends_on` debe ser un array, pero un
// estado editado a mano, migrado a medias o generado por una herramienta puede
// traer un escalar (1) o un string ("1"). Antes eso lanzaba
// "number 1 is not iterable" y tumbaba el grafo, el tablero y `next` a la vez
// (la UI quedaba en blanco sin aviso). Se normaliza al vuelo.
export function asDepList(value) {
  if (Array.isArray(value)) return value;
  if (value === null || value === undefined || value === "") return [];
  return [value];
}

export function depsSatisfied(state, issue) {
  const st = issue.dep_state || {};
  for (const d of asDepList(issue.depends_on)) {
    const ds = st[d];
    // #172: la DAG nativa manda. "satisfied" llega ya confirmada desde GitHub; los
    // estados no confirmables BLOCAN aunque el objetivo no esté en el run (antes
    // "ausente => satisfecha" era silencioso). Sin dep_state (ruta legacy/draft) se
    // conserva el criterio clásico vía depSatisfied.
    if (ds === "satisfied") continue;
    if (ds !== undefined && UNRESOLVED_BLOCKING.has(ds)) {
      // Un estado no confirmable BLOCA, salvo que la dependencia esté en el run y su
      // tarea implement esté hecha: el trabajo local confirma la satisfacción aunque la
      // REST nativa no pudiera leerse (degradación conservadora, nunca silenciosa).
      // "cyclic" jamás se rescata: exige una edición manual que rompa el bucle.
      if (ds !== "cyclic" && depSatisfied(state, d) && isInRun(state, d)) continue;
      // #242(c): "external" fuera del run NO puede bloquear la ola para siempre
      // (invariante del header: se degrada a nota+drop; syncNativeDependencies ya las
      // descarta al leer — esto protege dep_state heredado de runs anteriores).
      if (ds === "external" && !isInRun(state, d)) continue;
      return false;
    }
    if (!depSatisfied(state, d)) return false;
  }
  return true;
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
// Escala: cuántas columnas caben en el ancho disponible sin provocar scroll
// horizontal (el texto de los nodos se mantiene a tamaño legible en vez de escalar).
export function colsForWidth(
  availableWidth,
  { maxCols = 8, nodeW = 170, gapX = 30, pad = 20 } = {},
) {
  const usable = Number(availableWidth) - pad * 2 + gapX;
  const n = Math.floor(usable / (nodeW + gapX));
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(maxCols, n);
}

export function graphLayout(state, { maxCols = 8 } = {}) {
  const issues = (state?.issues || []).filter((i) => Number.isFinite(Number(i.number)));
  const nodeW = 170,
    nodeH = 46,
    gapX = 30,
    gapY = 90,
    pad = 20;
  // Escala: una ola con muchos nodos (habitual cuando hay tareas independientes)
  // se envolvía en una fila única y el SVG medía decenas de miles de píxeles
  // (500 issues → 100.010 px, inusable). Ahora cada ola se envuelve en filas de
  // como máximo `maxCols` nodos, acotando el ancho del lienzo.
  const cols = Number.isInteger(maxCols) && maxCols > 0 ? maxCols : 8;
  const byWave = new Map();
  for (const i of issues) {
    const w = Number(i.wave ?? 0);
    if (!byWave.has(w)) byWave.set(w, []);
    byWave.get(w).push(i);
  }
  const waves = [...byWave.keys()].sort((a, b) => a - b);
  const nodes = new Map();
  let widest = 0;
  let rowCursor = 0; // fila global acumulada entre olas
  for (const w of waves) {
    const list = byWave.get(w).sort((a, b) => Number(a.number) - Number(b.number));
    widest = Math.max(widest, Math.min(list.length, cols));
    list.forEach((i, index) => {
      const col = index % cols;
      const rowInWave = Math.floor(index / cols);
      nodes.set(Number(i.number), {
        number: Number(i.number),
        title: String(i.title ?? ""),
        wave: w,
        x: pad + col * (nodeW + gapX),
        y: pad + (rowCursor + rowInWave) * (nodeH + gapY),
      });
    });
    rowCursor += Math.max(1, Math.ceil(list.length / cols));
  }
  const edges = [];
  for (const i of issues) {
    for (const d of asDepList(i.depends_on)) {
      const from = nodes.get(Number(d));
      const to = nodes.get(Number(i.number));
      if (from && to) edges.push({ from: from.number, to: to.number });
    }
  }
  return {
    nodes: [...nodes.values()],
    edges,
    nodeW,
    nodeH,
    maxCols: cols,
    width: pad * 2 + Math.max(1, widest) * nodeW + Math.max(0, widest - 1) * gapX,
    height: pad * 2 + Math.max(1, rowCursor) * nodeH + Math.max(0, rowCursor - 1) * gapY,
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

// ============================================================================
// GF-03 (#172) — orden topológico NO destructivo y reconciliación de la DAG
// nativa blocked-by. Puras: sin fs ni gh; las llama el runner tras leer GitHub.
// ============================================================================

// Nodos que participan en un ciclo (SCC de tamaño > 1 o auto-bucle), sobre un mapa
// `edges: Map<node, Set<dep>>` (n -> números de los que n depende). Usa el recorrido
// de Tarjan: un SCC es fuertemente conexo => toda arista interna forma parte de un
// ciclo. Determinista y O(V+E). NO rompe nada: solo reporta.
export function cyclicNodes(edges) {
  const index = new Map();
  const low = new Map();
  const onStack = new Set();
  const stack = [];
  const cyclic = new Set();
  let counter = 0;
  // Versión iterativa de Tarjan para no depender del tamaño de la pila de JS.
  for (const root of edges.keys()) {
    if (index.has(root)) continue;
    const work = [{ node: root, deps: [...(edges.get(root) || [])], di: 0 }];
    index.set(root, counter);
    low.set(root, counter);
    counter += 1;
    stack.push(root);
    onStack.add(root);
    while (work.length) {
      const frame = work[work.length - 1];
      if (frame.di < frame.deps.length) {
        const w = frame.deps[frame.di];
        frame.di += 1;
        if (!edges.has(w)) continue; // dep fuera del grafo local: no forma ciclo aquí
        if (!index.has(w)) {
          index.set(w, counter);
          low.set(w, counter);
          counter += 1;
          stack.push(w);
          onStack.add(w);
          work.push({ node: w, deps: [...(edges.get(w) || [])], di: 0 });
        } else if (onStack.has(w)) {
          low.set(frame.node, Math.min(low.get(frame.node), index.get(w)));
        }
        continue;
      }
      // Terminado el frame: si es raíz de SCC, agrupar el SCC.
      work.pop();
      const v = frame.node;
      if (low.get(v) === index.get(v)) {
        const scc = [];
        let w;
        do {
          w = stack.pop();
          onStack.delete(w);
          scc.push(w);
        } while (w !== v);
        if (scc.length > 1) for (const n of scc) cyclic.add(n);
        else if ((edges.get(v) || new Set()).has(v)) cyclic.add(v); // auto-bucle
      }
      if (work.length) {
        const parent = work[work.length - 1].node;
        low.set(parent, Math.min(low.get(parent), low.get(v)));
      }
    }
  }
  return cyclic;
}

// Orden topológico ESTABLE que NUNCA rompe ciclos. Sobre `edges: Map<node, Set<dep>>`:
//   wave(n) = 1 + max(wave(dep)) sobre la CONDENSACIÓN de SCC, así un ciclo entero
//   comparte ola y queda marcado sin borrar aristas (a diferencia de rebuildGraph).
//   order  -> los nodos ordenados por (wave asc, número asc) — orden de merge canónico.
//   cyclic -> Set de nodos dentro de un ciclo (quedan bloqueados, no se reclaman).
// Determinista: desempata por número en cada capa.
export function topoOrderStable(edges) {
  const cyclic = cyclicNodes(edges);
  // Componentes: para nodos en ciclo, todos los de su SCC comparten ola. Se calcula la
  // ola por relajación sobre la condensación: una pasada estable basta porque los SCC ya
  // se trataron como unidad (las aristas internas no avanzan la ola).
  const wave = new Map();
  const key = (n) => (cyclic.has(n) ? `c:${minOfComponent(n, edges, cyclic)}` : `n:${n}`);
  // minOfComponent: ancla determinista del SCC (menor nodo del componente reachable).
  function minOfComponent(start, e, cyc) {
    // BFS sobre aristas internas del SCC para hallar el menor nodo del componente.
    const seen = new Set([start]);
    const q = [start];
    let mn = start;
    while (q.length) {
      const u = q.shift();
      mn = Math.min(mn, u);
      for (const v of e.get(u) || []) {
        if (cyc.has(v) && !seen.has(v)) {
          seen.add(v);
          q.push(v);
        }
      }
    }
    return mn;
  }
  const compWave = new Map(); // componentKey -> wave
  function compWaveOf(ck) {
    if (compWave.has(ck)) return compWave.get(ck);
    compWave.set(ck, 0); // marcador anti-recurrencia (condensación es acíclica)
    let w = 0;
    // recalcular tras resolver: los miembros del componente
    for (const n of edges.keys()) {
      if (key(n) !== ck) continue;
      for (const d of edges.get(n) || []) {
        if (!edges.has(d)) continue;
        if (key(d) === ck) continue; // interna al SCC: no suma capa
        w = Math.max(w, compWaveOf(key(d)) + 1);
      }
    }
    compWave.set(ck, w);
    return w;
  }
  for (const n of edges.keys()) wave.set(n, compWaveOf(key(n)));
  const order = [...edges.keys()].sort((a, b) => wave.get(a) - wave.get(b) || a - b);
  let waves = 0;
  for (const w of wave.values()) waves = Math.max(waves, w + 1);
  return { wave, order, cyclic, waves: Math.max(waves, edges.size ? 1 : 0) };
}

// Reconstruye `depends_on`/`wave`/`dep_state` de cada issue a partir de la DAG NATIVA
// leída de GitHub (`nativeMap`: { [issueNumber]: { status, deps:[{ number, state }] } }).
// Reglas (#172):
//   * La DAG nativa es la fuente de verdad: depends_on pasa a ser el conjunto de
//     dependencias blocked-by REALES confirmadas. Las jerarquías (parent_id/sub-issue) y
//     los "relates-to" NUNCA llegan aquí: el adaptador solo devuelve blocked-by.
//   * Se respeta toda edición manual: si issue.dep_manual es true, las aristas que el
//     usuario fijó a mano se CONSERVAN y solo se AÑADEN las nativas (nunca se borran).
//   * Cada dependencia se etiqueta en issue.dep_state con su estado nativo
//     (satisfied/pending/external/inaccessible/unknown/removed/cyclic). Los estados no
//     confirmables BLOCAN (ver depsSatisfied): "ausente" jamás se asume "cumplida".
//   * Un ciclo se MARCA (todos sus nodos quedan en dep_state "cyclic" y no son
//     reclamables), no se rompe: el orden se mantiene estable con topoOrderStable.
// Devuelve { changed, problems } con problems=[{ issue, number, state, reason }].
export function reconcileDependencies(state, nativeMap, { isDone } = {}) {
  const issues = Array.isArray(state.issues) ? state.issues : [];
  const byNumber = new Map();
  for (const it of issues) {
    const n = Number(it.number);
    if (Number.isFinite(n)) byNumber.set(n, it);
  }
  const done = typeof isDone === "function" ? isDone : (num) => depSatisfied(state, num);
  const problems = [];
  // edges: para el orden topológico solo cuentan dependencias a nodos del run; las
  // externas/desaparecidas se registran en dep_state pero no aportan capa.
  const edges = new Map();
  const desired = new Map(); // issueNumber -> Map(depNumber -> state)
  for (const it of issues) {
    const n = Number(it.number);
    if (!Number.isFinite(n)) continue;
    desired.set(n, new Map());
    edges.set(n, new Set());
  }
  for (const [numStr, rec] of Object.entries(nativeMap || {})) {
    const num = Number(numStr);
    if (!Number.isFinite(num) || !desired.has(num)) continue;
    if (rec?.status && rec.status !== "ok") {
      problems.push({
        issue: num,
        number: null,
        state: rec.status,
        reason: "fallo al leer blocked_by",
      });
      continue;
    }
    for (const d of Array.isArray(rec?.deps) ? rec.deps : []) {
      const dn = Number(d?.number);
      if (!Number.isFinite(dn)) {
        problems.push({
          issue: num,
          number: null,
          state: "unknown",
          reason: "dependencia sin número",
        });
        continue;
      }
      const st = DEP_STATES.includes(d.state) ? d.state : "unknown";
      desired.get(num).set(dn, st);
      // Arista al grafo local solo si el destino existe en el run. Se excluye "removed"
      // (el bloqueador ya no existe, no impone orden); "unknown" SÍ se conserva en el orden
      // porque refleja una dependencia declarada: así el dependiente queda en una ola
      // posterior (conservador) mientras su dep_state "unknown" lo mantiene bloqueado.
      if (byNumber.has(dn) && st !== "removed") edges.get(num).add(dn);
    }
  }
  // Ciclos: todos los nodos implicados pasan a estado "cyclic" (se marca, no se rompe).
  const cyclic = cyclicNodes(edges);
  for (const num of desired.keys()) {
    for (const dn of desired.get(num).keys()) {
      if (cyclic.has(num) && cyclic.has(dn) && edges.get(num)?.has(dn))
        desired.get(num).set(dn, "cyclic");
    }
  }
  const { wave } = topoOrderStable(edges);
  let changed = false;
  for (const it of issues) {
    const n = Number(it.number);
    if (!Number.isFinite(n) || !desired.has(n)) continue;
    const map = desired.get(n);
    // depends_on = TODAS las aristas nativas leídas (incluidas las no confirmables, que
    // deben seguir figurando para BLOQUEAR) + las manuales. El filtrado por estado solo
    // afecta al ORDEN topológico (edges), nunca a la presencia de la arista: #172 exige
    // que "ausente/unresolved" no se interprete como satisfecho.
    const nativeDeps = [...map.keys()];
    const manual = Array.isArray(it.depends_on) && it.dep_manual ? it.depends_on.map(Number) : [];
    const dependsOn = [
      ...new Set([...nativeDeps, ...manual].filter((x) => Number.isFinite(x))),
    ].sort((a, b) => a - b);
    const depState = {};
    for (const dn of dependsOn) {
      const native = map.get(dn);
      if (native) depState[dn] = native;
      else if (done(dn)) depState[dn] = "satisfied";
      else depState[dn] = "pending";
    }
    if (cyclic.has(n)) {
      // el propio nodo está en ciclo: sus dependencias internas ya se marcaron cyclic.
      // se deja dependiente para no reclamarlo prematuramente.
    }
    const w = Number.isFinite(wave?.get(n)) ? wave.get(n) : 0;
    const prevDepState = it.dep_state || {};
    const sameState = JSON.stringify(depState) === JSON.stringify(prevDepState);
    if (
      it.wave !== w ||
      JSON.stringify(it.depends_on ?? []) !== JSON.stringify(dependsOn) ||
      !sameState
    ) {
      it.wave = w;
      it.depends_on = dependsOn;
      it.dep_state = depState;
      changed = true;
    }
  }
  return { changed, problems, cyclic: [...cyclic].sort((a, b) => a - b) };
}
