// Software Factory runner — jerarquía epics/phases/tasks como sub-issues nativas de
// GitHub (#169, serie Graph-first round 4).
//
// Dos responsabilidades:
//   1) PURAS (navegables, sin fs ni gh): normalizar el draft (id/parent_id/type/order
//      estables) y calcular el orden de materialización (padres antes que hijos).
//   2) ADAPTADOR (gh inyectable): enlazar un issue hijo bajo su padre usando la REST
//      API de sub-issues. La REST identifica el sub-issue por su issue_id interno
//      (no por el número), así que primero se sondea el id, se comprueba el padre
//      actual (nunca se reparenta en silencio: un padre en conflicto BLOQUEA el
//      enlace) y se lista con paginación para no duplicar al reimportar/tras un crash.
//
// Diseño blando heredado de capabilities.mjs/#168: una sonda o un enlace que falla
// NUNCA lanza; devuelve un motivo. La fase issues sigue adelante con el resto.
// FUERA de scope: consumo del canvas UI y olas 2-3 (#170+).

// Tipos lógicos locales del draft. NO son "issue types" de GitHub (esos requieren
// tipos personalizados de organización); son una etiqueta interna para ordenar la
// materialización y decidir qué issues son ejecutables.
export const ISSUE_TYPES = ["epic", "phase", "task"];
// Los contenedores (epic/phase) nunca se implementan: solo agrupan. El progreso es agregado.
export const CONTAINER_TYPES = ["epic", "phase"];

// Slug owner/name sin "-" inicial en el nombre (coherente con assertRepoSlug de gh.mjs).
const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[\w.-]+$/;
const PER_PAGE = 100;
// Tope duro de paginación: si alguien encadena miles de sub-issues, no se recorre sin fin.
const MAX_PAGES = 20;

function assertSlug(slug) {
  if (typeof slug !== "string" || !SLUG_RE.test(slug) || slug.split("/")[1].startsWith("-")) {
    throw new Error(`slug de repo inválido: ${JSON.stringify(slug)}`);
  }
  return slug;
}

function normalizeType(t) {
  const s = String(t ?? "")
    .trim()
    .toLowerCase();
  return ISSUE_TYPES.includes(s) ? s : "task";
}

// Un issue es contenedor (no ejecutable) si su tipo lógico es epic o phase.
export function isContainerType(type) {
  return CONTAINER_TYPES.includes(normalizeType(type));
}

// Motivo recortado: los errores de gh mencionan slug/owner, nunca rutas locales.
function shortReason(e) {
  return String((e && e.message) || e || "fallo desconocido").slice(0, 120);
}

// ---- Normalización pura del draft ------------------------------------------------

// Convierte los ítems crudos del draft en registros con id/parent_id/tipo/order
// estables. Conserva el ítem original en `raw` para no perder campos (title, body,
// labels, depends_on, number, url). `key` es la clave local usada para resolver
// parent_id: el `id` explícito si lo hay, si no una clave sintética `d<index>`
// (coherente con la convención d1, d2... del prompt de plan).
export function normalizeDraftItems(items) {
  const rawList = Array.isArray(items) ? items : [];
  return rawList.map((it, i) => {
    const key = it?.id != null && String(it.id).trim() !== "" ? String(it.id) : `d${i + 1}`;
    const parentId =
      it?.parent_id != null && String(it.parent_id).trim() !== "" ? String(it.parent_id) : null;
    const order = Number.isFinite(Number(it?.order)) ? Number(it.order) : i;
    return {
      key,
      id: it?.id != null ? String(it.id) : undefined,
      raw: it,
      type: normalizeType(it?.type ?? it?.logical_type),
      parentId,
      order,
      index: i,
    };
  });
}

// Detecta cadenas de parent_id que forman ciclo dentro del draft. Devuelve un Set
// con las `key` cuyo enlace al padre debe descartarse (el nodo de mayor order/key del
// ciclo, para que el corte sea determinista y el resto de la jerarquía sobreviva).
function cycleKeysToDrop(nodes, byKey) {
  const dropped = new Set();
  const state = new Map(); // key -> 0 visiting | 1 done
  const walk = (key, stack) => {
    if (state.get(key) === 1) return;
    const node = byKey.get(key);
    if (!node || !node.parentId || !byKey.has(node.parentId) || dropped.has(node.parentId)) return;
    if (state.get(key) === 0) {
      // ciclo: se reentra en un nodo de la pila actual; se corta por el padre de `key`
      dropped.add(key);
      return;
    }
    state.set(key, 0);
    stack.push(key);
    walk(node.parentId, stack);
    stack.pop();
    state.set(key, 1);
  };
  for (const n of nodes) if (!dropped.has(n.key)) walk(n.key, []);
  return dropped;
}

