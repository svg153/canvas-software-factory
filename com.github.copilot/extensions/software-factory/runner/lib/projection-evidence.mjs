// Evidencia de Projections para el panel de Canvas (#414). Pureza total: sin
// red, sin CLI, sin DOM. Fuente canónica que comparten el harness dry-run
// (tools/projections-dry-run.mjs), el renderer de Canvas (ui.mjs) y los tests.
//
// Modelo de seguridad (#414): el HTML interactivo nativo de Projections NUNCA
// se ejecuta bajo el origen de Canvas (ni iframe, ni embed, ni script). El
// panel solo expone un ENLACE EXTERNO (target=_blank, rel=noopener noreferrer)
// hacia la URL del artefacto publicada por CI, más un PNG de respaldo. Un
// visor aislado sandboxed es una extensión futura pendiente de validar
// (upstream githubnext/projections#876, contrato hosted-url); hasta entonces
// cualquier URL de aquí se trata como dato no confiable y se muestra como
// texto/enlace, jamás como contenido ejecutable.
//
// Nunca se fabrica evidencia: una URL inválida, un schema desconocido o una
// caducidad pasada se reportan explícitamente, no se "arreglan" ni se ocultan.

const GITHUB_HOST = "github.com";
const SHA = /^[a-f0-9]{40}$/;
const SLUG = /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.][A-Za-z0-9_.-]*$/;
const STATUS = new Set(["added", "removed", "modified", "unchanged"]);
const REVIEW_STATUS = new Set(["findings", "incomplete", "no-structural-change"]);
const MAX_URL_LENGTH = 500;
export const MAX_EVIDENCE_ARTIFACT_BYTES = 1_000_000;
// Margen de aviso: por debajo de este umbral la evidencia se marca "expiring".
export const EXPIRING_WINDOW_MS = 48 * 60 * 60 * 1000;

// Solo https hacia github.com: sin userinfo, sin puertos exóticos, sin hosts
// que podrían secuestrar el clic (typosquatting) ni esquemas ejecutables.
export function normalizeEvidenceUrl(raw, field = "url") {
  if (typeof raw !== "string" || !raw.length || raw.length > MAX_URL_LENGTH) {
    throw Error(field + " must be a non-empty string of at most " + MAX_URL_LENGTH + " characters");
  }
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw Error(field + " is not a valid URL");
  }
  if (url.protocol !== "https:") throw Error(field + " must use https");
  if (url.hostname.toLowerCase() !== GITHUB_HOST) {
    throw Error(field + " must point to " + GITHUB_HOST);
  }
  if (url.username || url.password) throw Error(field + " must not embed credentials");
  if (url.pathname === "/" || url.pathname === "") throw Error(field + " must reference a concrete resource");
  return url.href;
}

export function parseExpiresAt(raw, field = "expiresAt") {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "string") throw Error(field + " must be an ISO 8601 date string");
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) throw Error(field + " is not a valid date");
  return date;
}

// freshness: "unknown" sin fecha, "expired" pasada, "expiring" dentro del
// margen, "current" el resto. La caducidad nunca se ignora en silencio: una
// evidencia caducada debe regenerarse contra los SHA actuales (#413 lifecycle).
export function evaluateEvidenceFreshness({ expiresAt, now = new Date() } = {}) {
  const date = expiresAt instanceof Date ? expiresAt : parseExpiresAt(expiresAt);
  if (!date) return { state: "unknown", expiresAt: null };
  const remaining = date.getTime() - now.getTime();
  return {
    state: remaining <= 0 ? "expired" : remaining < EXPIRING_WINDOW_MS ? "expiring" : "current",
    expiresAt: date.toISOString(),
    hoursRemaining: Math.floor(remaining / 3_600_000),
  };
}

