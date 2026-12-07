// Adaptador de detección de capacidades del repo/owner vía gh CLI (#168, serie
// Graph-first round 4). En vez de esparcir llamadas `gh` directas por el runner,
// un único módulo sondea qué soporta el destino (Projects V2, issue types, custom
// fields, issue statuses nativos) y degrada con seguridad. Patrón blando como
// parseIssueList/getGithubStatus: cada sonda es independiente y NUNCA lanza al consumidor.
//
// Tri-estado por capacidad (no booleano) para no confundir "gh falló" con "no
// soportado" — ver review de #168: un pico transitorio de auth/rate-limit no debe
// desactivar la sincronización del Project en rounds posteriores. Valores:
//   true          -> soportado (sonda devolvió exit 0)
//   "unsupported" -> confirmado como no soportado (señal específica de gh)
//   "unknown"     -> no se pudo determinar (gh falló por auth/red/etc. o entrada inválida)
// Los consumidores (gh.mjs) SOLO omiten operaciones cuando el valor es "unsupported".
// `capabilities` (array) es la lista de confirmadas como soportadas; con gh caído
// por completo es [] y `notes` explica el motivo (criterio de aceptación de #168).
//
// FUERA de scope: consumo del canvas UI y olas 2-3 de la serie (#169-#182).
import { gh, repoSlug } from "./gh.mjs";
import { planningStatusesArgs } from "./issue-status.mjs";

export const UNSUPPORTED = "unsupported";
export const UNKNOWN = "unknown";

// Capacidad -> nombre canónico. El orden define el orden del array `capabilities`.
// issueStatuses (#170): Issue Statuses nativos (preview planning-statuses). Si no
// está confirmado como soportado, el runner sigue usando solo open/closed + state_reason.
export const KNOWN_CAPABILITIES = ["projectsV2", "issueTypes", "customFields", "issueStatuses"];

// El owner se inyecta en rutas de gh api y en --owner: debe ser un identificador
// GitHub sin "-" inicial (gh lo leería como flag). Mismo criterio que gh.mjs.
const OWNER_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
// Slug owner/name sin "-" inicial en el nombre (coherente con assertRepoSlug de gh.mjs).
const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[\w.-]+$/;

function assertOwner(owner) {
  if (typeof owner !== "string" || !OWNER_RE.test(owner)) {
    throw new Error(`owner inválido: ${JSON.stringify(owner)}`);
  }
  return owner;
}

function assertSlug(slug) {
  if (typeof slug !== "string" || !SLUG_RE.test(slug) || slug.split("/")[1].startsWith("-")) {
    throw new Error(`slug de repo inválido: ${JSON.stringify(slug)}`);
  }
  return slug;
}

// Señales específicas de "esta capacidad no está habilitada/soportada" (404, comando
// o flag desconocido, Projects deshabilitado). Ancladas al formato real de error de gh
// (prefijo "gh:"/"github:" o status HTTP 404/403) para evitar falsos positivos con
// command-echo (ej. 'projects not in expected scope' en errores de execFile).
// Cualquier OTRO error de gh (auth, red, rate limit) se considera "unknown".
const UNSUPPORTED_RE =
  /(?:\b(?:gh|github)\s*:\s*.*?(?:\b404\b|not found|could not be found|unknown (?:command|flag)|no such (?:command|flag)|\bdisabled\b|not available|not enabled)|\bHTTP\s+(?:404|403)\b)/i;

function classifyError(e) {
  const msg = String((e && e.message) || e || "");
  return UNSUPPORTED_RE.test(msg) ? UNSUPPORTED : UNKNOWN;
}

// Motivo recortado: los errores de gh mencionan slug/owner, nunca rutas locales, así
// que es seguro exponer un prefijo. Se limita para no inflar state.notes.
function shortReason(e) {
  return String((e && e.message) || e || "fallo desconocido").slice(0, 120);
}

// ---- Constructores de args (exportados para tests y para reutilización) ----------

// Projects V2: `gh project list` sólo funciona si el CLI soporta Projects y el owner
// tiene Projects habilitados. Cualquier salida con exit 0 cuenta como soportado.
export function projectsV2ProbeArgs(owner) {
  assertOwner(owner);
  return ["project", "list", "--owner", owner, "--format", "json"];
}

// Issue types (heredados de la org + overrides del repo). gh api devuelve 404 si el
// destino no tiene el feature => se clasifica como "unsupported".
export function issueTypesProbeArgs(slug) {
  assertSlug(slug);
  const [owner, name] = slug.split("/");
  return ["api", `/repos/${owner}/${name}/issue-types`];
}

// Custom fields (issue fields) son de nivel de organización. En repos de usuario
// personal el endpoint 404 y se degrada a "unsupported" (comportamiento esperado).
export function customFieldsProbeArgs(owner) {
  assertOwner(owner);
  return ["api", `/orgs/${owner}/issue-fields`];
}

// Issue Statuses nativos (#170): endpoint preview por repo. 404 => el destino no
// tiene el feature => "unsupported"; un fallo transitorio degrada a "unknown".
export function issueStatusesProbeArgs(slug) {
  assertSlug(slug);
  return planningStatusesArgs(slug);
}

// ---- Detección -------------------------------------------------------------------

// `runGh` es inyectable (mock en tests); por defecto usa el wrapper gh de gh.mjs,
// cuyo criterio de error es SOLO el exit code. Devuelve:
//   { capabilities: [...], byName: {projectsV2,issueTypes,customFields,issueStatuses}, notes }
// Esta función NUNCA lanza: repoSlug puede fallar si repo no es owner/name, y eso
// se captura aquí degradando TODO a "unknown" (intake, además, envuelve en try/catch).
export async function detectCapabilities(state, { runGh = gh } = {}) {
  let slug;
  let owner;
  let slugError = null;
  try {
    slug = repoSlug(state);
    [owner] = slug.split("/");
  } catch (e) {
    slugError = shortReason(e);
  }

  const byName = {
    projectsV2: UNKNOWN,
    issueTypes: UNKNOWN,
    customFields: UNKNOWN,
    issueStatuses: UNKNOWN,
  };
  const notes = [];

  // Cada sonda es completamente independiente y blanda: ni la construcción de args
  // (assertOwner/assertSlug) ni la llamada a gh pueden propagar una excepción.
  const probe = async (name, buildArgs) => {
    if (slugError) {
      notes.push(`${name}: ${slugError}`);
      return;
    }
    let args;
    try {
      args = buildArgs();
    } catch (e) {
      notes.push(`${name}: ${shortReason(e)}`);
      return;
    }
    try {
      await runGh(args);
      byName[name] = true;
    } catch (e) {
      byName[name] = classifyError(e);
      notes.push(`${name}: ${shortReason(e)}`);
    }
  };

  await probe("projectsV2", () => projectsV2ProbeArgs(owner));
  await probe("issueTypes", () => issueTypesProbeArgs(slug));
  await probe("customFields", () => customFieldsProbeArgs(owner));
  await probe("issueStatuses", () => issueStatusesProbeArgs(slug));

  // Cap de notes: dedupe estable (por string exacto) y límite de longitud.
  const MAX_NOTES_LENGTH = 4000;
  const uniqueNotes = [...new Set(notes)];
  let notesStr = uniqueNotes.join("; ");
  if (notesStr.length > MAX_NOTES_LENGTH) {
    notesStr = notesStr.slice(0, MAX_NOTES_LENGTH) + "…[truncated]";
  }

  return {
    detected_at: new Date().toISOString(),
    capabilities: KNOWN_CAPABILITIES.filter((c) => byName[c] === true),
    byName,
    notes: notesStr,
  };
}
