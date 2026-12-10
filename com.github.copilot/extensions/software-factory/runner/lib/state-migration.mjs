// Migración versionada del estado local (#180, GF-11, round 4 Graph-first).
//
// El estado vive en `<repo>/.software-factory/state.json` y hasta ahora no tenía
// versión de esquema. Los runs legacy pueden arrastrar `depends_on` con ids de
// draft, campos nuevos ausentes y PRs sin status. Este módulo define una
// migración:
//   - PURA y repetible: `planMigration` calcula cambios/conflictos sin mutar;
//   - NO destructiva: nunca borra issues, tareas, seeds ni PRs;
//   - NO altera el flujo: status/phase/round se conservan; `delivery` ausente
//     sigue bloqueando (el fallback de #174 no se degrada);
//   - los conflictos se REPORTAN; resolverlos es decisión del usuario.
//
// El backup y la escritura los hace el CLI (`sf migrate`), no este módulo.

import { emptyAudit } from "./audit.mjs";

export const CURRENT_SCHEMA = 2;

// Campos que un estado v2 debe tener con un default seguro.
const ARRAY_DEFAULTS = ["issues", "tasks", "prs", "seeds", "notes"];

export function detectSchema(state) {
  const v = Number(state?.schema_version);
  return Number.isInteger(v) && v > 0 ? v : 1;
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

// Normaliza una referencia a número de issue. Acepta 12, "12" y "#12".
// Cualquier otra forma (id de draft, título) es un conflicto, no un descarte.
export function normalizeDepRef(ref) {
  if (typeof ref === "number" && Number.isFinite(ref)) {
    const n = Math.trunc(ref);
    return n > 0 ? n : null;
  }
  if (typeof ref === "string") {
    const m = /^#?(\d+)$/.exec(ref.trim());
    if (m) {
      const n = Number(m[1]);
      return n > 0 ? n : null;
    }
  }
  return null;
}

// Plan de migración: { from, to, needed, changes, conflicts, warnings }.
// No muta el estado. `changes` describe lo que applyMigration hará.
export function planMigration(state) {
  const from = detectSchema(state);
  const changes = [];
  const conflicts = [];
  const warnings = [];
  if (!isPlainObject(state)) {
    return {
      from,
      to: CURRENT_SCHEMA,
      needed: false,
      changes,
      conflicts: [{ kind: "state", reason: "estado ausente o no es un objeto" }],
      warnings,
    };
  }
  // Un estado marcado con el esquema vigente puede seguir teniendo campos mal
  // formados (editados a mano, generados por terceros). La migración también
  // actúa como validador: se escanea siempre, no solo al subir de versión.

  for (const key of ARRAY_DEFAULTS) {
    if (key === "notes") continue;
    if (!Array.isArray(state[key])) {
      changes.push({ kind: "default", path: key, value: [] });
    }
  }

  const issues = Array.isArray(state.issues) ? state.issues : [];
  const seen = new Map();
  issues.forEach((issue, index) => {
    if (!isPlainObject(issue)) {
      conflicts.push({ kind: "issue", index, reason: "issue no es un objeto" });
      return;
    }
    const n = Number(issue.number);
    if (!Number.isInteger(n) || n < 1) {
      conflicts.push({
        kind: "issue",
        index,
        reason: "issue sin número real (no materializada?)",
      });
    } else if (seen.has(n)) {
      conflicts.push({
        kind: "duplicate",
        index,
        number: n,
        reason: `número de issue duplicado (también en índice ${seen.get(n)})`,
      });
    } else {
      seen.set(n, index);
    }
    if (!Array.isArray(issue.depends_on)) {
      changes.push({ kind: "default", path: `issues[${index}].depends_on`, value: [] });
    } else {
      const normalized = [];
      for (const ref of issue.depends_on) {
        const num = normalizeDepRef(ref);
        if (num === null) {
          conflicts.push({
            kind: "dep_ref",
            issue: issue.number ?? index,
            ref,
            reason: "referencia de dependencia no numérica (id de draft legacy?)",
          });
        } else if (!normalized.includes(num)) {
          normalized.push(num);
        }
      }
      if (JSON.stringify(normalized) !== JSON.stringify(issue.depends_on)) {
        changes.push({
          kind: "normalize",
          path: `issues[${index}].depends_on`,
          before: issue.depends_on,
          value: normalized,
        });
      }
    }
    if (!Array.isArray(issue.relations)) {
      changes.push({ kind: "default", path: `issues[${index}].relations`, value: [] });
    }
    if (issue.delivery !== undefined && !isPlainObject(issue.delivery)) {
      conflicts.push({
        kind: "delivery",
        issue: issue.number ?? index,
        reason: "delivery no es un objeto; se descarta el valor inválido",
      });
    }
  });

  for (const [index, pr] of (Array.isArray(state.prs) ? state.prs : []).entries()) {
    if (!Number.isInteger(Number(pr?.number))) {
      conflicts.push({ kind: "pr", index, reason: "PR sin número" });
    } else if (typeof pr.status !== "string") {
      changes.push({ kind: "default", path: `prs[${index}].status`, value: "open" });
    }
  }

  // #350: estados anteriores al ledger de auditoría reciben uno vacío. No es un
  // conflicto: el ledger es aditivo y la UI muestra "sin evidencia todavía".
  if (!isPlainObject(state.audit)) {
    changes.push({ kind: "default", path: "audit", value: emptyAudit() });
  }

  if (typeof state.notes !== "string") warnings.push("notes no es string; se conservará vacío");
  // `needed` refleja solo lo que la migración puede REPARAR (cambios aplicables)
  // o una subida de esquema. Los conflictos se reportan pero no se auto-resuelven,
  // así que no re-disparan la migración (idempotencia).
  const needed = changes.length > 0 || from < CURRENT_SCHEMA;
  return { from, to: CURRENT_SCHEMA, needed, changes, conflicts, warnings };
}

// Aplica la migración devolviendo una copia nueva (no muta la entrada).
// Nunca elimina datos: los conflictos se dejan intactos y se informan.
export function applyMigration(state, { now = () => new Date().toISOString() } = {}) {
  const plan = planMigration(state);
  if (!isPlainObject(state)) return { state, plan, applied: false };
  if (!plan.needed) return { state, plan, applied: false };

  const next = structuredClone(state);
  next.schema_version = CURRENT_SCHEMA;
  next.schema_migrated_at = now();
  next.schema_migration = {
    from: plan.from,
    to: CURRENT_SCHEMA,
    changes: plan.changes.length,
    conflicts: plan.conflicts.length,
  };
  for (const key of ARRAY_DEFAULTS) {
    if (key === "notes") continue;
    if (!Array.isArray(next[key])) next[key] = [];
  }
  if (typeof next.notes !== "string") next.notes = "";
  if (!isPlainObject(next.audit)) next.audit = emptyAudit();
  next.issues = next.issues.map((issue, index) => {
    if (!isPlainObject(issue)) return issue;
    const out = { ...issue };
    // Un valor no-array (p. ej. `depends_on: 3`) se normaliza a lista en vez de
    // descartarse: perder la arista sería peor que el campo mal formado.
    const rawDeps = Array.isArray(out.depends_on)
      ? out.depends_on
      : out.depends_on === undefined || out.depends_on === null || out.depends_on === ""
        ? []
        : [out.depends_on];
    const normalized = [];
    for (const ref of rawDeps) {
      const num = normalizeDepRef(ref);
      if (num !== null && !normalized.includes(num)) normalized.push(num);
    }
    out.depends_on = normalized;
    if (!Array.isArray(out.relations)) out.relations = [];
    if (out.delivery !== undefined && !isPlainObject(out.delivery)) delete out.delivery;
    // El conflicto de refs no numéricas se informa, pero no se inventa el número.
    if (plan.conflicts.some((c) => c.kind === "dep_ref" && c.issue === (issue.number ?? index))) {
      out.depends_on_conflicts = true;
    }
    return out;
  });
  next.prs = next.prs.map((pr) =>
    isPlainObject(pr) ? (typeof pr.status === "string" ? pr : { ...pr, status: "open" }) : pr,
  );
  return { state: next, plan, applied: true };
}

// Resumen legible para el CLI/UI (sin datos sensibles).
export function summarizeMigration(plan) {
  return {
    from: plan.from,
    to: plan.to,
    needed: plan.needed,
    changes: plan.changes.length,
    conflicts: plan.conflicts.length,
    warnings: plan.warnings.length,
    conflict_kinds: [...new Set(plan.conflicts.map((c) => c.kind))],
  };
}
