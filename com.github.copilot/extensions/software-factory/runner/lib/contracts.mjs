// Contrato de auditoría por eje (#348, F3 en docs/audit-convergence.md).
//
// El problema que resuelve: "informe no vacío" no basta para cerrar una auditoría.
// Un resultado de auditoría debe declarar secciones concretas del eje auditado y
// al menos una evidencia `archivo:línea`, de modo que un informe genérico (o el de
// otro eje) no satisface el contrato de este eje.
//
// Es PURO y determinista: sin LLM, sin red, sin credenciales (misma conclusión que
// ADR-0002: un critic LLM aporta juicio pero no determinismo ni verificabilidad).
// El fixture positivo/negativo original vive en docs/adr/0002-kojo-goals-replay.md.

import { AUDIT_AXES } from "./audit.mjs";

// Evidencia `archivo:línea` (p. ej. `runner/lib/x.mjs:12`). Same shape que el
// fixture de ADR-0002; también matchea rutas Windows porque `[\w./-]+` captura el
// último tramo tras el separador (`y.mjs:12` en `C:\x\y.mjs:12`).
// El lookahead exige que el token contenga un punto o separador de ruta, para no
// aceptar falsos positivos como horas (`10:30`) o ratios (`3:1`) (revisión PR #363).
export const EVIDENCE_RE = /\b(?=[\w./-]*[./\\])[\w./-]+:\d+\b/;

// Elimina bloques de código cercados (``` / ~~~): un informe que "eco" la plantilla
// del contrato dentro de un fence no satisface las secciones obligatorias. La
// evidencia `archivo:línea` sí se evalúa sobre el texto original (un log citado
// dentro de un fence sigue contando como evidencia).
function stripCodeFences(text) {
  return String(text ?? "")
    .replace(/```[\s\S]*?```/g, "")
    .replace(/~~~[\s\S]*?~~~/g, "");
}

// Secciones comunes a TODO eje de auditoría (heredadas del fixture de ADR-0002).
export const BASE_SECTIONS = ["## Hallazgos", "## Validación"];

// Contrato por eje: una sección propia + probes (checklist para el agente y la
// documentación; el predicado evaluable es secciones + evidencia, no los probes).
export const AXIS_CONTRACTS = {
  code: {
    section: "## Deuda técnica",
    probes: ["superficie revisada (módulos/archivos)", "deuda priorizada con archivo:línea"],
  },
  tests: {
    section: "## Huecos de cobertura",
    probes: ["suites y comandos de test observados", "huecos concretos con archivo:línea"],
  },
  perf: {
    section: "## Medidas",
    probes: ["bucles o calles calientes localizados", "medida o complejidad con archivo:línea"],
  },
  security: {
    section: "## Superficie de ataque",
    probes: ["entradas y niveles de confianza evaluados", "hallazgo con severidad y archivo:línea"],
  },
  a11y: {
    section: "## Criterios WCAG",
    probes: ["criterio evaluado (p. ej. 1.1.1, 2.4.7)", "evidencia con archivo:línea"],
  },
  ux: {
    section: "## Flujos de usuario",
    probes: ["flujos recorridos de extremo a extremo", "fricción observada con archivo:línea"],
  },
  "feature-gap": {
    section: "## Funcionalidad faltante",
    probes: ["capability esperada vs observada", "gap con archivo:línea"],
  },
  docs: {
    section: "## Documentación faltante",
    probes: ["docs revisados vs código real", "hueco con archivo:línea"],
  },
};

function norm(value) {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

function escapeRe(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// ¿Está la sección como encabezado markdown? Acepta cualquier nivel (## … ######),
// dos espacios iniciales de list-indent, y un `:` final opcional.
export function sectionPresent(text, heading) {
  const label = escapeRe(norm(heading).replace(/^#+\s*/, ""));
  const re = new RegExp(`^\\s{0,3}#{1,6}\\s+${label}\\s*:??\\s*$`, "im");
  return re.test(String(text ?? ""));
}

// Secciones obligatorias de un eje: base + la propia del eje.
export function requiredSections(axis) {
  const contract = AXIS_CONTRACTS[axis];
  if (!contract) {
    throw new Error(
      `eje inválido: ${String(axis ?? "")} (válidos: ${AUDIT_AXES.join(", ")})`,
    );
  }
  return [...BASE_SECTIONS, contract.section];
}

// Predicado evaluable del contrato de un eje sobre el result_file.
export function checkAuditContract(text, axis) {
  const required = requiredSections(axis);
  const stripped = stripCodeFences(text);
  const missingSections = required.filter((s) => !sectionPresent(stripped, s));
  const hasEvidence = EVIDENCE_RE.test(String(text ?? ""));
  const reasons = [
    ...missingSections.map((s) => `falta la sección "${s}"`),
    ...(hasEvidence
      ? []
      : ['sin evidencia archivo:línea (p. ej. "runner/lib/x.mjs:12")']),
  ];
  return {
    ok: missingSections.length === 0 && hasEvidence,
    axis,
    requiredSections: required,
    missingSections,
    hasEvidence,
    reasons,
  };
}

// Predicado genérico para tareas de auditoría SIN eje declarado (discover/review
// de fases normales): siempre exige al menos una evidencia `archivo:línea`.
export function checkAuditReport(text) {
  const hasEvidence = EVIDENCE_RE.test(String(text ?? ""));
  return {
    ok: hasEvidence,
    hasEvidence,
    reasons: hasEvidence
      ? []
      : ['sin evidencia archivo:línea (p. ej. "runner/lib/x.mjs:12")'],
  };
}

// ¿Es la tarea una auditoría y de qué eje? Determinista, sin heurísticas de texto:
// el eje viene de task.meta.axis, task.meta.issue.axis o de un label `audit:<eje>`
// (case-insensitive). Un eje inválido se ignora (null) para no romper el gate.
export function resolveAuditAxis(task) {
  const candidates = [task?.meta?.axis, task?.meta?.issue?.axis];
  const labels = task?.meta?.issue?.labels;
  if (Array.isArray(labels)) {
    for (const label of labels) {
      const m = /^audit:(.+)$/i.exec(String(label ?? "").trim());
      if (m) candidates.push(m[1]);
    }
  }
  for (const candidate of candidates) {
    const axis = norm(candidate);
    if (axis && AUDIT_AXES.includes(axis)) return axis;
  }
  return null;
}