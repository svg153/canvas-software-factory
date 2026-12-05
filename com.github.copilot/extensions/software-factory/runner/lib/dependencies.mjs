// Software Factory runner — DAG nativa de dependencias blocked-by como fuente de
// verdad (#172, serie Graph-first round 4, GF-03).
//
// Dos responsabilidades, espejo de sub-issues.mjs (#169):
//   1) PURAS (navegables, sin fs ni gh): construir args de la REST de issue
//      dependencies, parsear/patinar las respuestas y clasificar cada arista en un
//      estado explícito (external / inaccessible / unknown / removed / cyclic / ...).
//   2) ADAPTADOR (gh inyectable): leer blocked-by con paginación, resolver el
//      issue_id interno de cada extremo (la REST pide el ID en el cuerpo, NUNCA el
//      número) y persistir una arista SOLO tras confirmar que AMBOS extremos son
//      issues reales del mismo repo.
//
// Principios #172:
//   * Nunca se asume "ausente => satisfecha": una dependencia no confirmable se
//     propaga como estado bloqueante y la reconciliación en graph.mjs conserva la
//     issue bloqueada (avance conservativo).
//   * Nunca se rompe un ciclo en silencio: el ciclo se DETECTA (graph.cyclicNodes) y
//     se marca; la arista interna no se persiste y el orden se mantiene estable.
//   * Las jerarquías (sub-issue/parent) y los "relates-to" NUNCA se convierten en
//     aristas blocked-by: aquí solo se leen/escriben dependencias blocked_by reales.
//   * Modo legacy conservador: si la superficie de API no está soportada
//     (capability-gated o error 415/422), NO se toca la REST y se degrada al
//     comportamiento previo (grafo local del draft), anotando el motivo.
//   * Idempotencia y tolerancia a fallo parcial: un POST que ya existe no duplica; un
//     fallo en una arista no aborta el resto pero deja esa issue bloqueada.
//
// FUERA de scope: consumo del canvas UI y olas 2-3 (#170+).
import { gh, repoSlug } from "./gh.mjs";
import { issueIdArgs, parseIssueId } from "./sub-issues.mjs";
import { cyclicNodes, reconcileDependencies } from "./graph.mjs";

export const DEP_ENDPOINT_STATES = [
  "linked",
  "already",
  "external",
  "inaccessible",
  "unknown",
  "removed",
  "cyclic",
  "unsupported",
  "error",
];

const PER_PAGE = 100;
// Tope duro de paginación (coherente con sub-issues.mjs): no se recorre sin fin.
const MAX_PAGES = 20;

const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[\w.-]+$/;

function assertSlug(slug) {
  if (typeof slug !== "string" || !SLUG_RE.test(slug) || slug.split("/")[1].startsWith("-")) {
    throw new Error(`slug de repo inválido: ${JSON.stringify(slug)}`);
  }
  return slug;
}

function shortReason(e) {
  return String((e && e.message) || e || "fallo desconocido").slice(0, 120);
}

// ---- Constructores de args gh api (exportados para tests) ------------------------

// Lista paginada de issues que bloquean a `number` (GET .../dependencies/blocked_by).
export function listBlockedByArgs(slug, number, page = 1) {
  assertSlug(slug);
  const n = Number(number);
  if (!Number.isInteger(n) || n <= 0)
    throw new Error(`número de issue inválido: ${JSON.stringify(number)}`);
  const p = Number.isInteger(page) && page > 0 ? page : 1;
  const [owner, name] = slug.split("/");
  return [
    "api",
    `/repos/${owner}/${name}/issues/${n}/dependencies/blocked_by?per_page=${PER_PAGE}&page=${p}`,
  ];
}

