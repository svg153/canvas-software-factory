// #266: state.prs persiste el PR real (number, url, head, status open/merged/closed)
// y el runner sincroniza ese status contra GitHub (gh pr view --json state,mergedAt)
// antes de calcular trabajo pendiente. Un PR merged/closed deja de contar como
// pendiente: no genera work order de feedback y la fase puede avanzar.
//
// La simulación gh vive solo en test-support/fake-gh-preload.mjs (preload de tests);
// el código de producción no lee ninguna variable de simulación.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { promisify } from "node:util";

import { prStatusFromGh, syncProjectStatuses } from "../lib/gh.mjs";
import { loadState } from "../lib/state.mjs";

const execFileAsync = promisify(execFile);
const runnerPath = resolve(dirname(fileURLToPath(import.meta.url)), "..", "sf.mjs");
const fakeGhPreload = resolve(
  dirname(fileURLToPath(import.meta.url)), "..", "test-support", "fake-gh-preload.mjs",
);

function ghEnv(tempDir, extra = {}) {
  return {
    ...process.env,
    NODE_OPTIONS: `--import=${pathToFileURL(fakeGhPreload).href}`,
    SF_TEST_FAKE_GH_LOG: join(tempDir, "gh-calls.log"),
    SF_TEST_FAKE_GH_COUNTER: join(tempDir, "gh-counter"),
    ...extra,
  };
}

async function ghCallCount(logPath) {
  if (!existsSync(logPath)) return 0;
  const lines = (await readFile(logPath, "utf8")).split("\n").filter(Boolean);
  return lines.length;
}

// Lleva el estado hasta implement con exactamente 1 tarea abierta (la del issue Alpha).
async function driveToImplementTask(run, repo) {
  await writeFile(
    join(repo, ".software-factory", "issues-draft.json"),
    JSON.stringify({ issues: [{ title: "Alpha" }] }),
  );
  let out = JSON.parse((await run("next", repo)).stdout);
  let iterations = 0;
  while (!(out.phase === "implement" && (out.tasks || []).length === 1) && iterations++ < 30) {
    for (const task of out.tasks || []) await run("complete", repo, task.id, "--force");
    out = JSON.parse((await run("next", repo)).stdout);
  }
  assert.equal(out.phase, "implement", "el ciclo debía llegar a implement con 1 tarea");
  return out.tasks[0];
}

// ── prStatusFromGh: mapeo puro de la señal de gh a open|merged|closed ──
test("#266 prStatusFromGh normaliza OPEN/MERGED/CLOSED y mergedAt gana sobre state", () => {
  assert.equal(prStatusFromGh(null), "open", "sin señal se asume open (best-effort)");
  assert.equal(prStatusFromGh({ githubState: "OPEN", mergedAt: null, head: "x" }), "open");
  assert.equal(prStatusFromGh({ githubState: "MERGED", mergedAt: null, head: "x" }), "merged");
  assert.equal(
    prStatusFromGh({ githubState: "OPEN", mergedAt: "2026-12-05T12:00:00Z", head: "x" }),
    "merged",
    "mergedAt gana aunque state diga OPEN",
  );
  assert.equal(prStatusFromGh({ githubState: "CLOSED", mergedAt: null, head: "x" }), "closed");
});

// ── syncProjectStatuses: option allowClosingStatuses (movido desde d4) ──
test("#266 syncProjectStatuses honra allowClosingStatuses: true escribe Done, false lo omite", async () => {
  const state = { project_id: "PVT_1", project_owner: "org", repo: "org/repo" };
  const edits = [
    { url: "https://github.com/org/repo/issues/1", status: "In Progress" },
    { url: "https://github.com/org/repo/issues/2", status: "Done" },
  ];
  const calls = [];
  const runGh = async (args) => { calls.push(args); return ""; };

  // Default (allowClosingStatuses=true): Done se escribe.
  const t1 = await syncProjectStatuses(state, edits, { runGh });
  assert.equal(t1.updated, 2, "con default ambos edits se aplican");
  assert.equal(t1.skipped, 0);
  assert.ok(calls.some((a) => a.includes("Done")), "con default Done se escribe");

  calls.length = 0;
  // allowClosingStatuses=false: Done se omite (skipped), In Progress sí se escribe.
  const t2 = await syncProjectStatuses(state, edits, { runGh, allowClosingStatuses: false });
  assert.equal(t2.updated, 1, "con allowClosingStatuses=false solo In Progress se aplica");
  assert.equal(t2.skipped, 1, "Done se cuenta como skipped");
  assert.ok(!calls.some((a) => a.includes("Done")), "Done no se pasa a gh");
  assert.ok(calls.some((a) => a.includes("In Progress")), "In Progress sí se pasa a gh");
});

