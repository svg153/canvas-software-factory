// Relaciones no bloqueantes (#175, GF-12, serie Graph-first round 4).
//
// Invariante central: una relación "relates-to" es INFORMATIVA. Nunca entra en
// el grafo de scheduling (`depends_on`) ni altera el orden topológico. Un
// `duplicate` tampoco completa trabajo por sí mismo: sin un mapeo canónico
// aprobado, la dependencia sigue bloqueada (ver delivery.mjs/#174).
//
// Este módulo es puro: normaliza lo que llegue del exterior a un modelo
// explícito y seguro, sin escrituras ni llamadas de red salvo la sonda de
// capacidad, que es inyectable.

export const RELATION_KINDS = ["relates_to", "duplicate"];

// Tipos de relación que pueden afectar al scheduling. Por diseño: NINGUNO.
export const SCHEDULING_RELATION_KINDS = [];

export function relationAffectsScheduling(kind) {
  return SCHEDULING_RELATION_KINDS.includes(String(kind || ""));
}

// Un duplicate NUNCA satisface una dependencia: solo el merge verificado lo
// hace (#174). Se expone para que ningún consumidor lo asuma.
export function relationSatisfiesDependency() {
  return false;
}

function normalizeRepo(repo, fallbackSlug) {
  const raw = String(repo || "").trim();
  if (/^[\w.-]+\/[\w.-]+$/.test(raw)) return raw;
  return fallbackSlug || null;
}

// Normaliza relaciones crudas a `{ kind, repo, number, scheduling:false }`.
// - solo kinds conocidos;
// - descarta self-loops y números inválidos;
// - deduplica por (repo, number, kind);
// - `cross_repo` marca las que salen del repo actual.
export function normalizeRelations(raw, { slug = null, selfNumber = null } = {}) {
  const list = Array.isArray(raw) ? raw : [];
  const seen = new Set();
  const out = [];
  const dropped = [];
  for (const item of list) {
    const kind = String(item?.kind ?? item?.type ?? "").trim();
    if (!RELATION_KINDS.includes(kind)) {
      dropped.push({ reason: `kind no soportado: ${JSON.stringify(kind)}` });
      continue;
    }
    if (item?.canonical === true) {
      // Un mapeo canónico aprobado sigue sin ser una arista de scheduling; se
      // conserva la marca para que el consumidor decida, nunca auto-libera.
      dropped.push({ reason: "mapeo canónico: no se convierte en dependencia" });
      continue;
    }
    const number = Number(item?.number);
    if (!Number.isInteger(number) || number < 1) {
      dropped.push({ reason: `número inválido: ${JSON.stringify(item?.number)}` });
      continue;
    }
    if (selfNumber !== null && number === Number(selfNumber) && !item?.repo) {
      dropped.push({ reason: "self-loop" });
      continue;
    }
    const repo = normalizeRepo(item?.repo, slug);
    if (selfNumber !== null && number === Number(selfNumber) && repo === slug) {
      dropped.push({ reason: "self-loop" });
      continue;
    }
    const key = `${repo || ""}#${number}:${kind}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      kind,
      repo,
      number,
      cross_repo: Boolean(repo && slug && repo !== slug),
      scheduling: false,
    });
  }
  return { relations: out, dropped };
}

// Sonda de capacidad: ¿expone el destino relaciones "relates-to"?
// Hoy no existe un endpoint documentado de relates-to en REST/GraphQL, así que
// la respuesta honesta es "no soportado" y el llamador degrada explícitamente
// (sin inventar endpoints ni hacer scraping). Inyectable para el futuro.
export async function discoverRelationCapability({ runGh } = {}) {
  if (typeof runGh !== "function") {
    return {
      supported: false,
      relations: false,
      duplicates: true,
      note: "sin runGh: relates-to no disponible (duplicates vía state_reason)",
    };
  }
  return {
    supported: false,
    relations: false,
    duplicates: true,
    note: "relates-to no tiene endpoint documentado; duplicates se leen de state_reason",
  };
}

// Adopta las relaciones en el state SIN tocar depends_on (invariante de #175).
// Devuelve cuántas issues cambiaron. No escribe en disco.
export function attachRelations(state, relationsByIssue, { slug = null } = {}) {
  const issues = Array.isArray(state?.issues) ? state.issues : [];
  let changed = 0;
  for (const it of issues) {
    const n = Number(it?.number);
    if (!Number.isInteger(n)) continue;
    const raw = relationsByIssue instanceof Map ? relationsByIssue.get(n) : relationsByIssue?.[n];
    if (!raw) continue;
    const { relations } = normalizeRelations(raw, { slug, selfNumber: n });
    const prev = JSON.stringify(it.relations ?? []);
    const next = JSON.stringify(relations);
    if (prev !== next) {
      it.relations = relations;
      changed += 1;
    }
  }
  return { changed };
}