// Añade la arista "`number` queda blocked_by el issue_id interno `blockerId`".
// El cuerpo usa issue_id (nunca el número del bloqueador), coherente con la REST.
export function addBlockedByArgs(slug, number, blockerId) {
  assertSlug(slug);
  const n = Number(number);
  if (!Number.isInteger(n) || n <= 0)
    throw new Error(`número de issue inválido: ${JSON.stringify(number)}`);
  const id = Number(blockerId);
  if (!Number.isInteger(id) || id <= 0)
    throw new Error(`issue_id interno inválido: ${JSON.stringify(blockerId)}`);
  const [owner, name] = slug.split("/");
  return [
    "api",
    `/repos/${owner}/${name}/issues/${n}/dependencies/blocked_by`,
    "-X",
    "POST",
    "-F",
    `issue_id=${id}`,
  ];
}

// Elimina una arista blocked-by ya existente (reconciliación / edición manual).
export function removeBlockedByArgs(slug, number, blockerId) {
  assertSlug(slug);
  const n = Number(number);
  if (!Number.isInteger(n) || n <= 0)
    throw new Error(`número de issue inválido: ${JSON.stringify(number)}`);
  const id = Number(blockerId);
  if (!Number.isInteger(id) || id <= 0)
    throw new Error(`issue_id interno inválido: ${JSON.stringify(blockerId)}`);
  const [owner, name] = slug.split("/");
  return [
    "api",
    `/repos/${owner}/${name}/issues/${n}/dependencies/blocked_by`,
    "-X",
    "DELETE",
    "-F",
    `issue_id=${id}`,
  ];
}

// ---- Parsers blandos -------------------------------------------------------------

// "https://api.github.com/repos/owner/name/issues/1" -> "owner/name" (blando: null).
export function repoFromUrl(url) {
  const m = /^https?:\/\/[^/]+\/repos\/([^/]+\/[^/]+)(?:\/|$)/i.exec(String(url ?? ""));
  return m ? m[1] : null;
}

// Issue number desde la ruta de un html_url/repository_url (".../issues/42") (blando).
function numberFromHtmlUrl(url) {
  const m = /\/issues\/(\d+)\/?$/i.exec(String(url ?? ""));
  return m ? Number(m[1]) : null;
}

// Convierte una página de la REST de dependencies en registros { id, number, repo, closed }.
// Acepta un array Issue o { dependencies: [...] } o { blocked_by: [...] }. Blando: basura => [].
export function parseBlockedBy(stdout) {
  let data;
  try {
    data = JSON.parse(stdout);
  } catch {
    return [];
  }
  const arr = Array.isArray(data)
    ? data
    : Array.isArray(data?.dependencies)
      ? data.dependencies
      : Array.isArray(data?.blocked_by)
        ? data.blocked_by
        : [];
  const out = [];
  for (const it of arr) {
    const id = Number(it?.id);
    const number =
      Number.isInteger(Number(it?.number)) && Number(it?.number) > 0
        ? Number(it.number)
        : numberFromHtmlUrl(it?.html_url);
    const repo =
      (it?.repository?.full_name && String(it.repository.full_name)) ||
      repoFromUrl(it?.repository_url);
    if (!Number.isInteger(id) || id <= 0 || !Number.isInteger(number)) continue;
    out.push({
      id,
      number,
      repo: repo || null,
      closed: String(it?.state || "").toLowerCase() === "closed",
    });
  }
  return out;
}

// ---- Clasificación blanda de errores --------------------------------------------

const NOT_FOUND_RE = /\b(404|410)\b|not found|no such|could not resolve/i;
const FORBIDDEN_RE = /\b403\b|forbidden|must be a collaborator|permission|not authorized/i;
const UNSUPPORTED_RE =
  /\b415\b|\b422\b|dependenc(y|ies) (are )?not (available|supported|enabled)|not supported|unknown flag|resource_not_available|Validation Failed/i;
const ALREADY_RE =
  /already (a )?dependen|already blocked|already has this|uniqueness|record already exists/i;

function errText(e) {
  if (!e) return "";
  if (typeof e === "string") return e;
  return `${e.message || ""}\n${e.stderr || ""}`;
}
export function isNotFoundError(e) {
  return NOT_FOUND_RE.test(errText(e));
}
export function isInaccessibleError(e) {
  return FORBIDDEN_RE.test(errText(e));
}
export function isUnsupportedError(e) {
  return UNSUPPORTED_RE.test(errText(e));
}
export function isAlreadyError(e) {
  return ALREADY_RE.test(errText(e));
}

