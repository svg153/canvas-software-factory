// Tests para #370: `sf sync-deps <repo>` republish los depends_on de state.issues como
// blocked_by nativo (issues importadas/manualmente/adoptadas sin relaciones nativas).
// gh simulado (fake-gh-preload) + fixture mutable de la REST de dependencies
// (SF_TEST_FAKE_GH_DEPS): ningún test toca la red ni el gh real de la máquina.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { promisify } from "node:util";

import { loadState, saveState } from "../lib/state.mjs";

const execFileAsync = promisify(execFile);
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../../");
const extensionDir = join(repoRoot, "com.github.copilot", "extensions", "software-factory");
const runnerPath = join(extensionDir, "runner", "sf.mjs");
const fakeGhPreload = join(extensionDir, "runner", "test-support", "fake-gh-preload.mjs");

const RM_OPTS = { recursive: true, force: true, maxRetries: 4, retryDelay: 150 };

// Fixture: repo con la fabrica inicializada + issues "importadas" con depends_on pero
// SIN aristas blocked_by nativas (fixture deps con edges vacío).
async function fixture(t, { issues, depsExtra = {} } = {}) {
  const base = await mkdtemp(join(tmpdir(), "sf-370-"));
  t.after(() => rm(base, RM_OPTS));
  const repo = join(base, "repo");
  await mkdir(repo);
  const depsFile = join(base, "fake-deps.json");
  const deps = {
    issues: {
      11: { id: 1011 },
      12: { id: 1012 },
      13: { id: 1013 },
      14: { id: 1014 },
      21: { id: 1021 },
      22: { id: 1022 },
      31: { id: 1031 },
    },
    edges: {},
    ...depsExtra,
  };
  await writeFile(depsFile, JSON.stringify(deps));
  const cli = (...args) =>
    execFileAsync(process.execPath, [runnerPath, ...args], {
      windowsHide: true,
      env: {
        ...process.env,
        NODE_OPTIONS: `--import=${pathToFileURL(fakeGhPreload).href}`,
        SF_TEST_FAKE_GH_DEPS: depsFile,
      },
    });
  await cli("init", repo, "--repo", "org/repo");
  if (issues) {
    const state = await loadState(repo);
    state.issues = issues;
    await saveState(repo, state);
  }
  const readDeps = async () => JSON.parse(await readFile(depsFile, "utf8"));
  return { base, repo, depsFile, cli, readDeps };
}

test("sync-deps publica blocked_by de issues importadas y actualiza dep_state/wave", async (t) => {
  const { repo, cli, readDeps } = await fixture(t, {
    issues: [
      { number: 11 },
      { number: 12, depends_on: [11] },
      { number: 13, depends_on: [999] }, // 999 no existe en el repo: arista externa
      { number: 14, depends_on: [13] },
    ],
  });
  const out = JSON.parse((await cli("sync-deps", repo)).stdout);
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(out.legacy, false);
  assert.equal(out.tally.linked, 2, JSON.stringify(out.tally));
  assert.equal(out.tally.external, 1, JSON.stringify(out.tally));
  assert.equal(out.tally.errors, 0, JSON.stringify(out.tally));
  // Las aristas quedaron publicadas en la simulación de GitHub (issue_id interno).
  const deps = await readDeps();
  assert.deepEqual(deps.edges["12"], [1011]);
  assert.deepEqual(deps.edges["14"], [1013]);
  assert.equal(deps.edges["13"], undefined, "la arista 13→999 no se publica (999 no resuelve)");
  // state.issues refleja la DAG nativa leída (dep_state + wave por topología).
  const state = await loadState(repo);
  const byNumber = Object.fromEntries(state.issues.map((i) => [Number(i.number), i]));
  assert.equal(byNumber[11].wave, 0);
  assert.equal(byNumber[12].wave, 1);
  assert.ok(
    Object.prototype.hasOwnProperty.call(byNumber[12].dep_state, "11"),
    `dep_state de #12 debe registrar su dependencia nativa: ${JSON.stringify(byNumber[12].dep_state)}`,
  );
  assert.deepEqual([...byNumber[12].depends_on], [11]);
});

test("sync-deps es idempotente: la segunda ejecución no vuelve a enlazar (linked=0)", async (t) => {
  const { repo, cli, readDeps } = await fixture(t, {
    issues: [{ number: 11 }, { number: 12, depends_on: [11] }, { number: 14, depends_on: [13] }],
  });
  const first = JSON.parse((await cli("sync-deps", repo)).stdout);
  assert.equal(first.tally.linked, 2, JSON.stringify(first.tally));
  const edgesAfterFirst = (await readDeps()).edges;

  const second = JSON.parse((await cli("sync-deps", repo)).stdout);
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(second.tally.linked, 0, "2a ejecución no debe enlazar nada nuevo");
  assert.equal(second.tally.already, 2, JSON.stringify(second.tally));
  assert.deepEqual((await readDeps()).edges, edgesAfterFirst, "las aristas no se duplican");
});

test("sync-deps degrada a legacy cuando la superficie blocked_by no está soportada", async (t) => {
  const { repo, cli, readDeps } = await fixture(t, {
    depsExtra: { post_unsupported: true },
    issues: [{ number: 12, depends_on: [11] }],
  });
  const out = JSON.parse((await cli("sync-deps", repo)).stdout);
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(out.legacy, true);
  assert.ok(out.tally.unsupported >= 1, JSON.stringify(out.tally));
  assert.deepEqual(
    (await readDeps()).edges,
    {},
    "no se escribe nada en la superficie no soportada",
  );
});

test("sync-deps marca aristas de ciclo como cyclic y no las publica", async (t) => {
  const { repo, cli, readDeps } = await fixture(t, {
    issues: [
      { number: 21, depends_on: [22] },
      { number: 22, depends_on: [21] },
    ],
  });
  const out = JSON.parse((await cli("sync-deps", repo)).stdout);
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(out.tally.cyclic, 2, JSON.stringify(out.tally));
  assert.equal(out.tally.linked, 0);
  assert.deepEqual(out.cyclic, [21, 22]);
  assert.deepEqual((await readDeps()).edges, {}, "un ciclo nunca se escribe en GitHub");
});
