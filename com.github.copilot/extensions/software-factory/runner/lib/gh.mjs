// gh CLI helpers for the mechanical "issues" phase.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { isClosedPr, loadState, nowIso, redactSecrets, sameIssue, updateState } from "./state.mjs";
import { rebuildGraph } from "./graph.mjs";
import { mapPool, DEFAULT_CONCURRENCY } from "./pool.mjs";
import { planProjectStatusWrites } from "./issue-status.mjs";
import {
  normalizeDraftItems,
  orderForMaterialization,
  linkSubIssue,
  parentOfArgs,
  parseParentNumber,
} from "./sub-issues.mjs";
import { syncNativeDependencies, dependenciesSupported } from "./dependencies.mjs";
import { budgetForState, normalizeAudit, recordFinding, setFindingStatus } from "./audit.mjs";
import {
  graphFirstIssueTypesEnabled,
  discoverIssueTypes,
  mapNativeMetadata,
} from "./issue-metadata.mjs";

const run = promisify(execFile);

// Se exporta para que otros adaptadores (capabilities, #168) reutilicen el MISMO
// criterio de error (solo exit code) y el mismo maxBuffer, en vez de duplicar execFile.
export async function gh(args) {
  // El criterio de error es SOLO el exit code: execFile rechaza si != 0 (stderr
  // incluido en el error). Scannear stderr con /error|could not|failed/ falsaba
  // con avisos legítimos de gh (p. ej. "warning: ... failed to check for updates").
  // No hay modo simulado en produccion: las pruebas e2e sustituyen execFile con
  // un preload exclusivo de tests (test-support/fake-gh-preload.mjs via NODE_OPTIONS
  // =--import), y los tests unitarios inyectan runGh. Ninguna variable de
  // entorno puede desviar una ejecucion real aqui.
  const { stdout } = await run("gh", args, {
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout.trim();
}

const PROJECT_ID_RE = /^(\d+|PVT_\w+)$/;
const OWNER_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
const REPO_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[\w.-]+$/;

// Validación temprana (init): valores con "-" inicial serían parseados como flags de gh.
export function validateInitInputs({ repo = "", project = "", projectOwner = "" } = {}) {
  const errors = [];
  if (repo && !(REPO_RE.test(repo) && !repo.split("/")[1].startsWith("-")))
    errors.push(`--repo inválido (${JSON.stringify(repo)}): usa owner/name`);
  if (project && !PROJECT_ID_RE.test(String(project)))
    errors.push(`--project inválido (${JSON.stringify(project)}): usa un número o PVT_xxx`);
  if (projectOwner && !OWNER_RE.test(projectOwner))
    errors.push(`--project-owner inválido (${JSON.stringify(projectOwner)}): usa [A-Za-z0-9-]+`);
  return errors;
}

// Detección del Project enlazado al repo (#83) vía GraphQL projectsV2.
// ProjectV2Owner es una unión (User|Organization|Team): `login` solo existe en los
// fragments, no en la unión — pedirlo directo devuelve undefinedField y gh sale con error.
const PROJECTS_V2_QUERY =
  "query($owner:String!,$name:String!){ repository(owner:$owner,name:$name){ projectsV2(first:10){ nodes{ id number title url owner{ __typename ... on User { login } ... on Organization { login } } } } } }";

// Un slug con "-" inicial en el nombre sería parseado por gh como un flag: se rechaza
// antes de construir cualquier args (--repo, issue list, pr list comparten criterio).
function assertRepoSlug(slug) {
  if (typeof slug !== "string" || !REPO_RE.test(slug) || slug.split("/")[1].startsWith("-")) {
    throw new Error(`slug de repo inválido: ${JSON.stringify(slug)}`);
  }
}

export function projectsV2Args(slug) {
  assertRepoSlug(slug);
  const [owner, name] = slug.split("/");
  return [
    "api",
    "graphql",
    "-f",
    `owner=${owner}`,
    "-f",
    `name=${name}`,
    "-f",
    `query=${PROJECTS_V2_QUERY}`,
  ];
}

export function parseProjectsV2(stdout) {
  let data;
  try {
    data = JSON.parse(stdout);
  } catch {
    return [];
  }
  const nodes = data?.data?.repository?.projectsV2?.nodes;
  if (!Array.isArray(nodes)) return [];
  return nodes
    .filter((n) => Number.isFinite(Number(n?.number)))
    // id (PVT_…) y url permiten ADOPTAR un Project ya existente en el run (importar y
    // continuar donde lo dejó) sin tener que crear otro board.
    .map((n) => ({
      number: Number(n.number),
      title: n.title || "",
      owner: n.owner?.login || "",
      id: typeof n.id === "string" ? n.id : "",
      url: typeof n.url === "string" ? n.url : "",
    }));
}

export async function listLinkedProjects(slug, { runGh = gh } = {}) {
  return parseProjectsV2(await runGh(projectsV2Args(slug)));
}

// ---- #90: estado real del repo en GitHub (issues/PRs abiertos) ----

export function openIssuesArgs(slug) {
  assertRepoSlug(slug);
  return [
    "issue",
    "list",
    "--repo",
    slug,
    "--state",
    "open",
    "--limit",
    "200",
    "--json",
    "number,title,url,labels,author",
  ];
}

export function openPullsArgs(slug) {
  assertRepoSlug(slug);
  return [
    "pr",
    "list",
    "--repo",
    slug,
    "--state",
    "open",
    "--limit",
    "200",
    "--json",
    "number,title,url,isDraft,mergeable,headRefName,statusCheckRollup",
  ];
}

// gh devuelve basura si falla de forma inesperada: nunca lanzamos, devolvemos [].
export function parseIssueList(stdout) {
  let data;
  try {
    data = JSON.parse(stdout);
  } catch {
    return [];
  }
  if (!Array.isArray(data)) return [];
  return data
    .filter((n) => Number.isFinite(Number(n?.number)) && n?.title != null)
    .map((n) => ({
      number: Number(n.number),
      title: String(n.title),
      url: String(n.url ?? ""),
      labels: (Array.isArray(n.labels) ? n.labels : [])
        .map((l) => String(l?.name ?? ""))
        .filter(Boolean),
      author: String(n?.author?.login ?? ""),
    }));
}

// statusCheckRollup → "fail" | "pending" | "pass" | "none" (lo esencial para decidir
// si un PR es mezclable de hecho; el detalle queda en GitHub).
function summarizeChecks(rollup) {
  if (!Array.isArray(rollup) || rollup.length === 0) return "none";
  const states = rollup.map((c) => String(c?.state ?? c?.status ?? "").toUpperCase());
  if (states.some((s) => ["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED"].includes(s))) return "fail";
  if (states.some((s) => ["PENDING", "IN_PROGRESS", "QUEUED", ""].includes(s))) return "pending";
  return "pass";
}

export function parsePullList(stdout) {
  let data;
  try {
    data = JSON.parse(stdout);
  } catch {
    return [];
  }
  if (!Array.isArray(data)) return [];
  return data
    .filter((n) => Number.isFinite(Number(n?.number)) && n?.title != null)
    .map((n) => ({
      number: Number(n.number),
      title: String(n.title),
      url: String(n.url ?? ""),
      isDraft: Boolean(n.isDraft),
      mergeable: String(n.mergeable ?? "UNKNOWN"),
      head: String(n.headRefName ?? ""),
      checks: summarizeChecks(n.statusCheckRollup),
    }));
}

// Blando por diseño: un fallo parcial (auth, rate limit) no vacía la otra lista;
// se devuelve una nota cortada (los errores de gh mencionan el slug, nunca rutas locales).
export async function getGithubStatus(slug, { runGh = gh } = {}) {
  const out = { issues: [], pulls: [], note: "" };
  const notes = [];
  try {
    out.issues = parseIssueList(await runGh(openIssuesArgs(slug)));
  } catch (e) {
    notes.push(`issues: ${String(e.message).slice(0, 120)}`);
  }
  try {
    out.pulls = parsePullList(await runGh(openPullsArgs(slug)));
  } catch (e) {
    notes.push(`pulls: ${String(e.message).slice(0, 120)}`);
  }
  out.note = notes.join("; ");
  return out;
}

// Vincula las issues abiertas en GitHub al estado del run (state.issues) para que la
// fase issues no las duplique: createIssuesFromDraft ya deduce contra state.issues (sameIssue).
// Conserva labels/author y reconstruye la estructura del repo (épicas por label + jerarquía
// nativa de sub-issues vía GET /parent) para que el canvas muestre el árbol tal cual está
// ordenado. La jerarquía es best-effort y acotada en concurrencia: un fallo puntual deja la
// issue plana sin bloquear la importación. Solo escribe si hay novedades;
// devuelve {imported, open, epics, linked}.
const EPIC_LABEL_RE = /epic/i;

export async function importOpenIssues(
  state,
  { runGh = gh, persistState = async () => {}, resolveHierarchy = true } = {},
) {
  const slug = repoSlug(state);
  const list = parseIssueList(await runGh(openIssuesArgs(slug)));
  if (!Array.isArray(state.issues)) state.issues = [];
  const known = [...state.issues];
  const added = [];
  let imported = 0;
  // #272: filtro de autor por defecto — solo adoptar issues del owner del repo.
  // Si state.adoptAll === true, no filtrar (útil en repos de equipo o para testing).
  const defaultOwner = slug.split("/")[0];
  const shouldAdoptAll = state.adoptAll === true;
  for (const it of list) {
    if (known.some((k) => sameIssue(k, it))) continue;
    // Si no se adoptan todos, filtrar por autor del repo
    if (!shouldAdoptAll && it.author && it.author !== defaultOwner) continue;
    const rec = {
      title: it.title,
      url: it.url,
      number: it.number,
      labels: Array.isArray(it.labels) ? [...it.labels] : [],
      author: it.author || "",
      at: new Date().toISOString(),
      imported: true,
    };
    if (rec.labels.some((l) => EPIC_LABEL_RE.test(l))) rec.type = "epic";
    state.issues.push(rec);
    known.push(it);
    added.push(rec);
    imported += 1;
  }
  // Jerarquía nativa: sub-issue padre de cada issue recién importada (mapPool acotado).
  // parseParentNumber devuelve null si el endpoint falla o no hay padre (404): la issue
  // queda plana y el árbol del canvas la muestra como raíz.
  let linked = 0;
  if (resolveHierarchy && added.length) {
    await mapPool(added, DEFAULT_CONCURRENCY, async (rec) => {
      try {
        const parentNumber = parseParentNumber(await runGh(parentOfArgs(slug, rec.number)));
        if (parentNumber && parentNumber !== rec.number) {
          rec.parent = parentNumber;
          linked += 1;
        }
      } catch {
        /* sin padre nativo o gh falló: se queda plana */
      }
    });
  }
  if (imported > 0) await persistState();
  return { imported, open: list.length, epics: added.filter((r) => r.type === "epic").length, linked };
}

export function projectItemAddArgs(state, url) {
  const owner = state.project_owner || state.repo?.split("/")[0];
  if (!owner) throw new Error("Project owner is required to add an issue to a project");
  if (!OWNER_RE.test(owner)) throw new Error(`Project owner inválido: ${JSON.stringify(owner)}`);
  if (!PROJECT_ID_RE.test(String(state.project_id)))
    throw new Error(`project_id inválido: ${JSON.stringify(state.project_id)}`);
  return ["project", "item-add", state.project_id, "--owner", owner, "--url", url];
}

// Slug válido de GitHub: owner/name. Sin él, "--repo ." crearía issues en el cwd del
// runner (no en el repo de la fábrica), así que se valida antes de tocar la CLI.
export function repoSlug(state) {
  if (typeof state.repo === "string" && /^[\w.-]+\/[\w.-]+$/.test(state.repo)) return state.repo;
  throw new Error(
    `El estado no tiene un repo GitHub válido (repo=${JSON.stringify(state.repo ?? null)}). ` +
      "Configúralo con: node sf.mjs init <repo> --repo owner/name",
  );
}

// #324: body del PR, usado para validar que "Closes #N" coincide con la issue de la
// tarea. Best-effort: cualquier fallo (gh no disponible, PR inexistente, JSON raro)
// devuelve null y el registro del PR sigue adelante sin validación.
export async function getPrBody(slug, number, { runGh = gh } = {}) {
  try {
    const stdout = await runGh(["pr", "view", String(number), "--repo", slug, "--json", "body"]);
    const parsed = JSON.parse(stdout);
    return typeof parsed?.body === "string" ? parsed.body : null;
  } catch {
    return null;
  }
}

// #266: estado real del PR (state, mergedAt, headRefName) para persistir la rama
// y trackear open/merged/closed en state.prs. Best-effort como getPrBody: cualquier
// fallo devuelve null y el llamador conserva lo que ya tenía (nunca bloquea).
export async function getPrStatus(slug, number, { runGh = gh } = {}) {
  try {
    const stdout = await runGh([
      "pr",
      "view",
      String(number),
      "--repo",
      slug,
      "--json",
      "state,mergedAt,headRefName",
    ]);
    const parsed = JSON.parse(stdout);
    if (!parsed || typeof parsed !== "object") return null;
    return {
      githubState: typeof parsed.state === "string" ? parsed.state.toUpperCase() : null,
      mergedAt: typeof parsed.mergedAt === "string" && parsed.mergedAt ? parsed.mergedAt : null,
      head:
        typeof parsed.headRefName === "string" && parsed.headRefName ? parsed.headRefName : null,
    };
  } catch {
    return null;
  }
}

// #266: gh emite OPEN/MERGED/CLOSED; el runner persiste minúsculas: open|merged|closed.
// mergedAt gana sobre state por si gh informara estados intermedios. Sin info
// (gh falló) se asume "open" para no perder un PR pendiente por un fallo puntual.
export function prStatusFromGh(info) {
  if (!info) return "open";
  if (info.mergedAt || info.githubState === "MERGED") return "merged";
  if (info.githubState === "CLOSED") return "closed";
  return "open";
}

// #401: `checks` de solo lectura — estado de CI de los PRs abiertos de state.prs.
// gh pr view --json statusCheckRollup,mergeable → { mergeable, checks:[{name,status}] }
// con status normalizado a pass/fail/pending. Reintentos acotados (CHECKS_MAX_RETRIES)
// solo para errores transitorios (rate limit, 5xx, red — mismo criterio que #27);
// un fallo persistente de un PR se reporta en el campo error sin romper el comando.
// No muta el estado: no escribe state.json ni invoca nada que escriba.
export const CHECKS_MAX_RETRIES = 2;

const CHECKS_PASS_STATES = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);
const CHECKS_FAIL_STATES = new Set([
  "FAILURE",
  "FAIL",
  "ERROR",
  "CANCELLED",
  "TIMED_OUT",
  "ACTION_REQUIRED",
  "STARTUP_FAILURE",
  "STALE",
]);

// statusCheckRollup mezcla CheckRun (conclusion/status) y StatusContext (state).
// Ninguno de los dos estados conocidos como fallo/paso ⇒ pending (queued, in_progress…).
export function normalizeCheckStatus(entry) {
  const raw = String(entry?.conclusion ?? entry?.state ?? "").toUpperCase();
  if (CHECKS_PASS_STATES.has(raw)) return "pass";
  if (CHECKS_FAIL_STATES.has(raw)) return "fail";
  return "pending";
}

export function prChecksArgs(slug, number) {
  return ["pr", "view", String(number), "--repo", slug, "--json", "statusCheckRollup,mergeable"];
}

export async function readPrChecks(
  slug,
  number,
  { runGh = gh, retries = CHECKS_MAX_RETRIES } = {},
) {
  let lastError = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const stdout = await runGh(prChecksArgs(slug, number));
      const parsed = JSON.parse(stdout);
      if (!parsed || typeof parsed !== "object") throw new Error("JSON inesperado de gh");
      return {
        number,
        mergeable: typeof parsed.mergeable === "string" ? parsed.mergeable : null,
        checks: (Array.isArray(parsed.statusCheckRollup) ? parsed.statusCheckRollup : []).map(
          (c) => ({
            name: String(c?.name ?? c?.context ?? "?"),
            status: normalizeCheckStatus(c),
          }),
        ),
      };
    } catch (error) {
      lastError = error;
      // Solo se reintentan los fallos transitorios; los deterministas (PR no
      // encontrado, auth) se reportan de inmediato sin agotar reintentos.
      if (!isTransientIssueError(error)) break;
    }
  }
  return {
    number,
    mergeable: null,
    checks: [],
    error: redactSecrets(String(lastError?.stderr || lastError?.message || lastError)),
  };
}

