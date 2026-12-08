// Readiness de PRs y política de merge (#177, GF-08, serie Graph-first round 4).
//
// Motivo: el runner ya sincroniza open/merged/closed, pero no distingue
// "esperando checks" de "esperando review", no reconoce conflictos ni merge
// queue, y no tiene una política explícita de merge. Este módulo calcula esa
// readiness con datos reales de GitHub y define la política:
//   - merge MANUAL por defecto (lo ejecuta una persona/agente con autorización);
//   - auto-merge nativo SOLO con opt-in (`autoMerge: true`);
//   - jamás `--admin` ni `--no-verify` (sin bypass de reglas del repo).
// También ordena el PR train existente en orden de dependencia para drenarlo
// antes de abrir trabajo nuevo.
//
// Igual que issue-status.mjs (#170) y delivery.mjs (#174): núcleo puro,
// lectura inyectable, fail-closed (sin datos ⇒ "unknown", nunca "ready").

export const PR_READINESS_STATES = [
  "unknown",
  "draft",
  "conflict",
  "behind",
  "waiting_checks",
  "waiting_review",
  "ready",
  "merged",
  "closed",
];

const FAIL_CONCLUSIONS = new Set([
  "FAILURE",
  "CANCELLED",
  "TIMED_OUT",
  "STARTUP_FAILURE",
  "ACTION_REQUIRED",
  "STALE",
]);
const BLOCKING_MERGE_STATES = new Set(["DIRTY", "UNMERGEABLE"]);
const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[\w.-]+$/;

function assertSlug(slug) {
  if (typeof slug !== "string" || !SLUG_RE.test(slug) || slug.split("/")[1].startsWith("-")) {
    throw new Error(`slug de repo inválido: ${JSON.stringify(slug)}`);
  }
}

// --- gh args / parseo ---------------------------------------------------------

export function prReadinessArgs(slug, number) {
  assertSlug(slug);
  const n = Number(number);
  if (!Number.isInteger(n) || n < 1) throw new Error(`número de PR inválido: ${number}`);
  return [
    "pr",
    "view",
    String(n),
    "--repo",
    slug,
    "--json",
    "number,state,isDraft,mergedAt,baseRefName,mergeCommit,reviewDecision,mergeable,mergeStateStatus,statusCheckRollup,headRefOid",
  ];
}

