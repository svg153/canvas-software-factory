// Regresión #358: `next` re-emite tareas ya completadas.
// Causa raíz: cmdNext calculaba la evidencia de entrega sobre un snapshot cargado
// ANTES de las llamadas gh lentas y lo persistía con saveState (snapshot completo).
// Una escritura concurrente (p.ej. `complete` marcando la tarea done durante la
// ventana de gh) se pisaba y la tarea volvía a abrirse. El fix persiste bajo
// read-modify-write (persistDeliveryEvidence) trasladando solo `delivery` + notas.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { promisify } from "node:util";
import { loadState, openTasks, persistDeliveryEvidence, saveState } from "../lib/state.mjs";

const execFileAsync = promisify(execFile);
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../../");
const extensionDir = join(repoRoot, "com.github.copilot", "extensions", "software-factory");
const runnerPath = join(extensionDir, "runner", "sf.mjs");
const fakeGhPreload = join(extensionDir, "runner", "test-support", "fake-gh-preload.mjs");

function ghEnv(tempDir) {
  return {
    ...process.env,
    NODE_OPTIONS: `--import=${pathToFileURL(fakeGhPreload).href}`,
    SF_TEST_FAKE_GH_LOG: join(tempDir, "gh-calls.log"),
    SF_TEST_FAKE_GH_COUNTER: join(tempDir, "gh-counter"),
    SF_TEST_FAKE_GH_DELIVERY: join(tempDir, "delivery.json"),
  };
}

// Llega a implement con una issue emitida, reutilizando el arnés del gh falso.
async function reachImplement(tempDir) {
  const repo = join(tempDir, "repo");
  await mkdir(repo);
  const run = (...args) =>
    execFileAsync(process.execPath, [runnerPath, ...args], { env: ghEnv(tempDir) });
  const next = async () => JSON.parse((await run("next", repo)).stdout);
  await run("init", repo, "--repo", "org/repo", "--rounds", "1");
  await run("start", repo);
  await writeFile(
    join(repo, ".software-factory", "issues-draft.json"),
    JSON.stringify({ issues: [{ id: "a", title: "Issue A" }] }),
  );
  let out = await next();
  let guard = 0;
  while (!(out.phase === "implement" && out.tasks.length) && guard++ < 30) {
    for (const task of out.tasks || []) await run("complete", repo, task.id, "--force");
    out = await next();
  }
  assert.equal(out.phase, "implement");
  assert.ok(out.tasks.length, "debe haber una tarea de implement emitida");
  return { repo, run, next, out };
}

test("#358: un complete concurrente no se pierde al persistir la evidencia de entrega", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-358-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const { repo, run, next, out } = await reachImplement(tempDir);
  const taskId = out.tasks[0].id;

  // Snapshot rancio tal y como cmdNext lo tenía cargado antes de las llamadas gh.
  const stale = await loadState(repo);
  const notesBefore = stale.notes || "";
  const staleTask = stale.tasks.find((x) => x.id === taskId);
  assert.ok(staleTask, "la tarea existe en el snapshot");
  assert.notEqual(staleTask.status, "done");

  // Escritura concurrente real durante la ventana de gh: complete de la tarea.
  await run("complete", repo, taskId, "--force");

  // cmdNext muta su snapshot rancio como hace refreshDeliveryEvidence:
  // it.delivery = {...} y onNote añade notas.
  stale.issues[0].delivery = {
    state: "merged",
    pr: 101,
    mergeCommit: "abc1234",
    verified: true,
    checked_at: new Date().toISOString(),
  };
  stale.notes = notesBefore + "\ndelivery #1: merged (pr #101)";

  await persistDeliveryEvidence(repo, stale, notesBefore);

  const reloaded = await loadState(repo);
  const task = reloaded.tasks.find((x) => x.id === taskId);
  assert.equal(task.status, "done", "un complete concurrente no se revierte (#358)");
  assert.ok(task.completed_at, "completed_at del complete se conserva");
  assert.equal(
    reloaded.issues[0].delivery.state,
    "merged",
    "la evidencia de entrega calculada sí se persiste",
  );
  assert.match(reloaded.notes, /delivery #1: merged/, "las notas nuevas se conservan");

  // openTasks excluye la done: `next` no la re-emite.
  assert.ok(!openTasks(reloaded).some((x) => x.id === taskId));
  const after = await next();
  assert.ok(
    !(after.tasks || []).some((x) => x.id === taskId),
    "next no re-emite la tarea completada (#358)",
  );

  // #372: carrera extrema — un writer concurrente modifica notes durante la ventana
  // gh, stale.notes ya no empieza por notesBefore y el lote de notas de delivery se
  // descarta (added = ""). El descarte es conservador pero NO silencioso: queda una
  // nota corta visible en `sf status`.
  const concurrent = await loadState(repo);
  saveState(repo, { ...concurrent, notes: (concurrent.notes || "") + "\nnota concurrente" });

  const stale2 = await loadState(repo);
  const notesBefore2 = stale2.notes || "";
  stale2.issues[0].delivery = { state: "open", pr: 202, verified: false };
  // El snapshot rancio lleva notas ajenas delante: startsWith(notesBefore2) falla.
  stale2.notes = "snapshot pisado por un writer concurrente\nnota de delivery descartada";
  await persistDeliveryEvidence(repo, stale2, notesBefore2);

  const reloaded2 = await loadState(repo);
  assert.match(
    reloaded2.notes,
    /lote de notas descartado \(notes concurrentes\)/,
    "#372: la nota de descarte queda visible en sf status",
  );
  assert.ok(
    !reloaded2.notes.includes("nota de delivery descartada"),
    "#372: el lote rancio de notas no se traslada",
  );
  assert.equal(
    reloaded2.issues[0].delivery.state,
    "open",
    "#372: la evidencia de entrega sí se persiste pese al descarte",
  );
});

test("#358: tras complete, next no re-emite la tarea (aceptación directa)", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-358b-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const { repo, run, next, out } = await reachImplement(tempDir);
  const taskId = out.tasks[0].id;

  await run("complete", repo, taskId, "--force");
  const after = await next();
  assert.ok(
    !(after.tasks || []).some((x) => x.id === taskId),
    "la tarea completada no vuelve a aparecer en next",
  );

  const state = await loadState(repo);
  const task = state.tasks.find((x) => x.id === taskId);
  assert.equal(task.status, "done");
});

test("#358: persistDeliveryEvidence sin cambios no duplica notas ni escribe de más", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-358c-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const { repo } = await reachImplement(tempDir);

  const stale = await loadState(repo);
  const notesBefore = stale.notes || "";
  // Sin delivery nuevo y sin notas nuevas: no debe escribir nada.
  await persistDeliveryEvidence(repo, stale, notesBefore);
  const after = await loadState(repo);
  assert.equal(after.notes || "", notesBefore);

  // Llamar dos veces con el mismo snapshot no duplica la nota añadida.
  stale.issues[0].delivery = { state: "merged", pr: 1, verified: true };
  stale.notes = notesBefore + "\nnota unica";
  await persistDeliveryEvidence(repo, stale, notesBefore);
  await persistDeliveryEvidence(repo, stale, notesBefore);
  const twice = await loadState(repo);
  const matches = (twice.notes || "").match(/nota unica/g) || [];
  assert.equal(matches.length, 1, "la nota añadida no se duplica");
});