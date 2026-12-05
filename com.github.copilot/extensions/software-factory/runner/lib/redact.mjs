// Redacción de secretos para todo texto que se persiste en .software-factory/
// (notes de sf-run, seeds de `sf.mjs idea`). Patrones de alta confianza: tokens
// conocidos de GitHub, AWS, OpenAI, Slack, Bearer y claves PEM privadas.
// Issue #189: evita que un secret capturado en un error/nota quede en claro en state.json.

const PATTERNS = [
  // GitHub: classic (ghp_/gho_/ghu_/ghs_/ghr_) y fine-grained (github_pat_)
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, "[REDACTED]"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "[REDACTED]"],
  // AWS access key id
  [/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED]"],
  // OpenAI-style secret keys (sk-, sk-proj-, sk-live-, pk-)
  [/\b(?:sk|pk)[-_](?:live|test|proj|admin)?[-_]?[A-Za-z0-9]{16,}\b/g, "[REDACTED]"],
  // Slack tokens
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, "[REDACTED]"],
  // Authorization: Bearer <token>
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/g, "Bearer [REDACTED]"],
  // Claves PEM privadas completas
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[REDACTED]"],
];

export function redactSecrets(text) {
  if (typeof text !== "string" || text === "") return text ?? "";
  let out = text;
  for (const [re, rep] of PATTERNS) out = out.replace(re, rep);
  return out;
}