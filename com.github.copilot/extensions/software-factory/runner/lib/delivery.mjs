// Evidencia de entrega (GF-06, #174, serie Graph-first round 4).
//
// Motivo: `depSatisfied` liberaba una dependencia cuando su tarea implement
// local estaba `done` (o cuando la issue no estaba en el run). Eso permitía
// desbloquear dependientes con trabajo local sin merge real y confundía
// "closed-unmerged" con "merged". Este módulo calcula la única evidencia que
// puede liberar una dependencia de código: un PR vinculado por cierre a la
// issue, mergeado en la rama objetivo e integrado en ella.
//
// Diseño (mismo patrón que issue-status.mjs de #170):
//  - Núcleo PURO (`classifyDelivery`) sin red ni fs: testeable con fixtures.
//  - Lectura INYECTABLE (`readIssueDelivery` recibe `runGh`/`checkContained`).
//  - Fail-closed: un fallo de lectura produce "unknown" y "unknown" NO libera.
//  - Squash/rebase/merge: la verificación usa el commit de merge aterrizado en
//    la base (merge-base --is-ancestor), nunca la ascendencia del head original.
//
// Estados y significado:
//   unknown     -> no se pudo leer la evidencia (API caída, parseo raro)
//   blocked     -> cerrada sin merge verificado, o mergeada en otra base
//   implemented -> abierta sin PR vinculado (hay trabajo, no entrega)
//   waiting     -> PR abierto: esperando checks/review/merge
//   merged      -> PR mergeado en la base objetivo e integrado (o no-code
//                  cerrada como completed con evidencia explícita)
//   failed      -> PR cerrado sin merge, o merge no integrado en la base
//
// Solo `merged` satisface una dependencia (`deliverySatisfies`).

import { mapPool, DEFAULT_CONCURRENCY } from "./pool.mjs";

export const DELIVERY_STATES = ["unknown", "blocked", "implemented", "waiting", "merged", "failed"];

// Estados de cierre de GitHub que NO equivalen a completar trabajo.
const NON_COMPLETION_REASONS = new Set(["not_planned", "duplicate"]);

const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[\w.-]+$/;

