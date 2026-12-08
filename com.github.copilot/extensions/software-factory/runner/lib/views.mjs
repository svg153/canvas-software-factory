// Vistas primarias del canvas (#179, GF-09, round 4 Graph-first).
//
// El grafo de dependencias y el árbol de épicas son las vistas principales.
// Este módulo es PURO y comparte la única fuente de verdad del grafo
// (graph.mjs): no duplica el algoritmo en la UI.
//
// - issueTree: jerarquía por parent_id/parent (epic → fase → hoja). Las
//   jerarquías NUNCA alteran el DAG.
// - criticalPath: camino más largo por NÚMERO DE NODOS (no por duraciones
//   inventadas), determinista ante empates.
// - nextActions: próxima acción, slot activo y motivo de bloqueo, a partir de
//   la evidencia persistida (delivery #174).
// - leafProgress: progreso contando hojas entregadas, no contenedores.

import {
  claimableIssues,
  blockedIssues,
  depSatisfied,
  asDepList,
  isBlockingDepState,
} from "./graph.mjs";

function parentOf(issue) {
  const raw = issue?.parent_id ?? issue?.parent ?? null;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

// Árbol jerárquico. Devuelve { roots, childrenOf (Map), orphans }.
// Un padre inexistente cuenta como raíz huérfana (no se pierde el nodo).
export function issueTree(issues) {
  const list = Array.isArray(issues) ? issues : [];
  const byNumber = new Map();
  for (const it of list) {
    const n = Number(it?.number);
    if (Number.isInteger(n) && n > 0) byNumber.set(n, it);
  }
  const childrenOf = new Map();
  const roots = [];
  let orphans = 0;
  for (const it of list) {
    const n = Number(it?.number);
    if (!Number.isInteger(n) || n < 1) continue;
    const p = parentOf(it);
    if (p !== null && byNumber.has(p) && p !== n) {
      if (!childrenOf.has(p)) childrenOf.set(p, []);
      childrenOf.get(p).push(it);
    } else {
      if (p !== null) orphans += 1;
      roots.push(it);
    }
  }
  const sortByNumber = (a, b) => Number(a.number) - Number(b.number);
  roots.sort(sortByNumber);
  for (const children of childrenOf.values()) children.sort(sortByNumber);
  return { roots, childrenOf, orphans };
}

// Camino crítico por número de nodos sobre depends_on (solo aristas internas).
// Ignora ciclos y dependencias ausentes. Determinista: ante empate elige el
// predecesor con menor número. Devuelve { path: [números], length }.
export function criticalPath(issues) {
  const list = Array.isArray(issues) ? issues : [];
  const deps = new Map();
  const numbers = new Set();
  for (const it of list) {
    const n = Number(it?.number);
    if (!Number.isInteger(n) || n < 1) continue;
    numbers.add(n);
    const d = (Array.isArray(it.depends_on) ? it.depends_on : [])
      .map((x) => Number(x))
      .filter((x) => Number.isInteger(x) && numbers.has(x) && x !== n);
    deps.set(n, d);
  }
  // Recomputa deps con el conjunto completo ya conocido.
  for (const [n, d] of deps)
    deps.set(
      n,
      d.filter((x) => numbers.has(x) && x !== n),
    );
  const memo = new Map();
  const visiting = new Set();
  function best(n) {
    if (memo.has(n)) return memo.get(n);
    if (visiting.has(n)) return { len: 0, path: [] }; // ciclo: ignora la arista de vuelta
    visiting.add(n);
    let bestPrev = null;
    for (const d of deps.get(n) || []) {
      const r = best(d);
      if (r.len === 0) continue;
      if (
        !bestPrev ||
        r.len > bestPrev.len ||
        (r.len === bestPrev.len && Number(d) < Number(bestPrev.last))
      ) {
        bestPrev = { ...r, last: d };
      }
    }
    visiting.delete(n);
    const out = bestPrev
      ? { len: bestPrev.len + 1, path: [...bestPrev.path, n] }
      : { len: 1, path: [n] };
    memo.set(n, out);
    return out;
  }
  let bestOverall = { len: 0, path: [] };
  for (const n of [...numbers].sort((a, b) => a - b)) {
    const r = best(n);
    if (r.len > bestOverall.len) bestOverall = r;
  }
  return { path: bestOverall.path, length: bestOverall.len };
}

// Resumen accionable: próxima issue, slot activo y bloqueos con motivo.
// `escala`: una sola pasada con Map en vez de buscar cada dependencia en el
// array completo (antes era O(n²·d) y se ejecutaba en cada render/SSE).
export function nextActions(state) {
  const issues = Array.isArray(state?.issues) ? state.issues : [];
  const byNumber = new Map();
  for (const it of issues) {
    const n = Number(it?.number);
    if (Number.isInteger(n) && n > 0) byNumber.set(n, it);
  }
  const ready = claimableIssues(state);
  const blocked = blockedIssues(state);
  const activeTask = (state?.tasks || []).find(
    (t) => t.phase === "implement" && t.status !== "done" && t.status !== "failed",
  );
  const next = ready[0] || null;
  return {
    next: next ? { number: next.number, title: next.title, wave: next.wave ?? 0 } : null,
    active: activeTask
      ? {
          task_id: activeTask.id,
          issue: Number(activeTask.issue?.number ?? activeTask.meta?.issue?.number) || null,
        }
      : null,
    blocked: blocked.map((b) => ({
      number: b.number,
      title: b.title,
      wave: b.wave ?? 0,
      reason: blockedReasonOf(state, b, byNumber),
    })),
  };
}

// Motivo de bloqueo basado en evidencia (delivery #174 y dep_state nativo #172),
// no en suposiciones. Espeja el criterio de `depsSatisfied` para no mostrar una
// issue bloqueada "sin motivo" cuando el bloqueo viene de un estado no
// confirmable (removed/cyclic/external/inaccessible/unknown).
// `byNumber` opcional evita reconstruir el índice en llamadas repetidas.
export function blockedReasonOf(state, issue, byNumber = null) {
  const deps = asDepList(issue?.depends_on);
  const depState = issue?.dep_state || {};
  const pending = deps.filter((d) => {
    const ds = depState[d];
    if (ds === "satisfied") return false;
    if (isBlockingDepState(ds)) return true;
    return !depSatisfied(state, d);
  });
  if (!pending.length) return null;
  let index = byNumber;
  if (!index) {
    index = new Map();
    for (const it of state?.issues || []) {
      const n = Number(it?.number);
      if (Number.isInteger(n) && n > 0) index.set(n, it);
    }
  }
  return pending
    .map((d) => {
      const dep = index.get(Number(d));
      const evidence = depState[d] || dep?.delivery?.state;
      return `#${d}${evidence ? ` (${evidence})` : ""}`;
    })
    .join(", ");
}

// Progreso de hojas: cuenta hojas (sin hijos) entregadas vs total. Los
// contenedores no cuentan como progreso por sí mismos.
export function leafProgress(issues) {
  const list = Array.isArray(issues) ? issues : [];
  const { childrenOf } = issueTree(list);
  let done = 0;
  let total = 0;
  for (const it of list) {
    const n = Number(it?.number);
    if (!Number.isInteger(n) || n < 1) continue;
    if (childrenOf.has(n) && childrenOf.get(n).length) continue; // contenedor
    total += 1;
    if (it.delivery?.state === "merged") done += 1;
  }
  return { done, total };
}