function normalizeProjection(entry) {
  if (!entry || typeof entry !== "object") throw Error("Projection entry must be an object");
  if (typeof entry.id !== "string" || !entry.id.length || entry.id.length > 80) {
    throw Error("Projection id must be a bounded string");
  }
  // Solo se aceptan los estados ya validados por normalizeComparison; cualquier
  // otro valor degrada a "incomplete" (nunca se presenta como concluyente).
  const status = REVIEW_STATUS.has(entry.status) ? entry.status : "incomplete";
  const counts = entry.counts && typeof entry.counts === "object" ? entry.counts : {};
  const safeCount = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : 0);
  return {
    id: entry.id.slice(0, 80),
    status,
    reason: typeof entry.reason === "string" ? entry.reason.slice(0, 200) : null,
    before: safeCount(entry.before),
    after: safeCount(entry.after),
    notices: safeCount(entry.notices),
    counts: {
      added: safeCount(counts.added),
      removed: safeCount(counts.removed),
      modified: safeCount(counts.modified),
    },
    sample: (Array.isArray(entry.sample) ? entry.sample : []).slice(0, 12).map((c) => ({
      status: STATUS.has(c?.status) ? c.status : "unknown",
      id: String(c?.id ?? "").slice(0, 120),
    })),
  };
}

function normalizeReview(entry) {
  if (!entry || typeof entry !== "object") throw Error("Review entry must be an object");
  if (typeof entry.repo !== "string" || !SLUG.test(entry.repo)) throw Error("Review repo must be owner/name");
  if (!Number.isSafeInteger(entry.pr) || entry.pr < 1) throw Error("Review pr must be a positive integer");
  if (!SHA.test(entry.base ?? "") || !SHA.test(entry.head ?? "")) {
    throw Error("Review must bind exact 40-hex base and head SHAs");
  }
  const status = REVIEW_STATUS.has(entry.status) ? entry.status : "incomplete";
  return {
    repo: entry.repo,
    pr: entry.pr,
    base: entry.base,
    head: entry.head,
    status,
    reason: typeof entry.reason === "string" ? entry.reason.slice(0, 200) : null,
    projections: (Array.isArray(entry.projections) ? entry.projections : []).slice(0, 3).map(normalizeProjection),
  };
}

// Vista validada de un artefacto projections-dry-run/v1 para el panel de
// Canvas. Lanza Error con mensajes explícitos ante cualquier input inválido:
// el panel muestra el error, nunca renderiza evidencia no verificada.
export function parseEvidenceArtifact(text, { now = new Date(), maxBytes = MAX_EVIDENCE_ARTIFACT_BYTES } = {}) {
  if (typeof text !== "string" || !text.length) throw Error("Evidence artifact must be a non-empty JSON string");
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw Error("Evidence artifact exceeds bounded size (" + maxBytes + " bytes)");
  }
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    throw Error("Evidence artifact is not valid JSON");
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw Error("Evidence artifact must be a JSON object");
  if (doc.schemaVersion !== "projections-dry-run/v1") {
    throw Error("Unsupported schemaVersion: expected projections-dry-run/v1");
  }
  if (!Array.isArray(doc.reviews) || !doc.reviews.length) throw Error("Evidence artifact requires at least one review");
  const reviews = doc.reviews.slice(0, 3).map(normalizeReview);
  const evidenceInput = doc.evidence && typeof doc.evidence === "object" ? doc.evidence : {};
  const evidence = {
    htmlArtifactUrl:
      typeof evidenceInput.htmlArtifactUrl === "string" && evidenceInput.htmlArtifactUrl
        ? normalizeEvidenceUrl(evidenceInput.htmlArtifactUrl, "evidence.htmlArtifactUrl")
        : null,
    pngFallbackUrl:
      typeof evidenceInput.pngFallbackUrl === "string" && evidenceInput.pngFallbackUrl
        ? normalizeEvidenceUrl(evidenceInput.pngFallbackUrl, "evidence.pngFallbackUrl")
        : null,
    freshness: evaluateEvidenceFreshness({ expiresAt: evidenceInput.expiresAt ?? null, now }),
  };
  return {
    schemaVersion: doc.schemaVersion,
    mode: doc.mode === "stub" ? "stub" : "live",
    generatedAt: typeof doc.generatedAt === "string" ? doc.generatedAt : null,
    advisoryOnly: true,
    repo: typeof doc.repo === "string" && SLUG.test(doc.repo) ? doc.repo : null,
    pr: Number.isSafeInteger(doc.pr) && doc.pr > 0 ? doc.pr : null,
    reviews,
    evidence,
    summaryStatus: doc.summary?.status ?? null,
  };
}