// ── e2e: sf pr persiste los campos reales del PR ──
test("#266 sf pr persiste el PR real con number, url, head y status open", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-266-pr-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const repo = join(tempDir, "repo");
  await mkdir(repo);
  const run = (...args) =>
    execFileAsync(process.execPath, [runnerPath, ...args], {
      env: ghEnv(tempDir, { SF_TEST_FAKE_GH_PR_HEAD: "task/issue-266-demo" }),
    });

  await run("init", repo, "--repo", "org/repo", "--rounds", "1");
  await run("start", repo);
  const impl = await driveToImplementTask(run, repo);

  const out = JSON.parse((await run("pr", repo, impl.id, "https://github.com/org/repo/pull/266")).stdout);
  assert.equal(out.ok, true);
  assert.equal(out.pr.number, 266);
  assert.equal(out.pr.head, "task/issue-266-demo", "head se consulta a gh en el registro");
  assert.equal(out.pr.status, "open", "status open por defecto cuando gh no da señal terminal");

  const st = await loadState(repo);
  assert.equal(st.prs.length, 1);
  assert.equal(st.prs[0].number, 266);
  assert.equal(st.prs[0].url, "https://github.com/org/repo/pull/266");
  assert.equal(st.prs[0].head, "task/issue-266-demo", "head persistido en state.prs");
  assert.equal(st.prs[0].status, "open");
  assert.equal(st.prs[0].round, 1);
  assert.equal(st.prs[0].task_id, impl.id);
});

// ── e2e: merge simulado → status merged, sin feedback, la fase avanza a review ──
test("#266 merge simulado: status merged, el PR no cuenta como pendiente y la fase avanza a review", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-266-merge-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const repo = join(tempDir, "repo");
  await mkdir(repo);
  const run = (...args) =>
    execFileAsync(process.execPath, [runnerPath, ...args], { env: ghEnv(tempDir) });

  await run("init", repo, "--repo", "org/repo", "--rounds", "1");
  await run("start", repo);
  const impl = await driveToImplementTask(run, repo);

  // Registrar el PR como abierto y completar la tarea de implement.
  await run("pr", repo, impl.id, "https://github.com/org/repo/pull/42");
  await run("complete", repo, impl.id, "--force");

  // Simular que el PR fue mergeado y ejecutar next (la sincronización corre en next).
  const nextOut = JSON.parse((await execFileAsync(process.execPath, [runnerPath, "next", repo], {
    env: ghEnv(tempDir, {
      SF_TEST_FAKE_GH_PR_STATE: "MERGED",
      SF_TEST_FAKE_GH_PR_MERGED_AT: "2026-12-05T12:00:00Z",
    }),
  })).stdout);

  const st = await loadState(repo);
  assert.equal(st.prs[0].status, "merged", "status sincronizado a merged vía gh pr view");
  assert.ok(st.prs[0].status_synced_at, "status_synced_at queda registrado");
  assert.equal(nextOut.phase, "review", "un PR merged no es pendiente: la fase avanza a review");
  assert.ok(
    !(nextOut.tasks || []).some((task) => /Feedback PR #42/.test(task.title)),
    "no se emite work order de feedback para un PR merged",
  );
});

// ── e2e: un PR closed también se excluye del trabajo pendiente ──
test("#266 PR closed se persiste como closed y no genera feedback", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-266-closed-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const repo = join(tempDir, "repo");
  await mkdir(repo);
  const run = (...args) =>
    execFileAsync(process.execPath, [runnerPath, ...args], {
      env: ghEnv(tempDir, { SF_TEST_FAKE_GH_PR_STATE: "CLOSED" }),
    });

  await run("init", repo, "--repo", "org/repo", "--rounds", "1");
  await run("start", repo);
  const impl = await driveToImplementTask(run, repo);

  // gh ya informa CLOSED en el registro: el PR entra como closed.
  await run("pr", repo, impl.id, "https://github.com/org/repo/pull/43");
  const st0 = await loadState(repo);
  assert.equal(st0.prs[0].status, "closed", "status closed persistido al registrar");

  await run("complete", repo, impl.id, "--force");
  const nextOut = JSON.parse((await run("next", repo)).stdout);
  assert.equal(nextOut.phase, "review", "un PR closed no es pendiente: avanza a review");
  assert.ok(
    !(nextOut.tasks || []).some((task) => /Feedback PR #43/.test(task.title)),
    "no se emite feedback para un PR closed",
  );
});

// ── dry-run purity: next --dry-run no sincroniza PRs ni muta state.prs ──
test("#266 next --dry-run no sincroniza PRs ni escribe gh ni muta state.prs", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-266-dry-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const repo = join(tempDir, "repo");
  await mkdir(repo);
  const run = (...args) =>
    execFileAsync(process.execPath, [runnerPath, ...args], { env: ghEnv(tempDir) });

  await run("init", repo, "--repo", "org/repo", "--rounds", "1");
  await run("start", repo);
  const impl = await driveToImplementTask(run, repo);
  await run("pr", repo, impl.id, "https://github.com/org/repo/pull/44");
  await run("complete", repo, impl.id, "--force");

  const before = await loadState(repo);
  const beforeStatus = before.prs[0].status;
  const beforeCalls = await ghCallCount(join(tempDir, "gh-calls.log"));

  // Dry-run con gh diciendo MERGED: la sincronización está desactivada en dry-run.
  await execFileAsync(process.execPath, [runnerPath, "next", repo, "--dry-run"], {
    env: ghEnv(tempDir, { SF_TEST_FAKE_GH_PR_STATE: "MERGED" }),
  });

  const after = await loadState(repo);
  assert.equal(after.prs[0].status, beforeStatus, "dry-run no cambia el status del PR");
  assert.equal(after.prs[0].status_synced_at, undefined, "dry-run no agrega status_synced_at");
  const afterCalls = await ghCallCount(join(tempDir, "gh-calls.log"));
  assert.equal(afterCalls, beforeCalls, "dry-run no invoca gh (ni pr view)");
});