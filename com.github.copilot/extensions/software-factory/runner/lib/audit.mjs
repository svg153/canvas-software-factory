// Ledger de auditoría y convergencia del bucle (#350/#349).
//
// El problema que resuelve: una auditoría abierta ("crea issues hasta agotar la
// cola") no converge porque cada ronda vuelve a descubrir lo mismo. Este módulo
// mantiene una huella estable por hallazgo (`eje|archivo|línea|regla`), de modo
// que un hallazgo repetido se clasifica como `known` y no genera trabajo nuevo.
//
// Es PURO y sin dependencias: lo importan el runner (CLI/estado) y el navegador
// (ui.mjs) para que la UI no duplique la derivación.

export const AUDIT_SCHEMA = 1;
export const AUDIT_AXES = [
  "code",
  "tests",
  "perf",
  "security",
  "a11y",
  "ux",
  "feature-gap",
  "docs",
];
export const SEVERITIES = ["P1", "P2", "P3"];
export const FINDING_STATUSES = ["new", "known", "fixed", "wontfix"];

// Presupuesto decreciente de hallazgos nuevos por round: 12, 6, 3, 2, 2, …
// Es una guía, no un límite duro: `audit record` siempre registra (la evidencia
// no se pierde); el guard decide cuándo parar de abrir trabajo nuevo.
export function budgetForRound(round) {
  const r = Math.max(1, Number(round) || 1);
  return Math.max(2, Math.ceil(12 / 2 ** (r - 1)));
}

// #349: presupuesto de hallazgos del state. Si `audit_budget` (init
// --audit-budget) es un entero positivo manda como override; si no, la curva
// decreciente del round.
export function budgetForState(state = {}) {
  const override = Number(state?.audit_budget);
  if (Number.isInteger(override) && override > 0) return override;
  return budgetForRound(Math.max(1, Number(state?.round) || 1));
}

// #349: ¿el ledger ya cubre este eje (algún hallazgo registrado)? El guard de
// re-auditoría exige justificación cuando se re-abre un eje ya cubierto.
export function coveredAxis(audit, axis) {
  const current = normalizeAudit(audit);
  const target = norm(axis);
  return current.findings.some((f) => norm(f.axis) === target);
}

export function emptyAudit() {
  return { schema: AUDIT_SCHEMA, axes: {}, findings: [] };
}

