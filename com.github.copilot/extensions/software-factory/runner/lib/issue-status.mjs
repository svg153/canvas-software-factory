// Modelo de estados de issue (#170, serie Graph-first round 4). Adopta los
// Issue Statuses nativos de GitHub (preview: GET /repos/{owner}/{repo}/planning-statuses)
// como fuente de verdad del "planning status" y deja GitHub Projects como capa
// opcional. El runner distingue cinco dimensiones que antes se confundían:
//   1. state          -> open/closed (GitHub)
//   2. state_reason   -> completed | not_planned | duplicate | planned | reopened
//   3. planningStatus -> status nativo de la issue (Backlog..Duplicate) o null
//   4. projectStatus  -> opción "Status" del Project V2 (texto sin normalizar)
//   5. execution      -> estado de la tarea del runner (pending/awaiting_agent/done/failed)
// Reglas duras: un issue SOLO está completada si está cerrada con motivo completed;
// "Not planned"/"Duplicate" son descarte, no finalización; y nunca se escribe un
// status de cierre (Done/Not planned/Duplicate) como efecto colateral incidental de
// una sincronización: ver planProjectStatusWrites y assertExplicitStatusTransition.
//
// Módulo puro (sin imports locales) para poder reutilizarse desde gh.mjs,
// capabilities.mjs y service.mjs sin crear ciclos de dependencias.

// Catálogo canónico de statuses nativos con su categoría y orden de display
// (documentación oficial de planning-statuses). La categoría cerrante cierra la
// issue al asignarla; la apertura reabre si estaba cerrada.
export const NATIVE_PLANNING_STATUSES = [
  { name: "Backlog", category: "backlog" },
  { name: "Todo", category: "planned" },
  { name: "In progress", category: "started" },
  { name: "In review", category: "started" },
  { name: "Done", category: "completed" },
  { name: "Not planned", category: "not_planned" },
  { name: "Duplicate", category: "duplicate" },
];

// Categorías que implican cierre de issue. Escribirlas en un issue abierto lo
// CIERRA: son transiciones de estado y exigen intención explícita (#170).
export const CLOSING_CATEGORIES = ["completed", "not_planned", "duplicate"];

// Única categoría que cuenta como finalización. Not planned/Duplicate cierran
// pero no completan ("Done without merge never unlocks code").
export const COMPLETION_CATEGORY = "completed";

const VALID_STATE_REASONS = ["completed", "not_planned", "duplicate", "planned", "reopened"];
const VALID_EXECUTIONS = ["pending", "awaiting_agent", "done", "failed", "blocked"];

// slug owner/name con el mismo criterio que gh.mjs/capabilities.mjs (sin "-"
// inicial: gh lo leería como flag).
const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[\w.-]+$/;

