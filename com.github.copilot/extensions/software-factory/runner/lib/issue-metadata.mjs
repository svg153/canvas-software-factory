// Mapeo opt-in de issue types nativos de GitHub e issue fields al estado local
// (#173, serie Graph-first round 4, GF-04). GitHub expone "issue types" (Task, Bug,
// Feature...) a nivel de repo y "issue fields" (Priority, Effort, fechas, multi-select...)
// a nivel de organización: la capa nativa que la serie Graph-first quiere usar en vez de
// labels/Project fields. Este módulo DESCUBRE esa metadata y la proyecta a state local,
// pero SOLO si el usuario la activa de forma explícita:
//
//   1. Flag de opt-in: state.config.graphFirstIssueTypes=true o la variable de entorno
//      SF_GRAPH_FIRST_ISSUE_TYPES. Sin flag explícito, todo es NOOP silencioso (el flujo
//      por defecto queda intacto; missing/403 nunca es un bloqueante de uso básico).
//   2. Capability gate tri-estado (patrón de #168): solo se mapea una capability cuando el
//      adaptador la confirmó como soportada (=== true). "unsupported" (404/feature ausente)
//      y "unknown" (gh falló por auth/red/rate-limit) NO activan el mapeo — fail-safe para
//      no proyectar metadata a medias sobre una conexión o permisos inestables.
//
// Es de SOLO LECTURA: descarga type/fields y los refleja en state.issueMetadata; no escribe
// valores de vuelta en GitHub (eso pertenece a otras issues de la serie). Cada sonda es
// blanda y nunca lanza al consumidor, igual que capabilities.mjs / parseIssueList. Los
// valores de campos restringidos NO se exponen (criterio de #173: don't log restricted).
import { gh, repoSlug } from "./gh.mjs";
import { issueTypesProbeArgs, customFieldsProbeArgs } from "./capabilities.mjs";

// Flag de opt-in vía variable de entorno. El mapeo NUNCA se activa por defecto.
export const FLAG_ENV = "SF_GRAPH_FIRST_ISSUE_TYPES";

// Tipos lógicos que la fábrica quisiera reflejar con el type nativo. Solo se mapean si
// existen en GitHub; si no hay ninguno, fallback a Feature/Task (criterio de #173).
export const LOGICAL_TYPES = ["Epic", "Phase", "Task", "Spike"];
export const FALLBACK_TYPES = ["Feature", "Task"];

// Campos que la fábrica prioriza; el resto se conserva pero sin prioridad (#173).
export const PRIORITY_FIELDS = ["Priority", "Effort", "Start date", "Target date"];
export const OPTIONAL_FIELDS = ["Risk", "Area"];

// data_type válidos de un issue field (REST /orgs/{org}/issue-fields).
const FIELD_DATA_TYPES = ["text", "date", "single_select", "multi_select", "number"];
// Visibilidades cuyos valores no son públicos: no se exponen sus opciones.
const RESTRICTED_VISIBILITIES = new Set(["restricted", "organization_members_only"]);

