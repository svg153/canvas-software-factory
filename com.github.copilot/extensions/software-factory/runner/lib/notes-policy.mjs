// #362: política de state.notes — dedupe de entradas project-add idénticas,
// rotación acotada (las N más recientes) preservando notas de bloqueos, y
// limpieza bajo demanda (`sf notes <repo> --clean`).
//
// Reglas:
// - Una nota "project add failed for #N: ..." repetida exactamente se colapsa
//   (se conserva la última ocurrencia en su posición) para que un reintento del
//   bucle no infla notes con el mismo error.
// - rotateNotes conserva las `maxNotes` líneas no-bloqueo más recientes y,
//   además, TODAS las líneas de bloqueo (bloqueada/blocked/blocker...): perder
//   una señal de bloqueo es peor que exceder el límite por unas líneas.
// - La política se aplica SOLO a la copia que se escribe en state.json
//   (writeStateUnlocked); nunca muta el estado en memoria del caller.

export const DEFAULT_MAX_NOTES = 120;

const PROJECT_ADD_RE = /^project add failed for #(\d+):/;
const BLOCKER_RE = /bloqueada\(s\)|bloqueada por|bloqueante|blocked|blocker/i;

export function isBlockerNote(line) {
  return BLOCKER_RE.test(line);
}

function splitLines(notes) {
  return typeof notes === "string" && notes.length > 0 ? notes.split("\n") : [];
}

// Colapsa entradas project-add idénticas: se conserva la última ocurrencia de
// cada línea idéntica. Las líneas distintas se conservan todas.
export function dedupeProjectAddNotes(notes) {
  const lines = splitLines(notes);
  const lastByLine = new Map();
  lines.forEach((line, i) => {
    if (PROJECT_ADD_RE.test(line)) lastByLine.set(line, i);
  });
  const kept = lines.filter((line, i) => !PROJECT_ADD_RE.test(line) || lastByLine.get(line) === i);
  const text = kept.join("\n");
  return { notes: text, changed: text !== (notes ?? ""), deduped: lines.length - kept.length };
}

// Conserva las `maxNotes` líneas más recientes que no sean de bloqueo, más
// todas las líneas de bloqueo sin importar su posición.
export function rotateNotes(notes, opts = {}) {
  const maxNotes = Number.isFinite(opts.maxNotes) ? opts.maxNotes : DEFAULT_MAX_NOTES;
  const lines = splitLines(notes);
  const nonBlocker = lines.filter((l) => l !== "" && !isBlockerNote(l));
  if (nonBlocker.length <= maxNotes) return { notes, changed: false, removed: 0 };
  const keep = new Set(nonBlocker.slice(nonBlocker.length - maxNotes));
  const out = lines.filter((l) => l === "" || isBlockerNote(l) || keep.has(l));
  const text = out.join("\n");
  return { notes: text, changed: text !== notes, removed: lines.length - out.length };
}

// Dedupe + rotación en cadena; idempotente (aplicarla dos veces no cambia nada).
export function applyNotesPolicy(notes, opts = {}) {
  const deduped = dedupeProjectAddNotes(notes);
  const rotated = rotateNotes(deduped.notes, opts);
  return {
    notes: rotated.notes,
    changed: rotated.changed || deduped.changed,
    deduped: deduped.deduped,
    removed: rotated.removed,
  };
}

// Limpieza explícita para `sf notes <repo> --clean`: aplica la política
// completa (dedupe de project-add + rotación con techo) y devuelve cuántas
// líneas se fueron. Las notas de bloqueo nunca se eliminan.
export function cleanResolvedNotes(notes, opts = {}) {
  return applyNotesPolicy(notes, opts);
}