function norm(value) {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

// "ruta/archivo.mjs:12" -> { file, line }. En Windows "C:\x\y.mjs:12" también
// funciona: solo se separa el último `:dígitos`.
export function splitFileRef(ref) {
  const raw = String(ref ?? "").trim();
  const m = /^(.*?):(\d+)$/.exec(raw);
  if (m && m[1]) return { file: m[1], line: Number(m[2]) };
  return { file: raw, line: null };
}

// Huella estable del hallazgo. No depende del título ni del orden de palabras:
// dos redacciones del mismo defecto (mismo archivo:línea y regla) colisionan.
export function fingerprint({ axis, file, line, rule } = {}) {
  const ref = splitFileRef(file);
  const lineNo = ref.line ?? (Number(line) > 0 ? Number(line) : null);
  return [
    norm(axis),
    norm(ref.file).replace(/\\/g, "/"),
    lineNo == null ? "" : String(lineNo),
    norm(rule) || "general",
  ].join("|");
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

// Normaliza un ledger leído de disco (o de un estado legacy). Nunca lanza:
// descarta entradas mal formadas en vez de romper el bucle.
export function normalizeAudit(raw) {
  if (!isPlainObject(raw)) return emptyAudit();
  const findings = (Array.isArray(raw.findings) ? raw.findings : [])
    .filter(
      (f) =>
        isPlainObject(f) &&
        typeof f.fp === "string" &&
        f.fp &&
        AUDIT_AXES.includes(norm(f.axis)) &&
        FINDING_STATUSES.includes(f.status),
    )
    .map((f) => ({
      fp: String(f.fp),
      axis: norm(f.axis),
      file: String(f.file ?? ""),
      line: Number.isInteger(Number(f.line)) && Number(f.line) > 0 ? Number(f.line) : null,
      rule: String(f.rule ?? "general"),
      severity: SEVERITIES.includes(f.severity) ? f.severity : "P3",
      round: Number(f.round) || 1,
      status: f.status,
      issue: Number.isInteger(Number(f.issue)) && Number(f.issue) > 0 ? Number(f.issue) : null,
      created_at: typeof f.created_at === "string" ? f.created_at : "",
      last_seen_round: Number(f.last_seen_round) || Number(f.round) || 1,
    }));
  return {
    schema: AUDIT_SCHEMA,
    axes: isPlainObject(raw.axes) ? raw.axes : {},
    findings,
  };
}

// Registra (o reconoce) un hallazgo. Devuelve una copia nueva del ledger.
// - `new`: primera vez que se ve esta huella.
// - `known`: ya estaba; no debe generar una issue nueva.
// - `regressed`: estaba marcado como corregido y reaparece.
export function recordFinding(audit, input = {}, { now = () => new Date().toISOString() } = {}) {
  const axis = norm(input.axis);
  if (!AUDIT_AXES.includes(axis)) {
    throw new Error(
      `eje inválido: ${String(input.axis ?? "")} (válidos: ${AUDIT_AXES.join(", ")})`,
    );
  }
  const severity = String(input.severity ?? "P3").toUpperCase();
  if (!SEVERITIES.includes(severity)) {
    throw new Error(
      `severidad inválida: ${String(input.severity)} (válidas: ${SEVERITIES.join(", ")})`,
    );
  }
  const { file, line } = splitFileRef(input.file ?? input.ref);
  if (!file) throw new Error("falta --file <archivo[:línea]>");
  const rule = norm(input.rule) || "general";
  const round = Math.max(1, Number(input.round) || 1);
  const fp = fingerprint({ axis, file, line, rule });
  const current = normalizeAudit(audit);
  const index = current.findings.findIndex((f) => f.fp === fp);

  if (index >= 0) {
    const previous = current.findings[index];
    const status = previous.status === "fixed" ? "regressed" : "known";
    const updated = {
      ...previous,
      // Un aviso repetido no sube la severidad por sí solo, pero sí refresca la
      // última ronda en la que se observó.
      last_seen_round: round,
    };
    const findings = current.findings.slice();
    findings[index] = updated;
    return { audit: { ...current, findings }, status, finding: updated, fp };
  }

  const finding = {
    fp,
    axis,
    file,
    line,
    rule,
    severity,
    round,
    status: "new",
    issue:
      Number.isInteger(Number(input.issue)) && Number(input.issue) > 0 ? Number(input.issue) : null,
    created_at: now(),
    last_seen_round: round,
  };
  return {
    audit: { ...current, findings: [...current.findings, finding] },
    status: "new",
    finding,
    fp,
  };
}

// Cambia el estado de un hallazgo conocido (fixed/wontfix/known).
export function setFindingStatus(audit, fp, status) {
  if (!FINDING_STATUSES.includes(status)) {
    throw new Error(`estado inválido: ${status} (válidos: ${FINDING_STATUSES.join(", ")})`);
  }
  const current = normalizeAudit(audit);
  const findings = current.findings.map((f) =>
    f.fp === fp ? { ...f, status, updated_at: new Date().toISOString() } : f,
  );
  return { ...current, findings };
}

// Resumen que consume la UI y `sf status`: cobertura por eje, presupuesto y
// señal de convergencia. Determinista para el mismo estado (sin reloj).
export function auditSummary(state = {}) {
  const audit = normalizeAudit(state.audit);
  const round = Math.max(1, Number(state.round) || 1);
  const axes = {};
  for (const axis of AUDIT_AXES) axes[axis] = { total: 0, open: 0, fixed: 0, this_round: 0 };

  for (const f of audit.findings) {
    const bucket = axes[f.axis] || (axes[f.axis] = { total: 0, open: 0, fixed: 0, this_round: 0 });
    bucket.total += 1;
    if (f.status === "fixed" || f.status === "wontfix") bucket.fixed += 1;
    else bucket.open += 1;
    if (f.round === round) bucket.this_round += 1;
  }

  const thisRound = audit.findings.filter((f) => f.round === round);
  const newThisRound = thisRound.filter((f) => f.status === "new");
  const material = newThisRound.filter((f) => f.severity === "P1" || f.severity === "P2");
  // #349: el resumen respeta el override `audit_budget` del state.
  const budgetTotal = budgetForState(state);
  const budgetUsed = newThisRound.length;
  const budgetRemaining = Math.max(0, budgetTotal - budgetUsed);
  const exhausted = budgetRemaining === 0;

  let converged = false;
  let reason = "auditing";
  if (state.status === "done") {
    converged = true;
    reason = "done";
  } else if (round > 1 && material.length === 0) {
    converged = true;
    reason = "no_new_material_findings";
  } else if (audit.findings.length === 0 && round === 1) {
    reason = "no_evidence_yet";
  }

  const latest = [...audit.findings]
    .sort(
      (a, b) =>
        String(b.created_at || "").localeCompare(String(a.created_at || "")) ||
        b.round - a.round ||
        a.fp.localeCompare(b.fp),
    )
    .slice(0, 5)
    .map((f) => ({
      fp: f.fp,
      axis: f.axis,
      severity: f.severity,
      file: f.file,
      line: f.line,
      rule: f.rule,
      status: f.status,
      round: f.round,
      issue: f.issue,
    }));

  return {
    schema: AUDIT_SCHEMA,
    round,
    converged,
    stop: converged || exhausted,
    reason,
    budget: { total: budgetTotal, used: budgetUsed, remaining: budgetRemaining, exhausted },
    findings: {
      total: audit.findings.length,
      open:
        audit.findings.length -
        audit.findings.filter((f) => f.status === "fixed" || f.status === "wontfix").length,
      fixed: audit.findings.filter((f) => f.status === "fixed" || f.status === "wontfix").length,
      new_this_round: newThisRound.length,
      material_this_round: material.length,
    },
    axes,
    latest,
  };
}