// Clasifica un fallo de gh en un estado DEP_ENDPOINT_STATES (nunca lanza).
function classifyError(e) {
  if (isUnsupportedError(e)) return "unsupported";
  if (isInaccessibleError(e)) return "inaccessible";
  if (isNotFoundError(e)) return "removed";
  return "error";
}

// ---- Resolución de referencias (issue_id interno + repo) ------------------------

// Lee el issue por número y devuelve su issue_id interno, repo y estado. La REST de
// dependencies necesita el issue_id interno en el cuerpo (no el número), así que este
// sondeo ES la confirmación de que el extremo existe como issue real del mismo repo.
// cache: Map<number, ref> opcional para reintentos idempotentes y para tests.
// Devuelve:
//   { status: "ok", ref: { id, repo, closed } }
//   { status: "removed"|"inaccessible"|"unsupported"|"error", reason }
export async function resolveIssueRef(slug, number, { runGh, cache } = {}) {
  const n = Number(number);
  if (cache && cache.has(n)) {
    const hit = cache.get(n);
    return hit.status === "ok" ? { status: "ok", ref: hit.ref } : hit;
  }
  let out;
  try {
    out = await runGh(issueIdArgs(slug, n));
  } catch (e) {
    const res = { status: classifyError(e), reason: shortReason(e) };
    if (cache) cache.set(n, res);
    return res;
  }
  const id = parseIssueId(out);
  if (id == null) {
    const res = { status: "unknown", reason: "no se pudo leer el issue_id" };
    if (cache) cache.set(n, res);
    return res;
  }
  let repo = null;
  let closed = false;
  try {
    const data = JSON.parse(out);
    repo =
      (data?.repository?.full_name && String(data.repository.full_name)) ||
      repoFromUrl(data?.repository_url);
    closed = String(data?.state || "").toLowerCase() === "closed";
  } catch {
    /* id ya es válido; repo/closed quedan conservadores */
  }
  const ref = { id, repo, closed };
  const res = { status: "ok", ref };
  if (cache) cache.set(n, ref ? res : res);
  return res;
}

// ---- Lectura paginada de blocked-by ---------------------------------------------

// Lista los blocked_by de `number` con paginación (se detiene en página corta o
// MAX_PAGES). Blando: un fallo devuelve lo acumulado y marca el estado del error.
// Devuelve { status: "ok"|"unsupported"|"inaccessible"|"removed"|"error", deps: [...] }.
export async function listBlockedBy(slug, number, { runGh, cache, maxPages = MAX_PAGES } = {}) {
  const deps = [];
  const seen = new Set();
  for (let page = 1; page <= maxPages; page += 1) {
    let out;
    try {
      out = await runGh(listBlockedByArgs(slug, number, page));
    } catch (e) {
      const status = classifyError(e);
      if (status === "unsupported") return { status: "unsupported", deps };
      // #242(d): un fallo en página > 1 NO se traga como "ok" (truncado silencioso):
      // se propaga el estado real junto a lo acumulado para que el llamador degraded
      // de forma conservadora (sync marca las aristas deseadas como "unknown").
      return { status, deps };
    }
    const parsed = parseBlockedBy(out);
    for (const d of parsed) {
      if (!seen.has(d.id)) {
        seen.add(d.id);
        deps.push(d);
      }
    }
    if (parsed.length < PER_PAGE) break; // página corta: última
  }
  if (cache) cache.set(`deps:${Number(number)}`, deps);
  return { status: "ok", deps };
}

// ---- Persistencia de una arista (ambos extremos confirmados) --------------------