function clip(value, max = 160) {
  const s = String(value ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function assertSlug(slug) {
  if (typeof slug !== "string" || !SLUG_RE.test(slug) || slug.split("/")[1].startsWith("-")) {
    throw new Error(`slug de repo inválido: ${JSON.stringify(slug)}`);
  }
}

// --- gh args / parseo ---------------------------------------------------------

export function issueDeliveryArgs(slug, number) {
  assertSlug(slug);
  const n = Number(number);
  if (!Number.isInteger(n) || n < 1) throw new Error(`número de issue inválido: ${number}`);
  return [
    "issue",
    "view",
    String(n),
    "--repo",
    slug,
    "--json",
    "state,stateReason,closedByPullRequestsReferences",
  ];
}

export function prDeliveryArgs(slug, number) {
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
    "number,state,mergedAt,baseRefName,mergeCommit,headRefOid",
  ];
}

// Acepta la forma de `gh issue view --json` y devuelve { state, stateReason, prNumbers }.
// Tolerante: referencias sin número se descartan y un JSON raro se lee como vacío.
export function parseIssueDelivery(stdout) {
  let data;
  try {
    data = JSON.parse(stdout);
  } catch {
    return { state: null, stateReason: null, prNumbers: [] };
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return { state: null, stateReason: null, prNumbers: [] };
  }
  const refs = data.closedByPullRequestsReferences;
  const list = Array.isArray(refs) ? refs : Array.isArray(refs?.nodes) ? refs.nodes : [];
  const prNumbers = [];
  for (const ref of list) {
    const n = Number(ref?.number);
    if (Number.isInteger(n) && n > 0 && !prNumbers.includes(n)) prNumbers.push(n);
  }
  return {
    state: data.state === "OPEN" ? "open" : data.state === "CLOSED" ? "closed" : null,
    stateReason: typeof data.stateReason === "string" ? data.stateReason : null,
    prNumbers,
  };
}

// Acepta la forma de `gh pr view --json` y normaliza el estado a OPEN|MERGED|CLOSED.
export function parsePrDelivery(stdout) {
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
  if (state !== "OPEN" && state !== "MERGED" && state !== "CLOSED") return null;
  const mergeCommit =
    typeof data.mergeCommit === "string" && data.mergeCommit
      ? data.mergeCommit
      : data.mergeCommit && typeof data.mergeCommit === "object"
        ? String(data.mergeCommit.oid ?? "")
        : "";
  return {
    number: Number.isInteger(Number(data.number)) ? Number(data.number) : null,
    state,
    mergedAt,
    baseRefName: typeof data.baseRefName === "string" ? data.baseRefName : null,
    mergeCommit: mergeCommit || null,
    headRefOid: typeof data.headRefOid === "string" ? data.headRefOid : null,
  };
}

// --- Clasificación pura -------------------------------------------------------

// Decide el veredicto de entrega a partir de la issue, sus PRs vinculados y la
// verificación de integración en la base objetivo (`contained`):
//   true  -> el commit de merge está integrado en origin/<targetBase>
//   false -> no está integrado
//   null  -> no verificable (sin git, sin sha): se reporta como no verificado
// `nonCode` permite cerrar tareas de documentación/no-code con cierre
// `completed` explícito, sin PR (AC de #174).
export function classifyDelivery({
  issue = {},
  prs = [],
  targetBase = "main",
  nonCode = false,
  contained = null,
  failures = [],
} = {}) {
  const state = issue.state === "closed" ? "closed" : issue.state === "open" ? "open" : null;
  const reason = typeof issue.stateReason === "string" ? issue.stateReason : null;
  const base = {
    targetBase,
    // #482: estado GitHub de la issue. El gate de implement usa esto para no
    // reclamar issues cerradas aunque su evidencia sea `blocked`/`failed`
    // (cerrada sin merge verificado no es trabajo pendiente).
    issueState: state,
    nonCode: nonCode === true,
    prs: Array.isArray(prs) ? prs.length : 0,
    failures: Array.isArray(failures) ? failures.slice() : [],
  };

  const mergedToTarget = prs.filter(
    (p) => p && p.state === "MERGED" && p.baseRefName === targetBase,
  );
  if (mergedToTarget.length) {
    // Preferimos el merge más reciente verificable.
    const verified = mergedToTarget.find((p) => p && p.mergeCommit) || mergedToTarget[0];
    if (contained === false) {
      return {
        ...base,
        state: "failed",
        reason: "merge no integrado en la rama objetivo",
        pr: verified.number,
        mergedAt: verified.mergedAt,
        base: verified.baseRefName,
        mergeCommit: verified.mergeCommit,
        verified: false,
      };
    }
    return {
      ...base,
      state: "merged",
      pr: verified.number,
      mergedAt: verified.mergedAt,
      base: verified.baseRefName,
      mergeCommit: verified.mergeCommit,
      verified: contained === true,
    };
  }

  const mergedWrongBase = prs.find((p) => p && p.state === "MERGED");
  if (mergedWrongBase) {
    return {
      ...base,
      state: "blocked",
      reason: `mergeado en base distinta (${mergedWrongBase.baseRefName || "desconocida"})`,
      pr: mergedWrongBase.number,
      base: mergedWrongBase.baseRefName,
    };
  }

  const openPr = prs.find((p) => p && p.state === "OPEN");
  if (state === "open") {
    if (openPr) {
      return {
        ...base,
        state: "waiting",
        reason: "PR abierto: esperando checks/review/merge",
        pr: openPr.number,
      };
    }
    return { ...base, state: "implemented", reason: "sin PR vinculado todavía" };
  }

  if (state === "closed") {
    if (nonCode && (reason === "completed" || reason === null)) {
      return {
        ...base,
        state: "merged",
        reason: "tarea no-code completada con cierre explícito",
        verified: true,
      };
    }
    const closedUnmerged = prs.find((p) => p && p.state === "CLOSED");
    if (closedUnmerged) {
      return {
        ...base,
        state: "failed",
        reason: "PR cerrado sin merge",
        pr: closedUnmerged.number,
      };
    }
    if (NON_COMPLETION_REASONS.has(reason)) {
      return { ...base, state: "failed", reason: `cerrada como ${reason}` };
    }
    return {
      ...base,
      state: "blocked",
      reason: reason === "completed" ? "cerrada sin merge verificado" : "cerrada sin completar",
    };
  }

  return { ...base, state: "unknown", reason: "estado de issue desconocido" };
}

// Solo una entrega mergeada libera dependientes.
export function deliverySatisfies(evidence) {
  return Boolean(evidence && evidence.state === "merged");
}

// Heurística de tarea no-code: flag explícito o etiqueta conocida. Exportada
// para que el runner decida `nonCodeFor` sin duplicar la regla.
export function isNonCodeIssue(issue) {
  if (!issue || typeof issue !== "object") return false;
  if (issue.non_code === true || issue.meta?.non_code === true) return true;
  const labels = Array.isArray(issue.labels) ? issue.labels : [];
  return labels.some((l) => {
    const name = typeof l === "string" ? l : l?.name;
    return typeof name === "string" && /^(docs?|documentation|no-code)$/i.test(name.trim());
  });
}

// --- Lectura inyectable -------------------------------------------------------

// Lee la evidencia completa de una issue. Nunca lanza por fallos de gh: los
// convierte en "unknown" para que el llamador bloquee (fail-closed).
// `checkContained(sha)` (opcional) devuelve true/false/null.
export async function readIssueDelivery(
  slug,
  number,
  { runGh, targetBase = "main", nonCode = false, checkContained = null, maxPrs = 10 } = {},
) {
  if (typeof runGh !== "function") throw new Error("readIssueDelivery: runGh es obligatorio");
  const n = Number(number);
  if (!Number.isInteger(n) || n < 1) {
    return { number: number, state: "unknown", reason: "número de issue inválido" };
  }
  let issue;
  try {
    issue = parseIssueDelivery(await runGh(issueDeliveryArgs(slug, n)));
  } catch (e) {
    return {
      number: n,
      state: "unknown",
      reason: `fallo al leer la issue: ${clip(e?.message || e)}`,
    };
  }
  if (!issue.state) {
    return { number: n, state: "unknown", reason: "respuesta de issue no interpretable" };
  }
  const prs = [];
  const failures = [];
  const limit = Number.isInteger(maxPrs) && maxPrs > 0 ? maxPrs : 10;
  for (const pn of issue.prNumbers.slice(0, limit)) {
    try {
      const pr = parsePrDelivery(await runGh(prDeliveryArgs(slug, pn)));
      if (pr) prs.push(pr);
      else failures.push(pn);
    } catch {
      failures.push(pn);
    }
  }
  let contained = null;
  const mergedToTarget = prs.filter((p) => p.state === "MERGED" && p.baseRefName === targetBase);
  if (mergedToTarget.length && typeof checkContained === "function") {
    // Agregación fail-closed: cualquier `false` verificable gana sobre `null`
    // (no verificable). Antes un `null` posterior sobrescribía un `false` y la
    // entrega se liberaba con evidencia negativa de integración.
    let sawTrue = false;
    let sawFalse = false;
    let sawNull = false;
    for (const p of mergedToTarget) {
      const sha = p.mergeCommit || p.headRefOid;
      if (!sha) {
        sawNull = true;
        continue;
      }
      let c = null;
      try {
        c = await checkContained(sha);
      } catch {
        c = null;
      }
      if (c === true) {
        sawTrue = true;
        break;
      }
      if (c === false) sawFalse = true;
      else sawNull = true;
    }
    contained = sawTrue ? true : sawFalse ? false : sawNull ? null : null;
  }
  return {
    number: n,
    ...classifyDelivery({
      issue,
      prs,
      targetBase,
      nonCode: nonCode === true,
      contained,
      failures,
    }),
  };
}

// Issues del run que son objetivo de alguna dependencia, más los números extra
// que el llamador añada (#482: las issues reclamables, para detectar issueState
// closed sin esperar a que aparezcan en un depends_on). Ordenadas por número.
export function selectDeliveryTargets(issues, { maxIssues = 50, extraNumbers = null } = {}) {
  const list = Array.isArray(issues) ? issues : [];
  const referenced = new Set();
  for (const it of list) {
    for (const d of Array.isArray(it?.depends_on) ? it.depends_on : []) {
      const n = Number(d);
      if (Number.isInteger(n) && n > 0) referenced.add(n);
    }
  }
  const extras =
    extraNumbers instanceof Set
      ? extraNumbers
      : new Set(Array.isArray(extraNumbers) ? extraNumbers : []);
  const targets = list
    .filter(
      (it) =>
        Number.isInteger(Number(it?.number)) &&
        (referenced.has(Number(it.number)) || extras.has(Number(it.number))),
    )
    .sort((a, b) => Number(a.number) - Number(b.number));
  return targets.slice(0, Math.max(1, Number(maxIssues) || 50));
}

// Refresca `issue.delivery` para los objetivos de dependencia y devuelve un
// resumen. MUTA el state en memoria; el llamador persiste si `changed`.
//
// Escala (#331): las llamadas a `gh` se hacen con concurrencia acotada (antes en serie,
// ~50 s por invocación con 500 issues) y las evidencias más recientes que `maxAgeMs` se
// reutilizan. La caché solo puede RETRASAR un desbloqueo, nunca liberar trabajo sin
// evidencia: sigue siendo fail-closed.
export async function refreshDeliveryEvidence(
  state,
  {
    slug,
    runGh,
    targetBase = "main",
    checkContained = null,
    nonCodeFor = () => false,
    onNote = () => {},
    maxIssues = 50,
    maxAgeMs = 0,
    // #482: números extra a refrescar además de los referenciados en depends_on.
    extraNumbers = null,
    concurrency = DEFAULT_CONCURRENCY,
    now = () => new Date().toISOString(),
  } = {},
) {
  const issues = Array.isArray(state?.issues) ? state.issues : [];
  const targets = selectDeliveryTargets(issues, { maxIssues, extraNumbers });
  const checkedAt = Date.now();
  const isFresh = (it) => {
    if (!(Number(maxAgeMs) > 0)) return false;
    const parsed = Date.parse(it?.delivery?.checked_at || "");
    return Number.isFinite(parsed) && checkedAt - parsed < Number(maxAgeMs);
  };
  const pending = targets.filter((it) => !isFresh(it));
  let changed = 0;
  let checked = 0;
  let noted = 0;
  const tally = Object.fromEntries(DELIVERY_STATES.map((s) => [s, 0]));
  const notes = [];
  const evidenceList = await mapPool(pending, concurrency, async (it) => {
    const n = Number(it.number);
    let nonCode = false;
    try {
      nonCode = nonCodeFor(it) === true;
    } catch {
      nonCode = false;
    }
    const evidence = await readIssueDelivery(slug, n, {
      runGh,
      targetBase,
      nonCode,
      checkContained,
    });
    return { it, evidence, n };
  });
  const stamp = now();
  // Agregación en orden para que `tally`, `changed` y las notas sean deterministas
  // aunque las lecturas se hayan ejecutado en paralelo.
  for (const { it, evidence, n } of evidenceList) {
    tally[evidence.state] = (tally[evidence.state] || 0) + 1;
    checked += 1;
    const prev = it.delivery;
    const same =
      prev &&
      prev.state === evidence.state &&
      prev.pr === (evidence.pr ?? null) &&
      prev.mergeCommit === (evidence.mergeCommit ?? null) &&
      prev.verified === (evidence.verified ?? null) &&
      (prev.reason ?? null) === (evidence.reason ?? null);
    if (!same) {
      it.delivery = { ...evidence, checked_at: stamp };
      changed += 1;
    } else {
      it.delivery = { ...prev, checked_at: stamp };
    }
    if (evidence.state === "unknown" || evidence.state === "failed") {
      noted += 1;
      notes.push(
        `delivery #${n}: ${evidence.state}${evidence.reason ? ` (${evidence.reason})` : ""}`,
      );
    }
  }
  for (const note of notes) onNote(note);
  return {
    checked,
    changed,
    noted,
    tally,
    targets: targets.length,
    skipped: targets.length - pending.length,
  };
}