export function parsePrReadiness(stdout) {
  let data;
  try {
    data = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const rawState = typeof data.state === "string" ? data.state.toUpperCase() : "";
  const mergedAt = typeof data.mergedAt === "string" && data.mergedAt ? data.mergedAt : null;
  const state = mergedAt || rawState === "MERGED" ? "MERGED" : rawState;
  if (!["OPEN", "MERGED", "CLOSED"].includes(state)) return null;
  const rollup = Array.isArray(data.statusCheckRollup) ? data.statusCheckRollup : [];
  const checks = { pass: 0, fail: 0, pending: 0 };
  for (const c of rollup) {
    const status = String(c?.status ?? "").toUpperCase();
    const conclusion = String(c?.conclusion ?? "").toUpperCase();
    if (status && status !== "COMPLETED") checks.pending += 1;
    else if (FAIL_CONCLUSIONS.has(conclusion)) checks.fail += 1;
    else checks.pass += 1;
  }
  const mergeCommit =
    typeof data.mergeCommit === "string"
      ? data.mergeCommit
      : data.mergeCommit && typeof data.mergeCommit === "object"
        ? String(data.mergeCommit.oid ?? "")
        : "";
  return {
    number: Number.isInteger(Number(data.number)) ? Number(data.number) : null,
    state,
    isDraft: data.isDraft === true,
    mergedAt,
    baseRefName: typeof data.baseRefName === "string" ? data.baseRefName : null,
    mergeCommit: mergeCommit || null,
    reviewDecision: typeof data.reviewDecision === "string" ? data.reviewDecision : null,
    mergeable: typeof data.mergeable === "string" ? data.mergeable.toUpperCase() : null,
    mergeStateStatus:
      typeof data.mergeStateStatus === "string" ? data.mergeStateStatus.toUpperCase() : null,
    checks,
    headRefOid: typeof data.headRefOid === "string" ? data.headRefOid : null,
  };
}

// --- Clasificación pura -------------------------------------------------------

// Devuelve { state, reason, ...info }. Orden de precedencia:
// cerrado/mergeado > draft > conflicto > detrás de base > checks > review > ready.
export function classifyPrReadiness(info, { targetBase = null } = {}) {
  if (!info) return { state: "unknown", reason: "PR no legible" };
  const base = {
    pr: info.number,
    base: info.baseRefName,
    head: info.headRefOid,
    mergedAt: info.mergedAt,
    mergeCommit: info.mergeCommit,
    checks: info.checks || { pass: 0, fail: 0, pending: 0 },
    reviewDecision: info.reviewDecision ?? null,
    mergeable: info.mergeable ?? null,
    mergeStateStatus: info.mergeStateStatus ?? null,
  };
  if (info.state === "MERGED") return { ...base, state: "merged" };
  if (info.state === "CLOSED") return { ...base, state: "closed", reason: "PR cerrado sin merge" };
  if (targetBase && info.baseRefName && info.baseRefName !== targetBase) {
    return {
      ...base,
      state: "unknown",
      reason: `base ${info.baseRefName} ≠ objetivo ${targetBase}`,
    };
  }
  if (info.isDraft) return { ...base, state: "draft", reason: "PR en borrador" };
  if (info.mergeable === "CONFLICTING" || BLOCKING_MERGE_STATES.has(info.mergeStateStatus)) {
    return { ...base, state: "conflict", reason: "conflicto con la base" };
  }
  const checks = info.checks || { pass: 0, fail: 0, pending: 0 };
  if (checks.fail > 0)
    return { ...base, state: "waiting_checks", reason: `${checks.fail} check(s) en fallo` };
  if (checks.pending > 0)
    return { ...base, state: "waiting_checks", reason: `${checks.pending} check(s) pendientes` };
  if (info.reviewDecision === "CHANGES_REQUESTED")
    return { ...base, state: "waiting_review", reason: "cambios solicitados" };
  if (info.reviewDecision === "REVIEW_REQUIRED")
    return { ...base, state: "waiting_review", reason: "revisión requerida" };
  if (info.mergeStateStatus === "BEHIND")
    return { ...base, state: "behind", reason: "rama detrás de la base" };
  if (info.mergeStateStatus === "BLOCKED")
    return { ...base, state: "waiting_review", reason: "bloqueado por reglas del repo" };
  if (info.mergeable === "MERGEABLE" && info.mergeStateStatus === "CLEAN")
    return { ...base, state: "ready" };
  // Estado OPEN sin señal concluyente: nunca se asume listo (fail-closed).
  return { ...base, state: "unknown", reason: "estado del PR inconcluyente" };
}

// --- Política de merge --------------------------------------------------------

export const PR_MERGE_METHODS = ["merge", "squash", "rebase"];

// Plan de merge SIN ejecutar nada. Reglas duras:
//  - solo `ready` es mergeable;
//  - método por defecto "merge" (respeta el historial del repo);
//  - auto-merge nativo solo con policy.autoMerge === true y PR listo;
//  - NUNCA --admin / --no-verify / --auto con admin.
// `repo` (owner/name) se añade como --repo: sin él, gh resolvería el repo desde
// el cwd del runner y un número de PR podría apuntar a otro repositorio.
export function planPrMerge(
  pr,
  { autoMerge = false, method = "merge", deleteBranch = true, repo = null } = {},
) {
  const prNumber = Number(pr?.pr);
  if (!Number.isInteger(prNumber) || prNumber < 1) {
    return { allowed: false, reason: "número de PR inválido" };
  }
  if (pr.state !== "ready") {
    return { allowed: false, reason: `PR no listo (${pr.state || "unknown"})` };
  }
  const repoArgs =
    typeof repo === "string" && SLUG_RE.test(repo) && !repo.split("/")[1].startsWith("-")
      ? ["--repo", repo]
      : [];
  const resolvedMethod = PR_MERGE_METHODS.includes(method) ? method : "merge";
  let args;
  if (autoMerge === true) {
    args = ["pr", "merge", String(prNumber), "--auto", `--${resolvedMethod}`, ...repoArgs];
    if (deleteBranch) args.push("--delete-branch");
    return { allowed: true, mode: "auto", args, reason: "auto-merge nativo (opt-in)" };
  }
  args = ["pr", "merge", String(prNumber), `--${resolvedMethod}`, ...repoArgs];
  if (deleteBranch) args.push("--delete-branch");
  return { allowed: true, mode: "manual", args, reason: "merge manual autorizado" };
}

// Ramas que la fábrica posee: solo esas se pueden rebasar/force-push.
export function isOwnedBranch(head) {
  const name = String(head || "");
  return /^(?:task|sf)\/[A-Za-z0-9._-]+$/.test(name);
}

// Plan de actualización de una rama detrás de la base. Solo ramas propias y con
// --force-with-lease (nunca --force ni push a ramas de usuario).
export function planBehindRebase(pr) {
  if (!pr || pr.state !== "behind") {
    return { action: "none", reason: "el PR no está detrás de la base" };
  }
  if (!isOwnedBranch(pr.head)) {
    return { action: "none", reason: "rama no propia: no se rebasa ni se fuerza push" };
  }
  return {
    action: "rebase",
    reason: "rama propia detrás de la base",
    args: ["push", "--force-with-lease"],
  };
}

// --- PR train ----------------------------------------------------------------

// Orden de drenaje del PR train existente: por ola del issue, luego número, luego
// antigüedad de registro. `issueByPr` mapea número de PR → { number, wave }.
export function planPrTrain(prs, { issueByPr = new Map() } = {}) {
  const list = Array.isArray(prs) ? prs : [];
  return list
    .filter(
      (p) =>
        p &&
        Number.isInteger(Number(p.number)) &&
        !["merged", "closed"].includes(String(p.status ?? "open")),
    )
    .map((p) => {
      const n = Number(p.number);
      const issue = issueByPr instanceof Map ? issueByPr.get(n) : issueByPr?.[n];
      return {
        number: n,
        url: p.url || null,
        status: String(p.status ?? "open"),
        wave: Number.isInteger(Number(issue?.wave)) ? Number(issue.wave) : 0,
        issue: Number.isInteger(Number(issue?.number)) ? Number(issue.number) : null,
        recorded_at: p.recorded_at || null,
      };
    })
    .sort(
      (a, b) =>
        a.wave - b.wave ||
        a.number - b.number ||
        String(a.recorded_at || "").localeCompare(String(b.recorded_at || "")),
    );
}

// --- Lectura inyectable -------------------------------------------------------

// Lee la readiness real de un PR. Nunca lanza: fallos ⇒ { state: "unknown" }.
export async function readPrReadiness(slug, number, { runGh, targetBase = null } = {}) {
  if (typeof runGh !== "function") throw new Error("readPrReadiness: runGh es obligatorio");
  try {
    const info = parsePrReadiness(await runGh(prReadinessArgs(slug, number)));
    return classifyPrReadiness(info, { targetBase });
  } catch (e) {
    return {
      state: "unknown",
      reason: `fallo al leer el PR: ${String(e?.message || e).slice(0, 120)}`,
    };
  }
}