// Devuelve { ordered, problems }:
//   ordered  -> los ítems en un orden en que todo padre aparece antes que sus hijos
//               (Kahn sobre parent_id dentro del draft, desempate por order y luego key).
//   problems -> [{ key, reason }] para enlaces descartados: parent_id desconocido
//               (no es una key del draft; puede ser un issue externo ya creado, se
//               resolverá por número más tarde) o ciclo roto. Un parent_id externo
//               NO es un problema: solo significa que el padre no se crea en este draft.
export function orderForMaterialization(items) {
  const nodes = Array.isArray(items) ? items : [];
  const byKey = new Map();
  for (const n of nodes) if (!byKey.has(n.key)) byKey.set(n.key, n);
  const problems = [];

  // Enlaces internos válidos (padre presente en el draft). Los ciclos se rompen
  // descartando el enlace al padre del nodo afectado.
  const internalParent = new Map();
  const cycleDrop = cycleKeysToDrop(nodes, byKey);
  for (const n of nodes) {
    if (!n.parentId) continue;
    if (!byKey.has(n.parentId)) continue; // padre externo: se resuelve por número luego
    if (n.parentId === n.key || cycleDrop.has(n.key)) {
      problems.push({ key: n.key, reason: n.parentId === n.key ? "auto-parent" : "cycle" });
      continue;
    }
    internalParent.set(n.key, n.parentId);
  }

  // Kahn: un nodo está listo cuando su padre interno ya se emitió.
  const emitted = new Set();
  const ordered = [];
  let remaining = [...nodes];
  while (remaining.length) {
    // estable: order asc, luego index asc, luego key
    remaining.sort(
      (a, b) =>
        a.order - b.order || a.index - b.index || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
    );
    const ready = [];
    const still = [];
    for (const n of remaining) {
      const p = internalParent.get(n.key);
      if (!p || emitted.has(p)) ready.push(n);
      else still.push(n);
    }
    if (!ready.length) {
      // Solo quedan nodos esperando un padre que nunca se emite (padre auto-descartado
      // por ciclo sin marca previa): los emitimos como raíz para no bloquear la fase.
      for (const n of still) {
        problems.push({ key: n.key, reason: "unreachable-parent" });
        emitted.add(n.key);
        ordered.push(n);
      }
      break;
    }
    for (const n of ready) {
      emitted.add(n.key);
      ordered.push(n);
    }
    remaining = still;
  }
  return { ordered, problems };
}

// ---- Constructores de args gh api (exportados para tests) ------------------------

// id interno del issue (issue_id que usa la REST de sub-issues).
export function issueIdArgs(slug, number) {
  assertSlug(slug);
  const n = Number(number);
  if (!Number.isInteger(n) || n <= 0)
    throw new Error(`número de issue inválido: ${JSON.stringify(number)}`);
  const [owner, name] = slug.split("/");
  return ["api", `/repos/${owner}/${name}/issues/${n}`];
}

// Padre actual de un issue (404 si no tiene).
export function parentOfArgs(slug, number) {
  assertSlug(slug);
  const n = Number(number);
  if (!Number.isInteger(n) || n <= 0)
    throw new Error(`número de issue inválido: ${JSON.stringify(number)}`);
  const [owner, name] = slug.split("/");
  return ["api", `/repos/${owner}/${name}/issues/${n}/parent`];
}

// Lista paginada de sub-issues de un padre (para idempotencia con paginate).
export function listSubIssuesArgs(slug, parentNumber, page = 1) {
  assertSlug(slug);
  const n = Number(parentNumber);
  if (!Number.isInteger(n) || n <= 0)
    throw new Error(`número de issue inválido: ${JSON.stringify(parentNumber)}`);
  const p = Number.isInteger(page) && page > 0 ? page : 1;
  const [owner, name] = slug.split("/");
  return ["api", `/repos/${owner}/${name}/issues/${n}/sub_issues?per_page=${PER_PAGE}&page=${p}`];
}

// Añade `childId` (issue_id interno) como sub-issue del padre por número.
export function addSubIssueArgs(slug, parentNumber, childId) {
  assertSlug(slug);
  const n = Number(parentNumber);
  if (!Number.isInteger(n) || n <= 0)
    throw new Error(`número de issue inválido: ${JSON.stringify(parentNumber)}`);
  const id = Number(childId);
  if (!Number.isInteger(id) || id <= 0)
    throw new Error(`issue_id interno inválido: ${JSON.stringify(childId)}`);
  const [owner, name] = slug.split("/");
  return [
    "api",
    `/repos/${owner}/${name}/issues/${n}/sub_issues`,
    "-X",
    "POST",
    "-F",
    `sub_issue_id=${id}`,
  ];
}

// ---- Parsers blandos -------------------------------------------------------------

// id interno desde la respuesta de GET issue (blando: basura => null).
export function parseIssueId(stdout) {
  try {
    const id = Number(JSON.parse(stdout)?.id);
    return Number.isInteger(id) && id > 0 ? id : null;
  } catch {
    return null;
  }
}