// #401: consulta todos los PRs abiertos de state.prs en paralelo acotado (mismo
// patrón que syncPrStatuses) y devuelve el informe completo para el comando checks.
export async function collectPrChecks(repoPath, { runGh = gh } = {}) {
  const state = await loadState(repoPath);
  if (!state) return { ok: false, error: "No hay estado (state.json): ejecuta init primero" };
  const slug = repoSlug(state);
  const open = (state.prs || []).filter(
    (p) => p && Number.isFinite(Number(p.number)) && !isClosedPr(p),
  );
  const seen = new Set();
  const queue = [];
  for (const pr of open) {
    const number = Number(pr.number);
    if (seen.has(number)) continue;
    seen.add(number);
    queue.push(number);
  }
  const prs = await mapPool(queue, DEFAULT_CONCURRENCY, async (number) =>
    readPrChecks(slug, number, { runGh }),
  );
  return { ok: true, repo: slug, prs };
}

// #266: sincroniza el status de los PRs no terminales de state.prs contra GitHub
// (gh pr view --json state,mergedAt). Corre al entrar a review y también durante
// implement (antes de emitir feedback): un PR merged/closed deja de contar como
// trabajo pendiente. Las consultas gh van fuera del lock; la escritura se aplica
// bajo updateState para no pisar mutaciones concurrentes. Best-effort total:
// un PR que falle la consulta conserva su status anterior.
export async function syncPrStatuses(repoPath, { runGh = gh } = {}) {
  const current = await loadState(repoPath);
  if (!current) return { checked: 0, updated: 0 };
  const pending = (current.prs || []).filter(
    (p) => p && Number.isFinite(Number(p.number)) && !isClosedPr(p),
  );
  if (!pending.length) return { checked: 0, updated: 0 };
  let slug;
  try {
    slug = repoSlug(current);
  } catch {
    return { checked: 0, updated: 0 };
  }
  const changes = [];
  const seen = new Set();
  const queue = [];
  for (const pr of pending) {
    const number = Number(pr.number);
    if (seen.has(number)) continue;
    seen.add(number);
    queue.push({ pr, number });
  }
  // Escala (#331): una llamada `gh` por PR abierto, en paralelo acotado en lugar de
  // en serie (25 PRs abiertos ⇒ ~20 s de espera en cada `next`).
  const statuses = await mapPool(queue, DEFAULT_CONCURRENCY, async ({ pr, number }) => {
    const info = await getPrStatus(slug, number, { runGh });
    return { pr, number, info };
  });
  for (const { pr, number, info } of statuses) {
    if (!info) continue;
    const status = prStatusFromGh(info);
    if (status !== (pr.status || "open") || (info.head && !pr.head)) {
      changes.push({ number, status, head: info.head });
    }
  }
  if (!changes.length) return { checked: seen.size, updated: 0 };
  await updateState(repoPath, (state) => {
    if (!state || !Array.isArray(state.prs)) return false;
    let touched = false;
    for (const c of changes) {
      const pr = state.prs.find((p) => Number(p?.number) === c.number);
      if (!pr) continue;
      if (c.status !== (pr.status || "open")) {
        pr.status = c.status;
        pr.status_synced_at = nowIso();
        touched = true;
      }
      if (c.head && !pr.head) {
        pr.head = c.head;
        touched = true;
      }
    }
    return touched ? state : false;
  });
  return { checked: seen.size, updated: changes.length };
}

