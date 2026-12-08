// Planificación incremental a nivel roadmap (#178, GF-10, round 4 Graph-first).
//
// El bucle planifica por ROADMAP (epic → fase → hoja), no por lotes de
// implementación. Este módulo es PURO y no muta nada: previsualiza el orden de
// las próximas issues usando el grafo ya existente y separa lo nuevo de lo ya
// materializado para poder replanificar sobre lo restante sin duplicar.
//
// Reglas:
//  - una sola fuente de orden: claimableIssues/blockedIssues de graph.mjs;
//  - nunca se toca trabajo activo ni se renumera;
//  - las dependencias externas no se auto-adoptan: se reportan como bloqueo;
//  - la previsualización no escribe en disco ni llama a gh.

import { claimableIssues, blockedIssues, depSatisfied } from "./graph.mjs";

function issueTitle(issue) {
  return String(issue?.title ?? "").trim();
}

// Normaliza títulos para detectar duplicados al replanificar (mismo criterio que
// el resto del repo: minúsculas, espacios colapsados).
export function normalizePlanTitle(title) {
  return String(title ?? "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

// Orden determinista de las siguientes issues para la fase implement.
// Devuelve { waves, ready, blocked } sin tocar el estado. Cada entrada incluye
// el motivo de bloqueo cuando aplica (dependencia sin entrega verificada,
// estado nativo no confirmable, etc.), nunca una mutación.
export function previewPlanOrder(state, { limit = 50 } = {}) {
  const issues = Array.isArray(state?.issues) ? state.issues : [];
  const cap = Number.isInteger(limit) && limit > 0 ? limit : 50;
  const ready = claimableIssues(state)
    .slice(0, cap)
    .map((i) => ({
      number: i.number,
      title: issueTitle(i),
      wave: i.wave ?? 0,
      depends_on: Array.isArray(i.depends_on) ? i.depends_on.slice() : [],
      action: "implement",
    }));
  const blocked = blockedIssues(state)
    .slice(0, cap)
    .map((i) => ({
      number: i.number,
      title: issueTitle(i),
      wave: i.wave ?? 0,
      depends_on: Array.isArray(i.depends_on) ? i.depends_on.slice() : [],
      action: "wait",
      reason: blockedReason(state, i),
    }));
  const waves = [...new Set([...ready, ...blocked].map((i) => i.wave))].sort((a, b) => a - b);
  return { ready, blocked, waves, issues: issues.length };
}

// Motivo legible de bloqueo, derivado de la evidencia persistida (#174) y no de
// una suposición. `null` si no hay motivo identificable.
export function blockedReason(state, issue) {
  const deps = Array.isArray(issue?.depends_on) ? issue.depends_on : [];
  const pending = deps.filter((d) => !depSatisfied(state, d));
  if (!pending.length) return null;
  const details = pending.map((d) => {
    const dep = (state?.issues || []).find((i) => Number(i.number) === Number(d));
    const delivery = dep?.delivery?.state;
    return `#${d}${delivery ? ` (${delivery})` : ""}`;
  });
  return `esperando entrega verificada de ${details.join(", ")}`;
}

// Separa un draft replanificado de lo ya materializado. `existing` puede ser
// state.issues o una lista de títulos/números. Devuelve { keep, remaining }:
//   keep      -> ítems del draft que YA existen (no se recrean)
//   remaining -> ítems nuevos a materializar (en el orden del draft)
// No renumera ni modifica los ítems.
export function partitionReplan(draftItems, existing = []) {
  const items = Array.isArray(draftItems) ? draftItems : [];
  const existingTitles = new Set();
  const existingIds = new Set();
  const existingNumbers = new Set();
  for (const e of existing) {
    if (e === null || e === undefined) continue;
    if (typeof e === "number") {
      existingNumbers.add(e);
      continue;
    }
    if (typeof e === "string") {
      existingTitles.add(normalizePlanTitle(e));
      continue;
    }
    if (e.title) existingTitles.add(normalizePlanTitle(e.title));
    if (e.id !== undefined && e.id !== null) existingIds.add(String(e.id));
    if (e.number !== undefined && e.number !== null) existingNumbers.add(Number(e.number));
  }
  const keep = [];
  const remaining = [];
  for (const item of items) {
    const byId = item?.id !== undefined && item?.id !== null && existingIds.has(String(item.id));
    const byTitle = existingTitles.has(normalizePlanTitle(item?.title));
    const byNumber =
      item?.number !== undefined &&
      item?.number !== null &&
      existingNumbers.has(Number(item.number));
    if (byId || byTitle || byNumber) keep.push(item);
    else remaining.push(item);
  }
  return { keep, remaining };
}

// Corte de semillas: solo las posteriores al último id consumido. Acepta ids
// `seedN` o numéricos; un cutoff inválido devuelve todas las semillas nuevas.
export function seedsAfterCutoff(seeds, cutoff) {
  const list = Array.isArray(seeds) ? seeds : [];
  const n = Number(String(cutoff ?? "").replace(/^seed/i, ""));
  if (!Number.isInteger(n) || n <= 0) return list.slice();
  return list.filter((s) => {
    const m = Number(String(s?.id ?? "").replace(/^seed/i, ""));
    return Number.isInteger(m) && m > n;
  });
}