// número del padre desde GET .../parent (blando: sin padre/basura => null).
export function parseParentNumber(stdout) {
  try {
    const n = Number(JSON.parse(stdout)?.number);
    return Number.isInteger(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

// Set de ids internos desde una página de la lista de sub-issues (blando).
export function parseSubIssueIds(stdout) {
  try {
    const data = JSON.parse(stdout);
    const arr = Array.isArray(data) ? data : Array.isArray(data?.sub_issues) ? data.sub_issues : [];
    const out = new Set();
    for (const it of arr) {
      const id = Number(it?.id);
      if (Number.isInteger(id) && id > 0) out.add(id);
    }
    return out;
  } catch {
    return new Set();
  }
}

// ---- Enlace (orquestación con gh inyectable) -------------------------------------

// Lista los issue_id internos de los sub-issues de un padre, con paginación.
// Se detiene al encontrar una página corta/vacía o al llegar a MAX_PAGES. Blando:
// un fallo devuelve lo acumulado hasta ese punto (nunca lanza).
export async function listSubIssueIds(
  slug,
  parentNumber,
  { runGh, perPage = PER_PAGE, maxPages = MAX_PAGES } = {},
) {
  const ids = new Set();
  for (let page = 1; page <= maxPages; page += 1) {
    let out;
    try {
      out = await runGh(listSubIssuesArgs(slug, parentNumber, page));
    } catch {
      return ids;
    }
    const parsed = parseSubIssueIds(out);
    for (const id of parsed) ids.add(id);
    // heurística de fin: si la página devolvió menos que per_page, es la última
    let count = parsed.size;
    try {
      const data = JSON.parse(out);
      if (Array.isArray(data)) count = data.length;
      else if (Array.isArray(data?.sub_issues)) count = data.sub_issues.length;
      else count = 0;
    } catch {
      count = 0;
    }
    if (count < perPage) break;
  }
  return ids;
}

// Enlaza `childNumber` bajo `parentNumber` como sub-issue. Nunca lanza. Devuelve
// { status, reason? } con status en:
//   "linked"              -> se añadió el enlace
//   "already"             -> ya estaba enlazado (idempotente, no duplica)
//   "blocked-conflict"    -> el hijo ya tiene OTRO padre: se respeta, no se reparenta
//   "unsupported"         -> el destino no soporta sub-issues (404/415/422 de capabilidad)
//   "error"               -> fallo blando (auth, red, id no resoluble)
export async function linkSubIssue(slug, childNumber, parentNumber, { runGh } = {}) {
  try {
    assertSlug(slug);
  } catch (e) {
    return { status: "error", reason: e.message };
  }
  const child = Number(childNumber);
  const parent = Number(parentNumber);
  if (!Number.isInteger(child) || child <= 0 || !Number.isInteger(parent) || parent <= 0) {
    return { status: "error", reason: "números de issue inválidos" };
  }
  if (child === parent) {
    return { status: "error", reason: "auto-parent" };
  }

  // ¿El hijo ya tiene padre? (GET .../parent: 404 => sin padre => runGh lanza => lo tratamos como none)
  let existingParent = null;
  try {
    existingParent = parseParentNumber(await runGh(parentOfArgs(slug, child)));
  } catch (e) {
    if (isConflictError(e) || isNotFoundError(e)) existingParent = null;
    else return softOutcome(e);
  }
  if (existingParent != null && existingParent !== parent) {
    return { status: "blocked-conflict", reason: `ya tiene padre #${existingParent}` };
  }

  // issue_id interno del hijo (lo necesita el POST de sub-issues)
  let childId = null;
  try {
    childId = parseIssueId(await runGh(issueIdArgs(slug, child)));
  } catch (e) {
    return softOutcome(e);
  }
  if (childId == null) return { status: "error", reason: "no se pudo leer el issue_id del hijo" };

  // Idempotencia con paginación: si ya aparece entre los sub-issues del padre, no duplica.
  const existing = await listSubIssueIds(slug, parent, { runGh });
  if (existing.has(childId)) return { status: "already" };
  if (existingParent === parent) return { status: "already" };

  try {
    await runGh(addSubIssueArgs(slug, parent, childId));
    return { status: "linked" };
  } catch (e) {
    if (isAlreadyLinkedError(e)) return { status: "already" };
    if (isUnsupportedError(e)) return { status: "unsupported", reason: shortReason(e) };
    return softOutcome(e);
  }
}

function softOutcome(e) {
  if (isUnsupportedError(e)) return { status: "unsupported", reason: shortReason(e) };
  return { status: "error", reason: shortReason(e) };
}

const NOT_FOUND_RE = /\b404\b|could not resolve|not found|no.*parent/i;
const CONFLICT_RE = /\b409\b|conflict/i;
const UNSUPPORTED_RE =
  /\b415\b|\b422\b|sub[- ]?issues? (are )?not (available|supported|enabled)|must be a collaborator|not supported|unknown flag|resource_not_available/i;
const ALREADY_RE = /already (a )?sub[- ]?issue|already has a parent|already linked/i;

function isNotFoundError(e) {
  return NOT_FOUND_RE.test(errText(e));
}
function isConflictError(e) {
  return CONFLICT_RE.test(errText(e));
}
function isUnsupportedError(e) {
  return UNSUPPORTED_RE.test(errText(e));
}
function isAlreadyLinkedError(e) {
  return ALREADY_RE.test(errText(e));
}
function errText(e) {
  if (!e) return "";
  if (typeof e === "string") return e;
  return `${e.message || ""}\n${e.stderr || ""}`;
}
