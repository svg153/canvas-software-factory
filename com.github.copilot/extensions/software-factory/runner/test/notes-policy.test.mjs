import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  DEFAULT_MAX_NOTES,
  isBlockerNote,
  dedupeProjectAddNotes,
  rotateNotes,
  applyNotesPolicy,
  cleanResolvedNotes,
} from "../lib/notes-policy.mjs";
import { saveState } from "../lib/state.mjs";
import { createIssuesFromDraft } from "../lib/gh.mjs";

const dupLine = "project add failed for #7: GraphQL: Content already exists in this project";

test("dedupeProjectAddNotes colapsa entradas project-add idénticas y conserva las distintas", () => {
  const other = "project add failed for #9: GraphQL: something else";
  const notes = [`ruido`, dupLine, `otro motivo`, dupLine, other].join("\n");
  const result = dedupeProjectAddNotes(notes);
  assert.equal(result.deduped, 1);
  assert.equal(result.changed, true);
  const lines = result.notes.split("\n");
  assert.equal(lines.filter((l) => l === dupLine).length, 1);
  assert.ok(lines.includes(other), "una entrada project-add distinta se conserva");
  assert.ok(lines.includes("otro motivo"), "las líneas que no son project-add se conservan");
});

test("dedupeProjectAddNotes es idempotente sobre notas ya limpias", () => {
  const notes = [`a`, dupLine, `b`].join("\n");
  const result = dedupeProjectAddNotes(notes);
  assert.equal(result.changed, false);
  assert.equal(result.deduped, 0);
  assert.equal(result.notes, notes);
});

test("isBlockerNote reconoce variantes de bloqueo y no marca ruido", () => {
  assert.ok(isBlockerNote("issue #5 bloqueada por #3"));
  assert.ok(isBlockerNote("tasks bloqueada(s): #2, #4"));
  assert.ok(isBlockerNote("dependencia bloqueante pendiente"));
  assert.ok(isBlockerNote("PR blocked by CI"));
  assert.ok(isBlockerNote("blocker: falta quota"));
  assert.ok(!isBlockerNote("project add failed for #7: nope"));
  assert.ok(!isBlockerNote("ruido rutinario del bucle"));
});

test("rotateNotes recorta al límite y devuelve cuántas líneas eliminó", () => {
  const lines = Array.from({ length: 50 }, (_, i) => `linea ${i}`);
  const result = rotateNotes(lines.join("\n"), { maxNotes: 10 });
  assert.equal(result.changed, true);
  assert.equal(result.removed, 40);
  const kept = result.notes.split("\n");
  assert.equal(kept.length, 10);
  assert.deepEqual(kept, lines.slice(40));
});

test("rotateNotes no toca notas bajo el límite", () => {
  const notes = "a\nb\nc";
  const result = rotateNotes(notes, { maxNotes: 10 });
  assert.equal(result.changed, false);
  assert.equal(result.removed, 0);
  assert.equal(result.notes, notes);
});

test("rotateNotes preserva todas las notas de bloqueo por encima del límite", () => {
  const lines = [
    ...Array.from({ length: 30 }, (_, i) => `ruido ${i}`),
    "issue #1 bloqueada por #2",
    ...Array.from({ length: 5 }, (_, i) => `más ruido ${i}`),
  ];
  const result = rotateNotes(lines.join("\n"), { maxNotes: 5 });
  const kept = result.notes.split("\n");
  assert.ok(kept.includes("issue #1 bloqueada por #2"), "la nota de bloqueo sobrevive a la rotación");
  assert.ok(kept.length <= 7, "el resto queda acotado al límite + bloqueos");
});

test("applyNotesPolicy encadena dedupe y rotación preservando lo relevante", () => {
  const noise = Array.from({ length: 125 }, (_, i) => `ruido-${i}`);
  const notes = [...noise, dupLine, dupLine, "otro motivo"].join("\n");
  const result = applyNotesPolicy(notes, { maxNotes: 20 });
  assert.equal(result.deduped, 1);
  const lines = result.notes.split("\n");
  assert.ok(lines.length <= 20, `el techo se respeta (${lines.length} líneas)`);
  assert.equal(lines.filter((l) => l === dupLine).length, 1);
  assert.ok(lines.includes("otro motivo"), "la última línea relevante se conserva");
});

test("cleanResolvedNotes es idempotente", () => {
  const notes = Array.from({ length: 120 }, (_, i) => `ruido ${i}`).join("\n");
  const first = cleanResolvedNotes(notes, { maxNotes: 25 });
  assert.equal(first.changed, true);
  const second = cleanResolvedNotes(first.notes, { maxNotes: 25 });
  assert.equal(second.changed, false, "re-aplicar la política no vuelve a cambiar nada");
});

test("saveState persiste notes acotadas con dedupe y bloqueo preservado", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-notes-state-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  await mkdir(join(tempDir, ".software-factory"));

  const noise = Array.from({ length: DEFAULT_MAX_NOTES + 40 }, (_, i) => `ruido ${i}`);
  const state = {
    repo_path: tempDir,
    repo: "org/repo",
    notes: [...noise, dupLine, dupLine, "issue #2 bloqueada por #1"].join("\n"),
  };
  await saveState(tempDir, state);
  const persisted = JSON.parse(await readFile(join(tempDir, ".software-factory", "state.json"), "utf8"));
  const lines = persisted.notes.split("\n");
  assert.ok(lines.length <= DEFAULT_MAX_NOTES + 2, "el state.json queda acotado");
  assert.equal(lines.filter((l) => l === dupLine).length, 1, "la entrada project-add duplicada se colapsó en disco");
  assert.ok(lines.includes("issue #2 bloqueada por #1"), "el bloqueo sobrevive la escritura");
  assert.ok(state.notes.includes(dupLine), "el estado en memoria del caller no se muta");
});

test("logAndAdd no duplica una entrada project-add ya presente en notes", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-notes-dedupe-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  await mkdir(join(tempDir, ".software-factory"));
  const { writeFile } = await import("node:fs/promises");
  await writeFile(
    join(tempDir, ".software-factory", "issues-draft.json"),
    JSON.stringify({ issues: [{ title: "Alpha" }] }),
  );

  const state = {
    repo_path: tempDir,
    repo: "org/repo",
    project_id: "17",
    issues: [],
    notes: dupLine,
  };
  const runGh = async (args) => {
    if (args[0] === "issue") return "https://github.com/org/repo/issues/7";
    throw new Error("GraphQL: Content already exists in this project");
  };
  await createIssuesFromDraft(state, { runGh, persistState: async () => {} });

  const occurrences = (state.notes || "").split(dupLine).length - 1;
  assert.equal(occurrences, 1, "el reintento con el mismo error no duplica la nota");
});