// Normaliza un nombre de type/field/campo para comparar sin depender de mayúsculas,
// espacios ni guiones/bajos: "Start date" == "start_date" == "Start-Date".
function normName(s) {
  return String(s ?? "")
    .toLowerCase()
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// Comunes: falso por defecto, explícito en "0","false","no","off", cualquier otro valor
// no vacío es verdadero. Sirve tanto para flag de config como de env.
function isTruthyFlag(v) {
  if (v == null) return false;
  if (typeof v === "boolean") return v;
  const s = String(v).trim();
  if (s === "") return false;
  if (/^(0|false|no|off)$/i.test(s)) return false;
  return true;
}

// ---- Flag de opt-in -------------------------------------------------------------------

// state.config.graphFirstIssueTypes tiene prioridad; si no está, se cae a la variable de
// entorno SF_GRAPH_FIRST_ISSUE_TYPES. Valores falsy explícitos ("0","false","no","off")
// desactivan; cualquier otro valor no vacío activa. Ausente o "" => desactivado.
export function graphFirstIssueTypesEnabled(state, env = process.env) {
  const cfg = state && state.config && typeof state.config === "object" ? state.config : null;
  if (cfg && cfg.graphFirstIssueTypes != null) return isTruthyFlag(cfg.graphFirstIssueTypes);
  return isTruthyFlag(env && env[FLAG_ENV]);
}

// ---- Parseo (blando: basura o salida no-array => []) ----------------------------------

// GET /repos/{owner}/{name}/issue-types -> [{id, node_id, name, description, ...}].
export function parseIssueTypes(stdout) {
  let data;
  try {
    data = JSON.parse(stdout);
  } catch {
    return [];
  }
  if (!Array.isArray(data)) return [];
  return data
    .filter((t) => t && t.id != null && t.name != null)
    .map((t) => ({
      id: Number(t.id),
      name: String(t.name),
      description: t.description != null ? String(t.description) : null,
    }));
}

// GET /orgs/{org}/issue-fields -> [{id, name, data_type, visibility, options[]}].
export function parseIssueFields(stdout) {
  let data;
  try {
    data = JSON.parse(stdout);
  } catch {
    return [];
  }
  if (!Array.isArray(data)) return [];
  return data
    .filter((f) => f && f.id != null && f.name != null)
    .map((f) => {
      const restricted = RESTRICTED_VISIBILITIES.has(String(f.visibility ?? ""));
      return {
        id: Number(f.id),
        name: String(f.name),
        dataType: FIELD_DATA_TYPES.includes(f.data_type) ? f.data_type : "text",
        restricted,
        // Un field restringido no expone sus opciones (valores potencialmente sensibles):
        // se conserva la definición (id/name/dataType) pero no los valores.
        options:
          !restricted && Array.isArray(f.options)
            ? f.options
                .filter((o) => o && o.name != null)
                .map((o) => ({ id: o.id != null ? Number(o.id) : null, name: String(o.name) }))
            : null,
      };
    });
}

// ---- Mapeo puro (sin gh) ----------------------------------------------------------------

// Proyecta type/fields ya descubiertos a la forma que consume la fábrica. Determinista y
// sin efectos secundarios: recibe lo parseado y devuelve el mapeo local. Reutiliza fields
// en vez de duplicar los del Project (la proyección es una sola fuente local).
export function mapNativeMetadata({ issueTypes = [], issueFields = [] } = {}) {
  const byNorm = (list) => {
    const m = new Map();
    for (const it of list) {
      const k = normName(it.name);
      if (k && !m.has(k)) m.set(k, it);
    }
    return m;
  };
  const typeIndex = byNorm(issueTypes);
  // Tipos lógicos presentes nativamente; los ausentes se listan para visibilidad.
  const matched = [];
  const missing = [];
  for (const logical of LOGICAL_TYPES) {
    const hit = typeIndex.get(normName(logical));
    if (hit) matched.push({ logical, id: hit.id, name: hit.name });
    else missing.push(logical);
  }
  // Fallback Feature/Task solo si no se mapeó ningún tipo lógico (criterio de #173).
  let fallback = null;
  if (matched.length === 0) {
    for (const fb of FALLBACK_TYPES) {
      const hit = typeIndex.get(normName(fb));
      if (hit) {
        fallback = { id: hit.id, name: hit.name };
        break;
      }
    }
  }
  // Campos: marca prioridad/opcional y conserva dataType + opciones (salvo restringido).
  const fields = issueFields.map((f) => ({
    id: f.id,
    name: f.name,
    dataType: f.dataType,
    restricted: f.restricted,
    priority: PRIORITY_FIELDS.some((p) => normName(p) === normName(f.name)),
    optional: OPTIONAL_FIELDS.some((p) => normName(p) === normName(f.name)),
    options: f.options,
  }));
  return { types: { matched, missing, fallback }, fields };
}

// ---- Descubrimiento (gh inyectable; reutiliza las sondas del adapter #168) ---------------

export async function discoverIssueTypes(slug, { runGh = gh } = {}) {
  // Misma ruta que la sonda de capacidades (#168): /repos/{owner}/{name}/issue-types.
  return parseIssueTypes(await runGh(issueTypesProbeArgs(slug)));
}

export async function discoverIssueFields(owner, { runGh = gh } = {}) {
  // Misma ruta que la sonda de capacidades (#168): /orgs/{owner}/issue-fields.
  return parseIssueFields(await runGh(customFieldsProbeArgs(owner)));
}

// ---- Orquestador (gate + descubrimiento + mapeo) -----------------------------------------

// Normaliza la entrada de capacidades: acepta el resultado completo de detectCapabilities
// ({byName}) o un byName directo. Ausente => {} (todo desconocido => NOOP fail-safe).
function byNameOf(capabilities) {
  if (!capabilities || typeof capabilities !== "object") return {};
  return capabilities.byName && typeof capabilities.byName === "object"
    ? capabilities.byName
    : capabilities;
}

// Gate tri-estado + descubrimiento + proyección. Devuelve { applied, reason, types, fields,
// notes }. NO lanza: cualquier fallo de gh o slug inválido degrada a NOOP con nota (así
// intake y demás consumidores son seguros). Solo marca applied cuando el flag está activo Y
// al menos una capability está confirmada como soportada.
export async function syncNativeIssueMetadata(
  state,
  { runGh = gh, capabilities, env = process.env, persistState = async () => {} } = {},
) {
  const result = { applied: false, reason: "", types: null, fields: null, notes: [] };

  // 1) Flag de opt-in: sin él, NOOP silencioso aunque la capability exista.
  if (!graphFirstIssueTypesEnabled(state, env)) {
    result.reason = `opt-in desactivado (state.config.graphFirstIssueTypes / ${FLAG_ENV})`;
    return result;
  }

  // 2) Capability gate tri-estado (patrón #168). Sin detección previa => unknown => NOOP.
  const byName = byNameOf(capabilities ?? state?.capabilities);
  const typesSupported = byName.issueTypes === true;
  const fieldsSupported = byName.customFields === true;
  if (!typesSupported && !fieldsSupported) {
    result.reason = `capabilities no confirmadas (issueTypes=${String(byName.issueTypes)}, customFields=${String(byName.customFields)}); NOOP fail-safe`;
    return result;
  }

  // 3) Descubrimiento + mapeo de cada capability confirmada, por separado.
  let slug;
  try {
    slug = repoSlug(state);
  } catch (e) {
    result.reason = `slug inválido: ${String(e.message).slice(0, 120)}`;
    return result;
  }
  const owner = slug.split("/")[0];

  let issueTypes = [];
  let issueFields = [];
  if (typesSupported) {
    try {
      issueTypes = await discoverIssueTypes(slug, { runGh });
    } catch (e) {
      result.notes.push(`issue-types: ${String(e.message).slice(0, 120)}`);
    }
  } else {
    result.notes.push("issueTypes: omitido (no soportado/desconocido)");
  }
  if (fieldsSupported) {
    try {
      issueFields = await discoverIssueFields(owner, { runGh });
    } catch (e) {
      result.notes.push(`issue-fields: ${String(e.message).slice(0, 120)}`);
    }
  } else {
    result.notes.push("customFields: omitido (no soportado/desconocido)");
  }

  // 4) Proyección a state local. El gate ya pasó (flag + capability soportada), así que se
  // marca applied aunque alguna sonda devuelva [] o falle (las notas explican el motivo).
  const mapping = mapNativeMetadata({ issueTypes, issueFields });
  state.issueMetadata = {
    synced_at: new Date().toISOString(),
    source: { issueTypes: typesSupported, customFields: fieldsSupported },
    types: mapping.types,
    fields: mapping.fields,
  };
  result.applied = true;
  result.reason = "ok";
  result.types = mapping.types;
  result.fields = mapping.fields;
  await persistState();
  return result;
}
