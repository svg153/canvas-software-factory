// Validación del mapeo task↔issue↔PR (#324).
//
// En el round 15 un work order de implement (task r15-implement-275) quedó asociado
// a un PR que cerraba una issue distinta de la que la tarea declaraba (mapeo falso:
// PR #314 → issue #306 cuando en realidad cerraba #308). La fase implement cierra la
// issue derivada de la tarea, así que un mapeo erróneo cierra la issue equivocada.
//
// Este módulo es puro (sin E/S): dado el número de issue que la tarea declara y el
// cuerpo del PR, comprueba que el keyword de cierre del PR ("Closes #N") apunte a esa
// misma issue. No cambia ningún contrato: solo produce el diagnóstico para que el
// runner lo registre y lo muestre como warning.
//
// #371 amplía el parseo: las referencias pueden ser "#N" (propio), "owner/repo#N" o
// URLs. Cuando el llamador pasa el repo configurado del runner, las formas
// cualificadas/URL de OTRO repo se ignoran, evitando avisos falsos por citas a
// issues/PRs de terceros.

// Keywords que GitHub interpreta como cierre de issue (con sus variantes de tiempo).
const CLOSING_KEYWORD =
  "(?:close|closes|closed|fix|fixes|fixed|resolve|resolves|resolved)";

// Tras el keyword puede venir ":", y una lista de referencias separadas por coma /
// "and" / "&" / espacio. Aceptamos "#N" (mismo repo), la forma cualificada
// "owner/repo#N" y URLs completas de issue.
const QUALIFIED = "[\\w.-]+\\/[\\w.-]+";
const REFERENCE = `(?:#\\d+|${QUALIFIED}#\\d+|https?://(?:www\\.)?github\\.com/${QUALIFIED}/issues/\\d+)`;
const REFERENCE_LIST = new RegExp(
  `\\b${CLOSING_KEYWORD}\\b\\s*:?\\s*(?:${REFERENCE}(?:\\s*(?:,|&|and)?\\s*${REFERENCE})*)`,
  "gi",
);
// Extrae (repo?, número) de una referencia individual.
const SINGLE_REF = /^(?:([\w.-]+)\/([\w.-]+))?#(\d+)$/i;
const ISSUE_URL = /^https?:\/\/(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+)\/issues\/(\d+)$/i;

// #371: decide si una referencia declarada en el body cuenta para ESTE repo.
// - "#N" es siempre del repo del propio PR.
// - "owner/repo#N" y las URLs llevan repo explícito: si el runner conoce su repo
//   configurado, solo cuentan cuando coinciden (insensible a mayúsculas); así se
//   descartan avisos falsos cuando un body cita issues/PRs de terceros.
// - Sin repo configurado se conserva el comportamiento histórico: todo cuenta.
function refTarget(token, repo) {
  const parts = token.match(SINGLE_REF) ?? token.match(ISSUE_URL);
  if (!parts) return null;
  const [, owner, name, num] = parts;
  if (owner && repo && `${owner}/${name}`.toLowerCase() !== repo.toLowerCase()) {
    return null;
  }
  return Number(num);
}

// Números de issue que el cuerpo del PR declara cerrar (referencias del mismo repo,
// deduplicadas y ordenadas). Devuelve [] si no hay keyword de cierre o el body está vacío.
// `repo` ("owner/repo" o null) acota las referencias cualificadas y las URLs (#371).
export function extractClosingIssueNumbers(body, repo = null) {
  if (typeof body !== "string" || !body.trim()) return [];
  const scope = typeof repo === "string" && /^[\w.-]+\/[\w.-]+$/.test(repo) ? repo : null;
  const found = new Set();
  for (const runMatch of body.matchAll(REFERENCE_LIST)) {
    for (const ref of runMatch[0].matchAll(new RegExp(REFERENCE, "gi"))) {
      const num = refTarget(ref[0].trim(), scope);
      if (num != null) found.add(num);
    }
  }
  return [...found].sort((a, b) => a - b);
}

// Issue que la tarea declara: la asigna la fase al emitir el work order (meta.issue /
// issue en la raíz). Como respaldo, se parsea del título "Implementar #N ...".
export function taskIssueNumber(task) {
  const raw = task?.issue?.number ?? task?.meta?.issue?.number;
  if (raw != null && Number.isFinite(Number(raw))) return Number(raw);
  const title = String(task?.title ?? "");
  const m = /#\s*(\d+)/.exec(title);
  return m ? Number(m[1]) : null;
}

// Diagnóstico del mapeo task↔PR. Solo se puede concluir un mismatch cuando conocemos
// ambos lados: el número de issue de la tarea y al menos un "Closes #N" en el PR.
// ok=true significa "no hay contradicción detectable" (incluye el caso sin datos).
export function validateTaskPrMapping(task, prBody, repo = null) {
  const expected = taskIssueNumber(task);
  const closes = extractClosingIssueNumbers(prBody, repo);
  if (expected == null || closes.length === 0) {
    return { expected, closes, ok: true, warning: null };
  }
  if (closes.includes(expected)) {
    return { expected, closes, ok: true, warning: null };
  }
  const warning =
    `Mapeo task↔issue inconsistente: la tarea declara la issue #${expected} pero el PR ` +
    `cierra ${closes.map((n) => `#${n}`).join(", ")}. La issue que se cerrará al hacer ` +
    `merge puede no ser la que la tarea debía implementar. Verifica el keyword "Closes #N" del PR.`;
  return { expected, closes, ok: false, warning };
}
