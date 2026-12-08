// Issue Types y Fields nativos (#173, GF-04, serie Graph-first round 4).
//
// Los tipos/campos de issue son personalizables por cuenta/org y la feature
// está en preview. Este módulo:
//   1. DESCUBRE lo disponible con sondas tolerantes (repo → org) y degrada a
//      `unsupported` con nota explícita (nunca rompe el run).
//   2. MAPEA tipos lógicos Epic/Phase/Task/Spike a los nativos por nombre
//      normalizado, con fallback Feature/Task.
//   3. Lee/escribe campos por ID real; prioriza Priority, Effort, Start date,
//      Target date. Los valores de campos restringidos NUNCA se registran.
//
// Reglas duras: sin opt-in (`issue_types_opt_in === true`) no se escribe nada;
// nunca se cambia un setting global; la prioridad no es una dependencia.
// Núcleo puro + lectura inyectable, como issue-status.mjs (#170).

export const LOGICAL_TYPES = ["Epic", "Phase", "Task", "Spike"];
export const PRIORITY_FIELDS = ["Priority", "Effort", "Start date", "Target date"];

const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[\w.-]+$/;

function assertSlug(slug) {
  if (typeof slug !== "string" || !SLUG_RE.test(slug) || slug.split("/")[1].startsWith("-")) {
    throw new Error(`slug de repo inválido: ${JSON.stringify(slug)}`);
  }
}

// Normalización compatible con la de issue-status.mjs: minúsculas y solo alfanumérico.
export function normalizeName(name) {
  return String(name || "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

// --- Sondas -----------------------------------------------------------------

export function repoIssueTypesArgs(slug) {
  assertSlug(slug);
  const [owner, repo] = slug.split("/");
  return ["api", `/repos/${owner}/${repo}/issue-types`];
}

export function orgIssueTypesArgs(slug) {
  assertSlug(slug);
  const [owner] = slug.split("/");
  return ["api", `/orgs/${owner}/issue-types`];
}

export function repoIssueFieldsArgs(slug) {
  assertSlug(slug);
  const [owner, repo] = slug.split("/");
  return ["api", `/repos/${owner}/${repo}/issue-fields`];
}

export function orgIssueFieldsArgs(slug) {
  assertSlug(slug);
  const [owner] = slug.split("/");
  return ["api", `/orgs/${owner}/issue-fields`];
}

function parseList(stdout) {
  try {
    const data = JSON.parse(stdout);
    if (Array.isArray(data)) return data;
    if (Array.isArray(data?.items)) return data.items;
    return [];
  } catch {
    return [];
  }
}

// Sondea un endpoint candidato. Ignora el campo `enabled` (opt-in es del
// llamador); devuelve status explícito para que el caller degrade.
async function probe(args, runGh) {
  try {
    const list = parseList(await runGh(args));
    return { ok: true, list };
  } catch (e) {
    const msg = String(e?.message || e || "").toLowerCase();
    const unsupported = /404|403|not found|forbidden|not supported/.test(msg);
    return { ok: false, unsupported, note: String(e?.message || e).slice(0, 120) };
  }
}

// Descubre tipos nativos. Prueba repo y luego org; el primero que responda gana.
export async function discoverIssueTypes(slug, { runGh } = {}) {
  if (typeof runGh !== "function") throw new Error("discoverIssueTypes: runGh es obligatorio");
  const repo = await probe(repoIssueTypesArgs(slug), runGh);
  if (repo.ok) return { supported: true, scope: "repo", types: mapTypeList(repo.list), note: "" };
  const org = await probe(orgIssueTypesArgs(slug), runGh);
  if (org.ok) return { supported: true, scope: "org", types: mapTypeList(org.list), note: "" };
  return {
    supported: false,
    scope: null,
    types: [],
    note: "issue-types no disponibles (preview): fallback a metadata lógica",
  };
}

// Descubre campos nativos. Mismo patrón repo → org.
export async function discoverIssueFields(slug, { runGh } = {}) {
  if (typeof runGh !== "function") throw new Error("discoverIssueFields: runGh es obligatorio");
  const repo = await probe(repoIssueFieldsArgs(slug), runGh);
  if (repo.ok) return { supported: true, scope: "repo", fields: mapFieldList(repo.list), note: "" };
  const org = await probe(orgIssueFieldsArgs(slug), runGh);
  if (org.ok) return { supported: true, scope: "org", fields: mapFieldList(org.list), note: "" };
  return {
    supported: false,
    scope: null,
    fields: [],
    note: "issue-fields no disponibles (preview): se conserva la metadata del body",
  };
}

// --- Mapeo puro --------------------------------------------------------------

// Tolerante: acepta {id,name,color,description,enabled} o variantes.
export function mapTypeList(raw) {
  const list = Array.isArray(raw) ? raw : [];
  const seen = new Set();
  const out = [];
  for (const t of list) {
    const name = typeof t?.name === "string" ? t.name.trim() : "";
    if (!name) continue;
    const key = normalizeName(name);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      id: Number.isInteger(Number(t?.id)) ? Number(t.id) : null,
      name,
      normalized: key,
      description: typeof t?.description === "string" ? t.description : null,
    });
  }
  return out;
}