// Matching compatible con la sincronización Project<->status nativo de GitHub:
// ignora mayúsculas, espacios extra y emojis ("🏁 Done " === "done").
export function normalizeStatusName(name) {
  if (typeof name !== "string") return "";
  return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

const CATEGORY_BY_NORMALIZED = new Map(
  NATIVE_PLANNING_STATUSES.map((s) => [normalizeStatusName(s.name), s.category]),
);

// categoría ("completed", "started", ...) de un nombre de status; null si no
// pertenece al catálogo nativo (p. ej. campo Status custom del Project).
export function statusCategory(name) {
  return CATEGORY_BY_NORMALIZED.get(normalizeStatusName(name)) ?? null;
}

// true si escribir este status cerraría la issue asociada (transición terminal).
export function isClosingStatusName(name) {
  const category = statusCategory(name);
  return category !== null && CLOSING_CATEGORIES.includes(category);
}

// ---- Descubrimiento de statuses nativos (capability-gated) ----------------------

// Args para `gh api` del endpoint preview. Valida el slug: se inyecta en la ruta.
export function planningStatusesArgs(slug) {
  if (typeof slug !== "string" || !SLUG_RE.test(slug) || slug.split("/")[1].startsWith("-")) {
    throw new Error(`slug de repo inválido: ${JSON.stringify(slug)}`);
  }
  const [owner, name] = slug.split("/");
  return ["api", `/repos/${owner}/${name}/planning-statuses`];
}

// Sondea si el repo expone Issue Statuses nativos. Blando como capabilities.mjs:
// nunca lanza por fallos de gh; distingue "no soportado" (statuses=null) de
// "soportado" con lista (posiblemente []). `runGh` es obligatorio (inyectable).
export async function discoverPlanningStatuses(slug, { runGh } = {}) {
  const args = planningStatusesArgs(slug); // slug inválido => lanza (programador)
  if (typeof runGh !== "function")
    throw new Error("discoverPlanningStatuses: runGh es obligatorio");
  try {
    const out = await runGh(args);
    const data = JSON.parse(out);
    if (!Array.isArray(data)) {
      return {
        supported: false,
        statuses: null,
        note: "planning-statuses: respuesta no es una lista",
      };
    }
    const statuses = data
      .filter((s) => s && typeof s.name === "string")
      .map((s) => ({
        id: Number.isFinite(Number(s.id)) ? Number(s.id) : null,
        name: s.name,
        category: typeof s.category === "string" ? s.category : statusCategory(s.name),
      }));
    return { supported: true, statuses, note: "" };
  } catch (e) {
    // 404 (feature no disponible) o error de gh: no soportado, no es un fallo.
    const reason = String((e && e.message) || e || "fallo desconocido").slice(0, 120);
    return { supported: false, statuses: null, note: `planning-statuses no disponible: ${reason}` };
  }
}

// ---- Clasificación en cinco dimensiones ------------------------------------------

function readRawReason(issue) {
  const raw = issue?.stateReason ?? issue?.state_reason ?? null;
  return VALID_STATE_REASONS.includes(raw) ? raw : null;
}

// Acepta el status nativo como string ("Done") o objeto ({name, category}) según
// la API/campos que llegue; null/ausente => sin status (o desconocido).
function readPlanningStatus(issue) {
  const raw = issue?.status ?? null;
  if (typeof raw === "string" && raw) return { name: raw, category: statusCategory(raw) };
  if (raw && typeof raw === "object" && typeof raw.name === "string" && raw.name) {
    const category =
      typeof raw.category === "string" && raw.category ? raw.category : statusCategory(raw.name);
    return { name: raw.name, category };
  }
  return null;
}

// Devuelve las cinco dimensiones SEPARADAS más un veredicto derivado y las
// discrepancias detectadas. statusesSupported=false indica que el feature nativo
// no está disponible: planningStatus null significa "desconocido", no "pendiente".
export function classifyIssueStatus({
  issue = {},
  projectStatus = null,
  execution = null,
  statusesSupported = true,
} = {}) {
  const state = issue?.state === "open" || issue?.state === "closed" ? issue.state : null;
  const stateReason = readRawReason(issue);
  const planningStatus = readPlanningStatus(issue);
  const statusKnown = statusesSupported !== false;
  const proj = typeof projectStatus === "string" && projectStatus ? projectStatus : null;
  const projCategory = proj ? statusCategory(proj) : null;
  const exec = VALID_EXECUTIONS.includes(execution) ? execution : null;

  // Solo "closed as completed" (o status nativo completed + cerrado) cuenta.
  const isCompleted =
    state === "closed" &&
    (stateReason === "completed" || planningStatus?.category === COMPLETION_CATEGORY);
  // Not planned / Duplicate: cerrada pero descartada, no completada.
  const isDismissed =
    state === "closed" &&
    !isCompleted &&
    (stateReason === "not_planned" ||
      stateReason === "duplicate" ||
      planningStatus?.category === "not_planned" ||
      planningStatus?.category === "duplicate");
  const verdict = isCompleted
    ? "completed"
    : isDismissed
      ? "dismissed"
      : state === "closed"
        ? "closed"
        : "open";

  const mismatches = [];
  if (state === "open" && planningStatus && CLOSING_CATEGORIES.includes(planningStatus.category)) {
    mismatches.push(
      `status nativo «${planningStatus.name}» es terminal pero la issue está abierta`,
    );
  }
  if (proj && projCategory && CLOSING_CATEGORIES.includes(projCategory) && !isCompleted) {
    mismatches.push(`Project Status «${proj}» sin cierre completed: no cuenta como terminada`);
  }
  if (
    planningStatus &&
    proj &&
    normalizeStatusName(planningStatus.name) !== normalizeStatusName(proj)
  ) {
    const planningCat = planningStatus.category ?? null;
    if (planningCat !== projCategory) {
      mismatches.push(
        `Project Status «${proj}» no coincide con el status nativo «${planningStatus.name}»`,
      );
    }
  }
  if (!statusKnown && !planningStatus) {
    mismatches.push(
      "issue statuses no disponibles en el destino: planningStatus null = desconocido, no pendiente",
    );
  }
  if (exec === "done" && state === "open") {
    mismatches.push("tarea del runner marcada done pero la issue sigue abierta");
  }

  return {
    state,
    stateReason,
    planningStatus,
    statusKnown,
    projectStatus: proj,
    execution: exec,
    isCompleted,
    isDismissed,
    verdict,
    mismatches,
  };
}

// ---- Guardia de escrituras de Status (sync incidental nunca cierra) --------------

// Filtra las escrituras {url, status} que el runner puede aplicar al campo Status
// del Project sin provocar transiciones de estado incidentales:
//  - statusSyncEnabled=true: GitHub sincroniza Project<->status nativo, así que
//    CUALQUIER escritura nuestra sería un doble escritor => se omite todo.
//  - En otro caso, los valores terminales (Done/Not planned/Duplicate) se omiten
//    salvo allowClosingStatuses (transición explícita y deliberada).
// Nombres fuera del catálogo nativo (campos custom) se dejan pasar: no cierran.
export function planProjectStatusWrites(
  edits,
  { statusSyncEnabled = false, allowClosingStatuses = false } = {},
) {
  const allowed = [];
  const skipped = [];
  for (const edit of edits || []) {
    const status = edit?.status;
    if (statusSyncEnabled === true) {
      skipped.push({
        ...edit,
        reason: "doble escritor: el Project sincroniza con los statuses nativos de GitHub",
      });
      continue;
    }
    if (!allowClosingStatuses && isClosingStatusName(status)) {
      skipped.push({
        ...edit,
        reason: `«${status}» cerraría la issue: transición explícita requerida (#170)`,
      });
      continue;
    }
    allowed.push(edit);
  }
  return { allowed, skipped };
}

// Confirmación de intención para transiciones terminales: exige un motivo no vacío.
// Los status no terminales no requieren confirmación. Devuelve true si procede.
export function assertExplicitStatusTransition(target, { reason } = {}) {
  if (!isClosingStatusName(target)) return true;
  if (typeof reason !== "string" || !reason.trim()) {
    throw new Error(
      `transición a «${target}» requiere un motivo explícito (no puede ser efecto colateral)`,
    );
  }
  return true;
}