// Crea la arista "`issueNumber` queda blocked_by `blockerNumber`". NUNCA lanza.
// Reglas #172:
//   * Persiste SOLO si ambos extremos se confirman como issues reales del MISMO repo
//     (issue_id interno resuelto). Si el bloqueador está en otro repo => "external";
//     si falta/no se resuelve => "removed"/"unknown"; si 403 => "inaccessible".
//   * Idempotente: si la arista ya existe (o el POST devuelve "already") => "already".
//   * Ciclo: si `cyclicSet` contiene ambos extremos => "cyclic" (no se persiste, se marca).
// Devuelve { status, reason?, issueId? }.
export async function persistBlockedBy(
  slug,
  issueNumber,
  blockerNumber,
  { runGh, cache, cyclicSet } = {},
) {
  try {
    assertSlug(slug);
  } catch (e) {
    return { status: "error", reason: e.message };
  }
  const src = Number(issueNumber);
  const blk = Number(blockerNumber);
  if (!Number.isInteger(src) || src <= 0 || !Number.isInteger(blk) || blk <= 0) {
    return { status: "error", reason: "números de issue inválidos" };
  }
  if (src === blk) return { status: "unknown", reason: "auto-dependencia" };
  if (cyclicSet && (cyclicSet.has(src) || cyclicSet.has(blk))) {
    // Arista dentro de un ciclo: se marca, no se escribe en GitHub (no se rompe en silencio).
    if (cyclicSet.has(src) && cyclicSet.has(blk))
      return { status: "cyclic", reason: `ciclo ${src}<->${blk}` };
  }
  // Confirmar el extremo fuente (necesita existir para recibir la relación).
  const srcRes = await resolveIssueRef(slug, src, { runGh, cache });
  if (srcRes.status !== "ok") return { status: srcRes.status, reason: srcRes.reason };
  // Confirmar el bloqueador y su repo (fuente de identidad cross-repo).
  const blkRes = await resolveIssueRef(slug, blk, { runGh, cache });
  if (blkRes.status !== "ok") {
    // Un bloqueador que no se resuelve por número en ESTE repo es externo o desapareció.
    if (blkRes.status === "removed" || blkRes.status === "unknown") {
      return {
        status: "external",
        reason: `#${blk} no resoluble en ${slug} (¿cross-repo o eliminado?)`,
      };
    }
    return { status: blkRes.status, reason: blkRes.reason };
  }
  if (blkRes.ref.repo && blkRes.ref.repo !== slug) {
    return { status: "external", reason: `#${blk} vive en ${blkRes.ref.repo}` };
  }
  // Idempotencia: ¿ya está enlazado?
  const existing = cache && cache.get(`deps:${src}`);
  const current = existing || (await listBlockedBy(slug, src, { runGh, cache }));
  const list = Array.isArray(current) ? current : current.deps;
  if (list.some((d) => d.id === blkRes.ref.id)) return { status: "already" };
  try {
    await runGh(addBlockedByArgs(slug, src, blkRes.ref.id));
    return { status: "linked", issueId: blkRes.ref.id };
  } catch (e) {
    if (isAlreadyError(e)) return { status: "already" };
    if (isUnsupportedError(e)) return { status: "unsupported", reason: shortReason(e) };
    return { status: classifyError(e), reason: shortReason(e) };
  }
}

// ---- Modo legacy / capability gate ----------------------------------------------

// Devuelve true si se debe usar la REST nativa; false => modo legacy conservador
// (degradar al grafo local del draft, sin tocar GitHub). Se apaga de forma
// EXPLÍCITA cuando la capability dependencies es false o "unsupported" (tri-state
// #242a: la sonda lazy de syncNativeDependencies escribe esta key con una señal
// real, así el gate deja de ser muerto). Sin detección (undefined) o true deja la
// ruta nativa activa (degrada blanda ante error).
export function dependenciesSupported(state) {
  const cap = state?.capabilities?.byName?.dependencies;
  return cap !== false && cap !== "unsupported";
}

