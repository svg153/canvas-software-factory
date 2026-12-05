// Adaptador de detección de capacidades del repo/owner vía gh CLI (#168, serie
// Graph-first round 4). En vez de esparcir llamadas `gh` directas por el runner,
// un único módulo sondea qué soporta el destino (Projects V2, issue types, custom
// fields, issue statuses nativos) y degrada con seguridad: si gh falla (auth, versión sin el comando, 404),
// la capacidad NO se marca y se anota el motivo — nunca lanza. Es el mismo patrón
// blando de parseIssueList/getGithubStatus: basura o fallo => resultado vacío con nota.
//
// FUERA de scope: consumo del canvas UI y olas 2-3 de la serie (#169-#182).
import { gh, repoSlug } from "./gh.mjs";
import { planningStatusesArgs } from "./issue-status.mjs";

// Capacidad -> nombre canónico. El orden define el orden del array `capabilities`.
// issueStatuses (#170): Issue Statuses nativos (preview planning-statuses); si no
// está soportado, el runner sigue usando solo open/closed + state_reason.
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
// destino no tiene el feature, y gh sale con exit != 0 => no soportado.
export function issueTypesProbeArgs(slug) {
  assertSlug(slug);
  const [owner, name] = slug.split("/");
  return ["api", `/repos/${owner}/${name}/issue-types`];
}

// Custom fields (issue fields) son de nivel de organización. En repos de usuario
// personal el endpoint 404 y se degrada a no soportado (comportamiento esperado).
export function customFieldsProbeArgs(owner) {
  assertOwner(owner);
  return ["api", `/orgs/${owner}/issue-fields`];
}

// Issue Statuses nativos (#170): endpoint preview por repo. 404 => el destino no
// tiene el feature y la capacidad no se marca (los statuses se tratan como
// desconocidos, nunca como "pendiente").
export function issueStatusesProbeArgs(slug) {
  return planningStatusesArgs(slug);
}

// ---- Detección -------------------------------------------------------------------

// Cada sonda es independiente y blanda: un fallo parcial no arrastra a las demás.
// `runGh` es inyectable (mock en tests); por defecto usa el wrapper gh de gh.mjs,
// cuyo criterio de error es SOLO el exit code. Devuelve:
//   { capabilities: [...], byName: {projectsV2,issueTypes,customFields,issueStatuses}, notes }
// Con gh caído por completo, capabilities === [] y notes explica el motivo.
export async function detectCapabilities(state, { runGh = gh } = {}) {
  const slug = repoSlug(state); // lanza sólo si repo no es owner/name: intake lo captura
  const [owner] = slug.split("/");
  const validOwner = OWNER_RE.test(owner);

  const byName = {
    projectsV2: false,
    issueTypes: false,
    customFields: false,
    issueStatuses: false,
  };
  const notes = [];

  const probe = async (name, args, skipReason) => {
    if (skipReason) {
      notes.push(`${name}: ${skipReason}`);
      return;
    }
    try {
      await runGh(args);
      byName[name] = true;
    } catch (e) {
      notes.push(`${name}: ${shortReason(e)}`);
    }
  };

  await probe(
    "projectsV2",
    validOwner ? projectsV2ProbeArgs(owner) : null,
    validOwner ? null : `owner no válido (${JSON.stringify(owner)})`,
  );
  await probe(
    "issueTypes",
    validOwner ? issueTypesProbeArgs(slug) : null,
    validOwner ? null : `owner no válido (${JSON.stringify(owner)})`,
  );
  await probe(
    "customFields",
    validOwner ? customFieldsProbeArgs(owner) : null,
    validOwner ? null : `owner no válido (${JSON.stringify(owner)})`,
  );
  await probe(
    "issueStatuses",
    validOwner ? planningStatusesArgs(slug) : null,
    validOwner ? null : `owner no válido (${JSON.stringify(owner)})`,
  );

  return {
    detected_at: new Date().toISOString(),
    capabilities: KNOWN_CAPABILITIES.filter((c) => byName[c]),
    byName,
    notes: notes.join("; "),
  };
}