// gh --json emite un array; cualquier otra salida (objeto, basura, "") se lee como
// vacío para que una ingesta nunca reviente el bucle.
function parseJsonArray(out) {
  try {
    const parsed = JSON.parse(out);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

// `gh project item-list --format json` devuelve { "items": [ ... ] }.
function parseProjectItems(out) {
  try {
    const parsed = JSON.parse(out);
    return Array.isArray(parsed?.items) ? parsed.items : [];
  } catch {
    return [];
  }
}

// #292: tope de `--limit` del inventario. Al alcanzarse ya no hay visibilidad de
// lo que queda, así que se anota en `inv.notes` para que el truncado sea
// transparente (antes era silencioso y un repo con >200 issues parecía completo).
export const INVENTORY_LIMIT = 200;

// Ingesta mecánica del repo: snapshot del trabajo ya abierto (issues abiertas, PRs
// abiertas e items del Project). Es de SOLO LECTURA y resiliente: cada fuente que
// falla se degrada a [] y anota el motivo; nunca lanza salvo slug inválido (que
// decide el llamador). Así un repo "a medias" puede continuar de forma autónoma.
export async function readRepoInventory(state, { runGh = gh } = {}) {
  const slug = repoSlug(state); // lanza si el repo no es owner/name: intake lo captura
  const inv = {
    fetched_at: new Date().toISOString(),
    issues: [],
    prs: [],
    project: [],
    notes: "",
  };
  try {
    // Se construyen los args inline (no openIssuesArgs) para preservar el comportamiento
    // exacto del inventario: openIssuesArgs añade assertRepoSlug y degradaría a [] slugs
    // que gh sí acepta (p. ej. nombre con "-" inicial), asimetría con la lista de PRs.
    inv.issues = parseJsonArray(
      await runGh([
        "issue",
        "list",
        "--repo",
        slug,
        "--state",
        "open",
        "--limit",
        String(INVENTORY_LIMIT),
        "--json",
        "number,title,url,labels",
      ]),
    );
    if (inv.issues.length >= INVENTORY_LIMIT) {
      inv.notes += `issue list: límite de ${INVENTORY_LIMIT} alcanzado; puede haber más issues abiertos no listados\n`;
    }
  } catch (e) {
    inv.notes += `issue list: ${e.message}\n`;
  }
  try {
    inv.prs = parseJsonArray(
      await runGh([
        "pr",
        "list",
        "--repo",
        slug,
        "--state",
        "open",
        "--limit",
        String(INVENTORY_LIMIT),
        "--json",
        "number,title,url,labels,reviewDecision",
      ]),
    );
    if (inv.prs.length >= INVENTORY_LIMIT) {
      inv.notes += `pr list: límite de ${INVENTORY_LIMIT} alcanzado; puede haber más PRs abiertas no listadas\n`;
    }
  } catch (e) {
    inv.notes += `pr list: ${e.message}\n`;
  }
  if (state.project_id) {
    const owner = state.project_owner || slug.split("/")[0];
    // #168: solo se omite cuando la sonda CONFIRMÓ "unsupported" (p. ej. 404). Un error
    // transitorio de gh queda como "unknown" y se intenta igualmente (sin regresión).
    const projectsUnsupported = state.capabilities?.byName?.projectsV2 === "unsupported";
    if (projectsUnsupported) {
      inv.notes += "project item-list: omitido (projectsV2 no soportado)\n";
    } else {
      try {
        inv.project = parseProjectItems(
          await runGh([
            "project",
            "item-list",
            String(state.project_id),
            "--owner",
            owner,
            "--format",
            "json",
          ]),
        );
      } catch (e) {
        inv.notes += `project item-list: ${e.message}\n`;
      }
    }
  }
  return inv;
}

// #27: los fallos de creacion se clasifican para que un error TRANSITORIO (rate
// limit, 5xx, red) no quede descartado para siempre solo porque los args no cambian.
// Transitorios: se reintentan hasta MAX_TRANSIENT_ATTEMPTS (el contador se resetea
// tras FAILURE_TTL_MS). Deterministas (auth, validacion): se siguen saltando mientras
// los args sean identicos, con el resultado visible en state.notes.
const TRANSIENT_ISSUE_ERROR =
  /rate limit|secondary rate|temporar|try again|timed[ _-]?out|timeout|\b5\d{2}\b|\b50[234]\b|ECONN|EAI_AGAIN|ENOTFOUND|EPROTO|EPIPE|socket hang up|fetch failed|aborted|network/i;
const MAX_TRANSIENT_ATTEMPTS = 3;
const FAILURE_TTL_MS = 24 * 60 * 60 * 1000;

export function isTransientIssueError(error) {
  const msg =
    error && typeof error === "object"
      ? `${error.message || ""}\n${error.stderr || ""}`
      : String(error || "");
  return TRANSIENT_ISSUE_ERROR.test(msg);
}

// #221: writeStateUnlocked redacta TAMBIÉN las claves de state.json (out[redactSecrets(k)]),
// así que una clave de issue_failures indexada por título crudo puede cambiar al persistir:
// tras un reload la lookup fallaba, el loop-guard se reseteaba y el delete era noop.
// Ojo: redactSecrets no es inyectiva (cualquier PAT colapsa al mismo "[REDACTED]"), así que
// dos títulos distintos podrían compartir registro y el fallo de uno se saltaría (o se
// borraría por el éxito del otro). Cuando la redacción altera el título se le añade un digest
// SHA-256 del crudo: títulos distintos => claves distintas. El separador es " #" (no "#"):
// el patrón kv de #190 retiene "clave=" y traga todo lo que no sea whitespace, así que un
// título acabado en "token=..." consumiría el sufijo pegado. Se verifica además que la clave
// sea punto fijo del embudo; si algún patrón aún la altera, se cae al digest a secas (hex
// puro, estable). Para títulos sin pinta de secreto es identidad, por lo que registros
// previos (sin normalizar) siguen siendo compatibles; los alterados por la redacción se
// migran en createIssuesFromDraft antes de leer el registro.
const digest = (s) => createHash("sha256").update(String(s)).digest("hex").slice(0, 32);
export const failureKey = (title) => {
  const redacted = redactSecrets(title);
  if (redacted === title) return title;
  const key = `${redacted} #${digest(title)}`;
  return redactSecrets(key) === key ? key : `#${digest(title)}`;
};

// Intentos efectivos de un registro previo: 0 si es de otra firma o si caduco el TTL.
function effectiveAttempts(rec, signature) {
  if (!rec || rec.signature !== signature) return 0;
  if (rec.last_at && Date.now() - Date.parse(rec.last_at) > FAILURE_TTL_MS) return 0;
  return rec.attempts || 0;
}

// #350: extrae los metadatos de auditoría de un ítem del draft
// ({ axis, file|ref, line?, rule?, severity? }). Devuelve null si no existen o
// son inválidos: entonces la deduplicación cae al dedupe por título y nunca se
// rompe la fase. La huella jamás se deriva del título.
function ledgerInput(it) {
  const meta = it?.audit;
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return null;
  const file = meta.file ?? meta.ref;
  if (typeof file !== "string" || !file.trim()) return null;
  return {
    axis: meta.axis,
    file,
    line: meta.line,
    rule: typeof meta.rule === "string" ? meta.rule : undefined,
    severity: typeof meta.severity === "string" ? meta.severity : undefined,
  };
}

// Create issues from the draft JSON and add them to the GitHub Project (if set).
// Draft schema: { "issues": [ { id?, title, body, labels: [..], depends_on?: [refs], number? } ] }
// `id` es una referencia local al draft y `depends_on` acepta ese id, un número de
// issue (#12) o un título exacto; al terminar se normalizan a números reales y se
// calculan las olas de implementación con rebuildGraph (vease graph.mjs).
export async function createIssuesFromDraft(
  state,
  { dryRun = false, persistState = async () => {}, runGh = gh, approvedDraftRaw, architectureDigest } = {},
) {
  const p = state.repo_path;
  // Architecture mode supplies the exact verified bytes; do not reopen the mutable file.
  const draftRaw = approvedDraftRaw ?? await readFile(`${p}/.software-factory/issues-draft.json`, "utf8").catch(
    () => '{"issues":[]}',
  );
  const draft = JSON.parse(draftRaw);
  // #169: normaliza el draft (id/parent_id/tipo/order estables) y ordena los ítems
  // para que TODO padre se materialice antes que sus hijos (requisito de la REST de
  // sub-issues: el padre debe existir para enlazar). En un draft plano (sin
  // parent_id) el orden es el original: comportamiento idéntico al previo.
  // #173: tipos nativos opt-in. Sin flag (state.config.graphFirstIssueTypes o
  // SF_GRAPH_FIRST_ISSUE_TYPES) y capability confirmada, no se toca nada. Con
  // ambos, se descubre lo disponible y se añade `--type` al crear. Cualquier
  // fallo degrada a metadata lógica (nunca rompe la materialización).
  let typeMapping = null;
  if (!dryRun && graphFirstIssueTypesEnabled(state)) {
    try {
      const supported = state.capabilities?.byName?.issueTypes === true;
      if (supported) {
        const types = await discoverIssueTypes(repoSlug(state), { runGh });
        typeMapping = mapNativeMetadata({ issueTypes: types }).types;
        state.issue_types = { source: "native", ...typeMapping };
      } else {
        state.issue_types = {
          source: "logical",
          matched: [],
          missing: [],
          fallback: null,
          note: "issueTypes no confirmado por capabilities; metadata lógica",
        };
      }
    } catch (e) {
      state.issue_types = {
        source: "logical",
        matched: [],
        missing: [],
        fallback: null,
        note: String(e?.message || e).slice(0, 120),
      };
    }
  }
  // Contract mode: only a fresh task, never adopt by title or number. A pending
  // create receipt means the remote outcome is uncertain; require reconciliation.
  if (architectureDigest) {
    if (!/^[a-f0-9]{64}$/.test(architectureDigest) || !approvedDraftRaw || draft.issues?.length!==1) throw Error("Invalid architecture materialization");
    const prior=state.architecture_binding;
    if (prior?.round===state.round) {
      if (prior.digest!==architectureDigest || !Number.isSafeInteger(prior.issue)) throw Error("Architecture issue creation requires operator reconciliation");
      const done=[{number:prior.issue,url:"https://github.com/"+state.repo+"/issues/"+prior.issue,title:draft.issues[0].title,reused:true}];
      done.failures=[];
      return done;
    }
    if (state.issues.some(i=>sameIssue(i,draft.issues[0]))) throw Error("Architecture draft conflicts with existing issue");
  }
  const normalized = normalizeDraftItems(draft.issues || []);
  const { ordered, problems } = orderForMaterialization(normalized);
  // Mapa clave-local-del-draft -> número real de issue. Se siembra con las issues ya
  // persistidas (draft_id) para sobrevivir al borrado de caché / reimport: un padre
  // creado en una pasada anterior se resuelve sin recrearlo.
  const draftToNumber = new Map();
  for (const iss of state.issues) {
    const num = Number(iss.number);
    if (iss.draft_id != null && Number.isInteger(num) && num > 0) {
      draftToNumber.set(String(iss.draft_id), num);
    }
  }
  // parent_id puede ser una clave del draft, o un número real (#164 / 164) de un issue
  // ya existente (padre adoptado). Se resuelve a número o null.
  const resolveParentNumber = (rec) => {
    if (!rec.parentId) return null;
    const m = /^#?(\d+)$/.exec(rec.parentId.trim());
    if (m) return Number(m[1]);
    return draftToNumber.get(rec.parentId) ?? null;
  };
  const hierarchy = {
    created: 0,
    linked: 0,
    already: 0,
    conflicts: 0,
    unsupported: 0,
    errors: 0,
    planned: 0,
  };
  // Enlaza un hijo ya materializado bajo su padre usando la REST de sub-issues.
  // Blando: registra el resultado en la nota, nunca aborta la fase.
  const linkChild = async (childNumber, rec) => {
    if (!rec.parentId) return;
    const parentNumber = resolveParentNumber(rec);
    if (parentNumber == null || parentNumber === childNumber) {
      addNote(
        `padre no resoluble para "${rec.raw.title}" (parent_id=${JSON.stringify(rec.parentId)}): se crea sin enlazar`,
      );
      return;
    }
    if (dryRun) {
      hierarchy.planned += 1;
      return;
    }
    const res = await linkSubIssue(repoSlug(state), childNumber, parentNumber, { runGh });
    if (res.status === "linked") hierarchy.linked += 1;
    else if (res.status === "already") hierarchy.already += 1;
    else if (res.status === "blocked-conflict") {
      hierarchy.conflicts += 1;
      addNote(
        `padre en conflicto en #${childNumber}: ${res.reason}; se respeta el padre actual (sin reparentar)`,
      );
    } else if (res.status === "unsupported") {
      hierarchy.unsupported += 1;
      addNote(`sub-issues no soportados para #${childNumber}: ${res.reason}`);
    } else {
      hierarchy.errors += 1;
      addNote(`fallo al enlazar #${childNumber} como sub-issue: ${res.reason}`);
    }
    await persistState();
  };
  const known = [...state.issues];
  const isKnown = (it) => known.some((k) => sameIssue(k, it));
  const pending = normalized.filter((rec) => rec.raw?.title && !isKnown(rec.raw));
  // Valida el slug antes de crear nada (también en dry-run): config inválida = fallo
  // accionable inmediato, nunca operación sobre el cwd del runner.
  if (pending.length > 0) repoSlug(state);
  const created = [];
  created.failures = [];
  state.issue_failures = state.issue_failures || {};
  // #350: dedupe por huella estable (eje|archivo:línea|regla) además del dedupe
  // por título. Dos redacciones distintas del mismo defecto colisionan en fp.
  const ledger = { known: 0, recorded: 0 };
  const seenFps = new Set();
  // Clasifica el ítem contra el ledger del estado. Sin metadatos audit válidos
  // devuelve null (fallback al dedupe por título, sin romper la fase).
  const probeLedger = (it) => {
    const input = ledgerInput(it);
    if (!input) return null;
    try {
      return recordFinding(normalizeAudit(state.audit), { ...input, round: state.round });
    } catch {
      return null;
    }
  };
  // Al crear/adoptar la issue se registra la huella ligada al número de issue.
  // `regressed` (un defecto marcado como corregido que reaparece) pasa a "known"
  // porque esta vez sí hay una issue que lo cubre: así los rounds posteriores no
  // lo vuelven a emitir.
  const recordLedgerFinding = (probe, issueNumber) => {
    if (!probe) return;
    let audit = probe.audit;
    if (probe.status === "regressed") audit = setFindingStatus(audit, probe.fp, "known");
    const findings = audit.findings.map((f) =>
      f.fp === probe.fp && (probe.status === "regressed" || f.issue == null)
        ? { ...f, issue: issueNumber }
        : f,
    );
    state.audit = { ...audit, findings };
    ledger.recorded += 1;
  };
  const labelOk = new Map();
  const addNote = (m) => {
    state.notes = (state.notes || "") + `\n${m}`;
  };
  // #349: presupuesto decreciente de hallazgos. No se materializan más issues
  // nuevas que budget del round (override `init --audit-budget` o la curva
  // automática). Las creaciones/adiciones de ESTA pasada cuentan vía created.length;
  // los hallazgos del CLI (`audit record`) de este round cuentan si no llevan
  // issue ligada (las que registra esta pasada ya la llevan: sin doble conteo).
  // El modo contract de arquitectura emite exactamente una issue ligada al
  // contrato: no se capéa.
  const budgetTotal = budgetForState(state);
  const newFindingsThisRound = () => {
    const recorded = normalizeAudit(state.audit).findings.filter(
      (f) => f.status === "new" && f.round === state.round && f.issue == null,
    ).length;
    return recorded + created.length;
  };
  let budgetSkipped = 0;
  // Enlaces de jerarquía declarados pero imposibles (parent_id desconocido o ciclo):
  // se anotan y se materializan sin enlazar, sin abortar la fase.
  for (const pr of problems) {
    addNote(`jerarquía: enlace descartado en "${pr.key}" (${pr.reason})`);
  }
  // Pre-crea cada label (idempotente con --force); si no se puede, se filtra con nota.
  const ensureLabel = async (name) => {
    if (labelOk.has(name)) return labelOk.get(name);
    let ok = false;
    if (typeof name === "string" && name && !name.startsWith("-")) {
      try {
        await runGh([
          "label",
          "create",
          name,
          "--repo",
          repoSlug(state),
          "--force",
          "--color",
          "ededed",
          "--description",
          "Created by Software Factory",
        ]);
        ok = true;
      } catch (e) {
        addNote(`label "${name}" no se pudo crear; se omite: ${e.message}`);
      }
    } else {
      addNote(`label inválido omitido: ${JSON.stringify(name)}`);
    }
    labelOk.set(name, ok);
    return ok;
  };
  // Numeración ficticia continúa del mayor número ya presente en el state (real o
  // sembrada por pruebas) para no solaparse con issues existentes.
  let nextFakeNumber = state.issues.reduce((max, i) => Math.max(max, Number(i.number) || 0), 900);

  for (const rec of ordered) {
    const it = rec.raw;
    if (!it?.title || isKnown(it)) continue;
    // Deduplicación DENTRO de la invocación (dry y real): dos títulos iguales en el
    // mismo draft se procesan una sola vez, no solo contra lo ya persistido.
    known.push({ number: it.number, url: it.url, title: it.title });
    // #350: si la huella del hallazgo ya está en el ledger ("known"), no se crea
    // una issue duplicada aunque el título sea distinto.
    const probe = probeLedger(it);
    if (probe && (probe.status === "known" || seenFps.has(probe.fp))) {
      ledger.known += 1;
      addNote(
        probe.status === "known"
          ? `ledger: "${it.title}" ya está cubierto por el hallazgo ${probe.fp}${
              probe.finding.issue ? ` (issue #${probe.finding.issue})` : ""
            }; no se crea issue duplicada (#350)`
          : `ledger: "${it.title}" repite la huella ${probe.fp} dentro del mismo draft; no se duplica (#350)`,
      );
      continue;
    }
    if (probe) seenFps.add(probe.fp);
    // #349: presupuesto agotado → el resto del draft espera al siguiente round.
    if (!architectureDigest && newFindingsThisRound() >= budgetTotal) {
      budgetSkipped += 1;
      addNote(
        `presupuesto de hallazgos agotado (${budgetTotal} este round, #349): ` +
          `"${it.title}" se pospone al siguiente round`,
      );
      continue;
    }
    // Adopción de trabajo YA abierto: si el ítem del draft trae un `number` real, NO se
    // crea (existiría duplicado); se registra en state.issues para que `implement` lo
    // tome como tarea y se añada al Project. Así la fábrica continúa un repo "a medias".
    const adoptNum = Number(it.number);
    if (Number.isInteger(adoptNum) && adoptNum > 0) {
      const url =
        (typeof it.url === "string" && it.url) ||
        `https://github.com/${repoSlug(state)}/issues/${adoptNum}`;
      if (rec.id) draftToNumber.set(rec.key, adoptNum);
      if (dryRun) {
        created.push({
          title: it.title,
          url,
          number: adoptNum,
          adopted: true,
          type: rec.type,
          dry: true,
        });
        await linkChild(adoptNum, rec);
        continue;
      }
      state.issues.push({
        title: it.title,
        url,
        number: adoptNum,
        adopted: true,
        at: new Date().toISOString(),
        type: rec.type,
        draft_id: rec.id,
        parent_id: rec.parentId ?? undefined,
      });
      if (probe) recordLedgerFinding(probe, adoptNum);
      await persistState();
      await logAndAdd(state, url, runGh);
      await persistState();
      await linkChild(adoptNum, rec);
      created.push({ title: it.title, url, number: adoptNum, adopted: true, type: rec.type });
      continue;
    }
    const wanted = Array.isArray(it.labels) ? it.labels : [];
    const usable = dryRun ? wanted : [];
    if (!dryRun) for (const l of wanted) if (await ensureLabel(l)) usable.push(l);
    const labels = usable.flatMap((l) => ["--label", l]);
    const nativeType = resolveDraftNativeType(it, typeMapping);
    const args = [
      "issue",
      "create",
      "--repo",
      repoSlug(state),
      "--title",
      it.title,
      "--body",
      architectureDigest ? (it.body||"")+"\n\n<!-- sf-architecture-contract:"+architectureDigest+" -->" : it.body || "",
      ...labels,
      ...(nativeType ? ["--type", nativeType] : []),
    ];
    if (dryRun) {
      // Los ficticios van SOLO al output (dry: true): si entraran en state.issues,
      // una ejecución real los omitiría por título y la fase implement crearía
      // work orders contra números de issue inexistentes.
      const fakeNumber = ++nextFakeNumber;
      if (rec.id) draftToNumber.set(rec.key, fakeNumber);
      if (rec.parentId) hierarchy.planned += 1;
      created.push({
        title: it.title,
        url: "(dry-run)",
        number: fakeNumber,
        type: rec.type,
        dry: true,
      });
      continue;
    }
    // Un fallo determinista (o un transitorio ya agotado) con los mismos args no se
    // repite; un transitorio con intentos pendientes se reintenta en esta pasada (#27).
    // #221: args incluye el titulo crudo y writeStateUnlocked redacta tambien los VALORES,
    // asi que la firma cruda no sobrevivía el reload. Se usa un digest del JSON: estable al
    // persistir, no filtra el contenido del titulo y no colisiona entre items distintos.
    const signature = digest(JSON.stringify(args));
    const key = failureKey(it.title);
    // #221: registros guardados antes del fix usaban el titulo crudo (o su redaccion sin
    // digest) como clave. Si no coincide pero la forma antigua existe, se migra al nuevo
    // key antes de leerlo: sin firma coincidente esto cuesta un unico reintento inofensivo
    // y evita que la entrada antigua quede huerfana en state.json para siempre.
    const legacyKey = redactSecrets(it.title);
    if (legacyKey !== key && state.issue_failures[legacyKey] && !state.issue_failures[key]) {
      state.issue_failures[key] = state.issue_failures[legacyKey];
      delete state.issue_failures[legacyKey];
    }
    const prev = state.issue_failures[key];
    if (prev && prev.signature === signature) {
      const attempts = effectiveAttempts(prev, signature);
      if (!prev.transient || attempts >= MAX_TRANSIENT_ATTEMPTS) {
        created.failures.push({
          title: it.title,
          error: prev.error,
          skipped: true,
          transient: !!prev.transient,
          attempts,
        });
        continue;
      }
    }
    let url;
    let number;
    try {
      if (architectureDigest) {
        state.architecture_binding={repo:state.repo,round:state.round,digest:architectureDigest,issue:null};
        await persistState();
      }
      url = await runGh(args);
      // Validar la salida ANTES de guardar: sin URL utilizable no se persiste nada.
      const match = /^https?:\/\/\S+\/issues\/(\d+)\/?$/i.exec(url);
      number = match ? Number(match[1]) : NaN;
      if (!Number.isFinite(number) || (architectureDigest && url!=="https://github.com/"+state.repo+"/issues/"+number)) {
        throw new Error(
          `salida de gh issue create no utilizable para "${it.title}": ${JSON.stringify(String(url).slice(0, 200))}`,
        );
      }
    } catch (e) {
      const transient = isTransientIssueError(e);
      const attempts = effectiveAttempts(state.issue_failures[key], signature) + 1;
      state.issue_failures[key] = {
        signature,
        error: e.message,
        transient,
        attempts,
        last_at: new Date().toISOString(),
      };
      created.failures.push({ title: it.title, error: e.message, transient, attempts });
      addNote(
        `issue create failed for "${it.title}" (${transient ? `transitorio, intento ${attempts}/${MAX_TRANSIENT_ATTEMPTS}` : "determinista"}): ${e.message}`,
      );
      await persistState();
      continue;
    }
    delete state.issue_failures[key];
    created.push({ title: it.title, url, number, type: rec.type });
    hierarchy.created += 1;
    if (rec.id) draftToNumber.set(rec.key, number);
    state.issues.push({
      title: it.title,
      url,
      number,
      at: new Date().toISOString(),
      draft_id: rec.id,
      type: rec.type,
      parent_id: rec.parentId ?? undefined,
      depends_on: Array.isArray(it.depends_on) ? it.depends_on.map(String) : [],
    });
    if (architectureDigest) state.architecture_binding={repo:state.repo,round:state.round,digest:architectureDigest,issue:number};
    if (probe) recordLedgerFinding(probe, number);
    await persistState();
    await logAndAdd(state, url, runGh);
    await persistState();
    await linkChild(number, rec);
  }
  // Normaliza depends_on a números reales y asigna waves. En dry-run el state es
  // una copia de trabajo que se descarta, así que no persistimos.
  const graph = rebuildGraph(state);
  if (graph.dropped.length) {
    for (const d of graph.dropped) {
      addNote(
        `dependencia descartada en #${d.issue}: ${JSON.stringify(d.ref)}${d.cycle ? " (ciclo roto)" : ""}`,
      );
    }
    await persistState();
  }
  if (graph.changed && !dryRun) await persistState();
  created.graph = { waves: graph.waves, dropped: graph.dropped.length };
  // #172 (GF-03): la DAG nativa blocked-by es la fuente de verdad. Tras materializar las
  // issues y normalizar el grafo del draft, se persisten/releen las dependencias reales en
  // GitHub y se reconcilia el state. Soft: un fallo degrada al grafo local sin romper el run.
  // Se omite solo en dry-run y cuando la capability gate indica modo legacy.
  // #242(b): ya NO se exige hasDeclaredDeps — las aristas blocked-by creadas a mano en
  // GitHub deben ingestarse aunque ninguna issue del draft declare depends_on (si no,
  // "la DAG nativa es la fuente de verdad" era falso: las manuales nunca se leían).
  if (!dryRun && dependenciesSupported(state)) {
    try {
      const dep = await syncNativeDependencies(state, { runGh, onNote: addNote });
      created.dependencies = {
        legacy: dep.legacy,
        tally: dep.tally,
        problems: dep.problems.length,
        cyclic: dep.cyclic.length,
      };
      if (dep.changed) await persistState();
    } catch (e) {
      addNote(`dependencies: fallo inesperado, se conserva el grafo local (${e.message})`);
    }
  }
  created.hierarchy = hierarchy;
  created.ledger = ledger;
  // #349: trazabilidad del tope aplicado en esta pasada.
  created.budget = {
    total: budgetTotal,
    applied: !architectureDigest,
    skipped: budgetSkipped,
  };
  return created;
}

// #173: nombre del tipo nativo para un ítem del draft. Solo usa tipos que
// existen (directos) o el fallback Feature/Task cuando no hay ningún lógico.
function resolveDraftNativeType(item, mapping) {
  if (!mapping) return null;
  const logical = String(item?.logical_type || item?.type || "")
    .trim()
    .toLowerCase();
  const matched = Array.isArray(mapping.matched) ? mapping.matched : [];
  if (logical) {
    const hit = matched.find((m) => String(m?.logical || "").toLowerCase() === logical);
    if (hit?.name) return hit.name;
  }
  if (!matched.length && mapping.fallback?.name) return mapping.fallback.name;
  return null;
}

async function logAndAdd(state, url, runGh = gh) {
  if (!state.project_id || !url || url === "(dry-run)") return;
  // #168: solo se omite si la sonda CONFIRMÓ projectsV2="unsupported" (p. ej. 404).
  // Un error transitorio de gh queda como "unknown" y se intenta igualmente (sin
  // regresión). Sin detección previa (capabilities ausente) se intenta como siempre.
  if (state.capabilities?.byName?.projectsV2 === "unsupported") {
    if (!state.notes?.includes("project add omitido")) {
      state.notes = (state.notes || "") + "\nproject add omitido: projectsV2 no soportado";
    }
    return;
  }
  const num = url.split("/").pop();
  try {
    await runGh(projectItemAddArgs(state, url));
  } catch (e) {
    // Project add failures should not break the factory run; surface in note.
    // #362: no duplicar entradas idénticas (reintentos del bucle repetían la
    // misma línea); la rotación acotada se aplica al persistir (state.mjs).
    const line = `project add failed for #${num}: ${e.message}`;
    if ((state.notes || "").includes(line)) return;
    state.notes = (state.notes || "") + `\n${line}`;
  }
}

// --- GitHub Project (kanban) board -------------------------------------------
// gh CLI no expone "crear con template" ni gestionar vistas, así que creamos un
// Project V2 normal (sus estados por defecto Backlog/Todo/In Progress/In Review/
// Done equivalen al template kanban), lo enlazamos al repo y lo guardamos en el
// state como project_id. Todo lo que falle aquí es blando: se anota, nunca rompe.
export async function createProjectBoard(
  state,
  { runGh = gh, persistState = async () => {} } = {},
) {
  if (state.project_id)
    return { created: false, project_id: state.project_id, url: state.project_url || null };
  const owner = state.project_owner || state.repo?.split("/")[0];
  if (!owner || !OWNER_RE.test(owner))
    throw new Error(
      "No hay owner válido para crear el Project (define repo con sf.mjs init --repo owner/name)",
    );
  const title = `Software Factory — ${state.repo || owner}`;
  const out = await runGh([
    "project",
    "create",
    "--owner",
    owner,
    "--title",
    title,
    "--format",
    "json",
  ]);
  let data;
  try {
    data = JSON.parse(out);
  } catch {
    throw new Error(`salida de gh project create no utilizable: ${String(out).slice(0, 120)}`);
  }
  const number = Number(data?.number);
  if (!Number.isFinite(number))
    throw new Error("gh project create no devolvió un número de Project válido");
  state.project_id = String(number);
  state.project_pvt_id = data.id || null;
  state.project_url = data.url || null;
  state.project_owner = owner;
  const failures = [];
  try {
    await runGh(["project", "link", state.project_id, "--owner", owner, "--repo", repoSlug(state)]);
  } catch (e) {
    failures.push(`link: ${e.message}`);
  }
  await persistState();
  return { created: true, project_id: state.project_id, url: state.project_url, title, failures };
}

// Opciones del campo Status de un Project V2 (equivalente al tablero kanban).
export const BOARD_STATUS_OPTIONS = ["Backlog", "Todo", "In Progress", "In Review", "Done"];

// #266 (movido desde d4): statuses que "cierran" una tarjeta del board. Un sync
// de tracking con allowClosingStatuses=false no los escribe: evita cierres
// incidentales cuando solo se refresca el progreso de las tarjetas.
export const CLOSING_BOARD_STATUSES = new Set(["Done"]);

// Sincroniza el estado kanban de cada issue con el board. `edits` es una lista
// {url, status}; item-edit resuelve el item por URL y el campo por nombre, así
// que no necesitamos el pvt id del item. Los fallos se recogen, no lanzan.
// #170: las escrituras pasan por planProjectStatusWrites, que NUNCA empuja
// valores terminales (Done/Not planned/Duplicate) como efecto colateral de la
// sync — exigen allowClosingStatuses — y omite todo si el Project sincroniza
// con los statuses nativos (statusSyncEnabled) para no ser doble escritor.
// Los omitidos se devuelven en `skipped` con su motivo.
export async function syncProjectStatuses(
  state,
  edits,
  { runGh = gh, statusSyncEnabled = false, allowClosingStatuses = false } = {},
) {
  const owner = state.project_owner || state.repo?.split("/")[0];
  if (!state.project_id || !owner) {
    return {
      updated: 0,
      failures: [{ error: "no hay project_id/owner; crea el board primero" }],
      skipped: [],
    };
  }
  const wanted = new Set(BOARD_STATUS_OPTIONS);
  const { allowed, skipped } = planProjectStatusWrites(edits, {
    statusSyncEnabled,
    allowClosingStatuses,
  });
  let updated = 0;
  const failures = [];
  for (const { url, status } of allowed) {
    if (!url || url === "(dry-run)" || !wanted.has(status)) continue;
    try {
      await runGh([
        "project",
        "item-edit",
        state.project_id,
        "--owner",
        owner,
        "--url",
        url,
        "--field",
        "Status",
        "--value",
        status,
      ]);
      updated += 1;
    } catch (e) {
      failures.push({ url, status, error: e.message });
    }
  }
  return { updated, failures, skipped };
}