// #242(a): gate vivo con señal real. La capability dependencies no se puede sondear
// en intake (la REST de issue dependencies es por-issue y aún no hay issues), así que
// se sondea LAZAMENTE aquí: GET blocked_by (per_page/página 1) de la primera issue
// del run. Solo se escribe la key ante señales concluyentes:
//   * éxito => true (la superficie existe);
//   * error clasificado "unsupported" (415/422/...) => false (legacy explícito);
//   * cualquier otro fallo (auth/red/5xx) => NO se escribe (gate abierto, degradación
//     blanda como siempre).
// Devuelve la capability resultante (true/false/undefined).
export async function probeDependenciesCapability(state, slug, { runGh = gh } = {}) {
  if (!state || state.capabilities?.byName?.dependencies !== undefined) {
    return state?.capabilities?.byName?.dependencies;
  }
  const issues = (state.issues || []).filter(
    (i) => Number.isInteger(Number(i.number)) && Number(i.number) > 0,
  );
  if (issues.length === 0) return undefined; // sin issues reales no hay nada que sondear
  try {
    await runGh(listBlockedByArgs(slug, Number(issues[0].number), 1));
    return setDependencyCapability(state, true);
  } catch (e) {
    if (isUnsupportedError(e)) return setDependencyCapability(state, false);
    return undefined; // señal no concluyente: no marcar
  }
}

function setDependencyCapability(state, value) {
  if (!state.capabilities) state.capabilities = { byName: {} };
  if (!state.capabilities.byName) state.capabilities.byName = {};
  state.capabilities.byName.dependencies = value;
  return value;
}

// ---- Orquestación: sincronizar la DAG nativa con el state -----------------------