// Campos: se conservan solo datos públicos; `restricted` marca visibilidad.
export function mapFieldList(raw) {
  const list = Array.isArray(raw) ? raw : [];
  const out = [];
  for (const f of list) {
    const name = typeof f?.name === "string" ? f.name.trim() : "";
    if (!name) continue;
    const visibility = String(f?.visibility || f?.visible_to || "public").toLowerCase();
    out.push({
      id: Number.isInteger(Number(f?.id)) ? Number(f.id) : null,
      name,
      normalized: normalizeName(name),
      data_type: typeof f?.data_type === "string" ? f.data_type : null,
      visibility,
      restricted: visibility !== "public",
      single_select_options: Array.isArray(f?.single_select_options)
        ? f.single_select_options.filter((o) => typeof o?.name === "string").map((o) => o.name)
        : [],
    });
  }
  return out;
}

// Mapea los tipos lógicos a los nativos disponibles.
// Fallback: Feature para Epic/Phase, Task para Task/Spike (si existen).
export function mapLogicalTypes(types) {
  const byName = new Map((types || []).map((t) => [t.normalized, t]));
  const mapping = {};
  const fallbackFeature = byName.get("feature");
  const fallbackTask = byName.get("task");
  for (const logical of LOGICAL_TYPES) {
    const direct = byName.get(normalizeName(logical));
    if (direct) {
      mapping[logical] = { native: direct.name, id: direct.id, via: "direct" };
      continue;
    }
    const fallback = logical === "Epic" || logical === "Phase" ? fallbackFeature : fallbackTask;
    mapping[logical] = fallback
      ? { native: fallback.name, id: fallback.id, via: "fallback" }
      : { native: null, id: null, via: "none" };
  }
  return mapping;
}

// Resuelve el tipo nativo de un item del draft (por campo `logical_type` o por
// heurística de título). Devuelve null si no hay mapping aplicable.
export function resolveNativeType(item, mapping) {
  const logical = String(item?.logical_type || item?.type || "").trim();
  if (!logical || !mapping || typeof mapping !== "object") return null;
  const entry = mapping[logical];
  if (!entry || !entry.native) return null;
  return entry;
}

// Valores de campos para un item, por NOMBRE de campo. Solo devuelve campos
// cuyo nombre existe y no son restringidos. `null` si no hay datos.
export function selectFieldValues(item, fields) {
  const values = item?.fields;
  if (!values || typeof values !== "object") return [];
  const byName = new Map((fields || []).map((f) => [f.normalized, f]));
  const out = [];
  for (const [key, value] of Object.entries(values)) {
    const field = byName.get(normalizeName(key));
    if (!field || field.restricted || field.id === null) continue;
    out.push({ id: field.id, name: field.name, value });
  }
  return out;
}

// Descripción segura de un campo para logs: nunca el valor si es restringido.
export function describeField(field) {
  if (!field) return null;
  return {
    id: field.id,
    name: field.name,
    data_type: field.data_type,
    restricted: field.restricted === true,
    value: field.restricted ? "[redactado]" : undefined,
  };
}