// Reconcilia las dependencias nativas blocked-by de las issues del run:
//   1) compuerta legacy: si dependenciesSupported=false, NO toca la REST y devuelve
//      { legacy:true, changed:false } para que el llamador conserve el grafo del draft.
//   2) detecta ciclos SOBRE el grafo local deseado (draft depends_on) y los excluye de
//      escritura (aristas "cyclic", nunca rotas).
//   3) persiste cada arista no cíclica solo tras confirmar ambos extremos reales
//      (persistBlockedBy); cuenta cada estado en el tally.
//   4) relee blocked-by de cada issue y reconcilia el state (graph.reconcileDependencies),
//      que aplica las reglas conservadoras (external/unknown/removed/inaccessible bloquean,
//      se honran las ediciones manuales, los ciclos quedan marcados).
// `runGh` es inyectable (mock en tests). onNote(reason) opcional para anotar en state.notes.
// Devuelve { legacy, tally, problems, cyclic } y MUTA state.issues (wave/depends_on/dep_state).
export async function syncNativeDependencies(
  state,
  { runGh = gh, onNote = () => {}, isDone } = {},
) {
  if (!dependenciesSupported(state)) {
    return { legacy: true, tally: {}, problems: [], cyclic: [] };
  }
  let slug;
  try {
    slug = repoSlug(state);
  } catch (e) {
    onNote(`dependencies: repo no válido, modo legacy (${shortReason(e)})`);
    return { legacy: true, tally: {}, problems: [], cyclic: [] };
  }
  // #242(a): gate vivo — sonda lazy de la capability con una señal real (ver abajo).
  const cap = await probeDependenciesCapability(state, slug, { runGh });
  if (cap === false) {
    onNote("dependencies: superficie no soportada (sonda de capability), modo legacy");
    return { legacy: true, tally: {}, problems: [], cyclic: [] };
  }
  const issues = (state.issues || []).filter(
    (i) => Number.isInteger(Number(i.number)) && Number(i.number) > 0,
  );
  const inRun = new Set(issues.map((i) => Number(i.number)));
  const cache = new Map();

  // Grafo local deseado (draft depends_on normalizado) para detectar ciclos ANTES de escribir.
  const desiredEdges = new Map();
  for (const it of issues) {
    const deps = new Set(
      (Array.isArray(it.depends_on) ? it.depends_on : [])
        .map(Number)
        .filter((d) => Number.isInteger(d) && inRun.has(d)),
    );
    desiredEdges.set(Number(it.number), deps);
  }
  const cyclic = cyclicNodes(desiredEdges);

  const tally = {
    linked: 0,
    already: 0,
    external: 0,
    inaccessible: 0,
    unknown: 0,
    removed: 0,
    cyclic: 0,
    unsupported: 0,
    errors: 0,
  };
  let unsupportedOnce = false;
  const perIssueNative = new Map(); // issueNumber -> Set(deps escritos/confirmados)

  // 3) persistir aristas deseadas (no cíclicas) con ambos extremos confirmados.
  for (const it of issues) {
    const src = Number(it.number);
    for (const raw of Array.isArray(it.depends_on) ? it.depends_on : []) {
      const blk = Number(raw);
      if (!Number.isInteger(blk) || blk === src) continue;
      const res = await persistBlockedBy(slug, src, blk, { runGh, cache, cyclicSet: cyclic });
      tally[res.status] = (tally[res.status] || 0) + 1;
      if (res.status === "unsupported") {
        // La superficie no está soportada: NO seguimos escribiendo; modo legacy parcial.
        unsupportedOnce = true;
        break;
      }
      if (res.status === "linked" || res.status === "already") {
        if (!perIssueNative.has(src)) perIssueNative.set(src, new Set());
        perIssueNative.get(src).add(blk);
      } else if (
        ["external", "inaccessible", "unknown", "removed", "cyclic", "error"].includes(res.status)
      ) {
        onNote(
          `dep #${src} blocked_by #${blk}: ${res.status}${res.reason ? ` (${res.reason})` : ""}`,
        );
      }
    }
    if (unsupportedOnce) break;
  }
  if (unsupportedOnce) {
    onNote("dependencies: superficie no soportada, se degrada al grafo local (legacy)");
    return { legacy: true, tally, problems: [], cyclic: [...cyclic].sort((a, b) => a - b) };
  }

  // 4) releer la DAG nativa como fuente de verdad (re-read before claim).
  const nativeMap = {};
  for (const it of issues) {
    const src = Number(it.number);
    const read = await listBlockedBy(slug, src, { runGh, cache });
    nativeMap[src] = { status: read.status, deps: [] };
    if (read.status !== "ok") {
      // Un fallo al releer NO debe asumir "sin dependencias": bloquea conservadoramente
      // marcando el estado de lectura y propagándolo a las aristas deseadas.
      for (const raw of Array.isArray(it.depends_on) ? it.depends_on : []) {
        const blk = Number(raw);
        if (Number.isInteger(blk)) nativeMap[src].deps.push({ number: blk, state: "unknown" });
      }
      continue;
    }
    for (const d of read.deps) {
      // #242(c): una arista external (otro repo) fuera del run se degrada a nota+drop:
      // bloquear la ola para siempre por un issue que no es de este run viola el
      // invariante de graph.mjs. Si está en el run no puede ser cross-repo.
      if (d.repo && d.repo !== slug) {
        onNote(`dep #${src} blocked_by #${d.number}: external fuera del run (${d.repo}), se descarta`);
        continue;
      }
      nativeMap[src].deps.push({ number: d.number, state: d.closed ? "satisfied" : "pending" });
    }
    // Aristas deseadas que NO llegaron a confirmarse (external/removed/...): se propagan
    // con su estado para que bloqueen, en lugar de desaparecer (no "ausente=>satisfecha").
    for (const raw of Array.isArray(it.depends_on) ? it.depends_on : []) {
      const blk = Number(raw);
      if (!Number.isInteger(blk)) continue;
      if (nativeMap[src].deps.some((x) => x.number === blk)) continue;
      if (cyclic.has(src) && cyclic.has(blk))
        nativeMap[src].deps.push({ number: blk, state: "cyclic" });
      else if (!inRun.has(blk)) {
        // #242(c): arista deseada hacia algo fuera del run => nota + drop (no deadlock).
        onNote(`dep #${src} blocked_by #${blk}: external fuera del run, se descarta`);
      } else nativeMap[src].deps.push({ number: blk, state: "unknown" });
    }
  }

  const rec = reconcileDependencies(state, nativeMap, { isDone });
  return {
    legacy: false,
    tally,
    problems: rec.problems,
    cyclic: rec.cyclic,
    changed: rec.changed,
  };
}
