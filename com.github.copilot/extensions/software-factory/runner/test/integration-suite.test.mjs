// Integración suite #246 — workflow real sobre el grafo de dependencias round-4 (#168–#172).
// Autocontenida: fake gh (no GitHub real). Complementa wave-gating.test.mjs con la
// estructura real de 5 issues y casos de borde del grafo (ciclos, externas, dep_state).
//
// DAG round-4 (mirrors "Blocked by (planned)" headers de los issues reales):
//   Wave 0:  #168  (Discover capabilities) — sin dependencias
//   Wave 1:  #169  (Persist epics/phases/tasks) → depends_on: [168]
//   Wave 1:  #170  (Adopt native issue statuses)  → depends_on: [168]
//   Wave 1:  #171  (Protect local checkout)        → depends_on: [168]
//   Wave 2:  #172  (Reconcile native dependency DAG) → depends_on: [168, 169]

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { promisify } from "node:util";

import {
  rebuildGraph,
  claimableIssues,
  blockedIssues,
  depsSatisfied,
  depSatisfied,
  reconcileDependencies,
  cyclicNodes,
  topoOrderStable,
  unclaimedIssues,
  DEP_STATES,
} from "../lib/graph.mjs";
import { PHASES } from "../lib/state.mjs";

const execFileAsync = promisify(execFile);
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../../");
const extensionDir = join(repoRoot, "com.github.copilot", "extensions", "software-factory");
const runnerPath = join(extensionDir, "runner", "sf.mjs");
const fakeGhPreload = join(extensionDir, "runner", "test-support", "fake-gh-preload.mjs");

/* ------------------------------------------------------------------ */
/*  Helpers                                                            */
/* ------------------------------------------------------------------ */

function ghEnv(tempDir) {
  return {
    ...process.env,
    NODE_OPTIONS: `--import=${pathToFileURL(fakeGhPreload).href}`,
    SF_TEST_FAKE_GH_LOG: join(tempDir, "gh-calls.log"),
    SF_TEST_FAKE_GH_COUNTER: join(tempDir, "gh-counter"),
  };
}

/** sf.mjs CLI: `sf.mjs <command> [repo] [args...]` — repo es un argumento posterior al comando. */
function run(tempDir, ...args) {
  return execFileAsync(process.execPath, [runnerPath, ...args], {
    env: ghEnv(tempDir),
  });
}

/* ------------------------------------------------------------------ */
/*  E2E: full workflow over the actual round-4 DAG (5 issues, 3 waves) */
/* ------------------------------------------------------------------ */

test("integration: full workflow discover → review over round-4 DAG (#168–#172)", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-integration-round4-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const repo = join(tempDir, "repo");
  await mkdir(repo);

  // 1) Init + start
    await run(tempDir, "init", repo, "--repo", "org/repo", "--rounds", "1");
    await run(tempDir, "start", repo);

  // 2) Write the round-4 draft (real DAG structure from issues #168–#172)
  const draft = {
    issues: [
      { id: "gf-168", title: "[Graph-first] Discover GitHub capabilities and define compatibility adapter", depends_on: [] },
      { id: "gf-169", title: "[Graph-first] Persist epics/phases/tasks as native sub-issues", depends_on: ["gf-168"] },
      { id: "gf-170", title: "[Graph-first] Adopt native issue statuses and make Projects optional", depends_on: ["gf-168"] },
      { id: "gf-171", title: "[Graph-first] Protect local checkout and serialize delivery with a lightweight local claim", depends_on: ["gf-168"] },
      { id: "gf-172", title: "[Graph-first] Persist and reconcile native blocked-by/blocking dependency DAG", depends_on: ["gf-168", "gf-169"] },
    ],
  };
  await writeFile(join(repo, ".software-factory", "issues-draft.json"), JSON.stringify(draft));

  // 3) Loop through discover → plan → grill → issues → implement
  let out = await run(tempDir, "next", repo).then((r) => JSON.parse(r.stdout));
  let guard = 0;
  while (!(out.phase === "implement" && out.tasks.length > 0) && guard++ < 30) {
    for (const task of out.tasks || []) {
      await run(tempDir, "complete", repo, task.id, "--force");
    }
    out = await run(tempDir, "next", repo).then((r) => JSON.parse(r.stdout));
  }

  // --- Wave 0: SOLO #1 (gf-168) es reclamable ---
  assert.equal(out.phase, "implement");
  assert.equal(out.tasks.length, 1, "wave 0: exactamente 1 issue reclamable (#168)");
  assert.ok(
    out.tasks[0].title.includes("Discover"),
    "wave 0: task title incluye #168 title",
  );
  assert.ok(Array.isArray(out.blocked), "block list presente");
  assert.equal(out.blocked.length, 4, "4 issues bloqueadas (waves 1+2)");
  const wave0Num = out.tasks[0].issue?.number ?? out.tasks[0].meta?.issue?.number;

  // 4) Completar wave 0 → wave 1 se desbloquea (3 issues: #169, #170, #171)
  await run(tempDir, "complete", repo, out.tasks[0].id, "--force");
  out = await run(tempDir, "next", repo).then((r) => JSON.parse(r.stdout));
  assert.equal(out.tasks.length, 3, "wave 1: 3 issues reclamables (gf-169, #170, #171)");
  assert.equal(out.blocked.length, 1, "#172 sigue bloqueada (depende de gf-169)");
  assert.ok(
    out.blocked[0].title.includes("reconcile"),
    "#172 blocked: dependía de gf-169 (wave 1) que no se completó aún",
  );

  // Completar las 3 de wave 1
  for (const task of out.tasks) {
    await run(tempDir, "complete", repo, task.id, "--force");
  }

  // 5) Wave 2: #172 se desbloquea (deps #168 + #169 completadas)
  out = await run(tempDir, "next", repo).then((r) => JSON.parse(r.stdout));
  assert.equal(out.tasks.length, 1, "wave 2: 1 issue reclamable (gf-172)");
  assert.ok(
    out.tasks[0].title.includes("reconcile"),
    "wave 2: task de gf-172",
  );
  assert.ok(!out.blocked?.length || out.blocked.length === 0, "no blocked en wave 2");

  // Completar wave 2 → se avanza a review
  await run(tempDir, "complete", repo, out.tasks[0].id, "--force");

  // La fase implement detecta que no hay más reclamables y avanza a review
  out = await run(tempDir, "next", repo).then((r) => JSON.parse(r.stdout));
  assert.ok(
    out.phase === "review" || (out.phase === "implement" && out.tasks.length === 0),
    "después de completar wave 2: review o transition en progreso",
  );

  if (out.phase === "implement" && out.tasks.length === 0) {
    // Caso: next aún no avanzó porque la fábrica necesita otro loop. Completar review.
    // Esto debería no pasar, pero es un guard contra cambios futuros.
    await run(tempDir, "complete", repo, out.tasks[0]?.id, "--force");
    out = await run(tempDir, "next", repo).then((r) => JSON.parse(r.stdout));
  }

  if (out.phase === "review") {
    assert.ok(out.tasks.length > 0, "review tiene work order");
    await run(tempDir, "complete", repo, out.tasks[0].id, "--force");
  }

  // Verificar estado final: factory done
  out = await run(tempDir, "next", repo).then((r) => JSON.parse(r.stdout));
  assert.equal(out.status, "done", "la fábrica alcanza estado done");
  assert.equal(out.phase, "review", "fase final: review");

  // Verificar grafo persistido en state.json
  const state = JSON.parse(await readFile(join(repo, ".software-factory", "state.json"), "utf8"));
  const waves = state.issues.map((i) => i.wave);
  assert.ok(
    waves.includes(0) && waves.includes(1) && waves.includes(2),
    "state persiste las 3 waves en grafo",
  );
  const wavesSorted = [...new Set(waves)].sort((a, b) => a - b);
  assert.deepEqual(wavesSorted, [0, 1, 2], "waves 0, 1, 2 asignadas correctamente");
});

/* ------------------------------------------------------------------ */
/*  Graph-level integration: waves, gating, unblocking, cycles, ext    */
/* ------------------------------------------------------------------ */

/** Construye un state con las 5 issues #168–#172 (números reales) y el DAG real. */
function buildRound4State() {
  return {
    repo_path: ".",
    repo: "org/repo",
    phase: "implement",
    round: 1,
    issues: [
      { number: 168, title: "Discover GitHub capabilities", depends_on: [] },
      { number: 169, title: "Persist epics/phases/tasks", depends_on: [168] },
      { number: 170, title: "Adopt native issue statuses", depends_on: [168] },
      { number: 171, title: "Protect local checkout", depends_on: [168] },
      { number: 172, title: "Reconcile native dependency DAG", depends_on: [168, 169] },
    ],
    tasks: [],
  };
}

test("integration: rebuildGraph asigna 3 waves al DAG round-4 real", () => {
  const state = buildRound4State();
  const { waves, dropped } = rebuildGraph(state);
  assert.equal(waves, 3, "3 waves: #168 | #169/#170/#171 | #172");
  assert.equal(dropped.length, 0, "DAG acíclico: ninguna arista descartada");
  const byNumber = Object.fromEntries(state.issues.map((i) => [i.number, i.wave]));
  assert.equal(byNumber[168], 0, "wave 0 para #168 (base)");
  assert.equal(byNumber[169], 1, "wave 1 para #169 (depende de #168)");
  assert.equal(byNumber[170], 1, "wave 1 para #170 (depende de #168)");
  assert.equal(byNumber[171], 1, "wave 1 para #171 (depende de #168)");
  assert.equal(byNumber[172], 2, "wave 2 para #172 (depende de #169, que es wave 1)");
});

test("integration: gating inicial — solo wave-0 reclamable, el resto bloqueada", () => {
  const state = buildRound4State();
  rebuildGraph(state);
  assert.deepEqual(claimableIssues(state).map((i) => i.number).sort(), [168]);
  assert.deepEqual(blockedIssues(state).map((i) => i.number).sort(), [169, 170, 171, 172]);
});

test("integration: completar #168 desbloquea wave-1 (gf-169/#170/#171) pero no #172", () => {
  const state = buildRound4State();
  rebuildGraph(state);
  // Simular: tarea implement de #168 completada con éxito.
  state.tasks.push({
    phase: "implement", round: 1, issue: { number: 168 }, status: "done",
  });
  const claimable = claimableIssues(state).map((i) => i.number).sort();
  assert.deepEqual(claimable, [169, 170, 171], "wave-1 se desbloquea al completar #168");
  assert.ok(!claimable.includes(172), "#172 sigue bloqueada");
  assert.ok(blockedIssues(state).some((i) => i.number === 172));
});

test("integration: cascade completo de desbloqueo #168 → wave-1 → #172", () => {
  const state = buildRound4State();
  rebuildGraph(state);
  const markDone = (n) => state.tasks.push({
    phase: "implement", round: 1, issue: { number: n }, status: "done",
  });

  markDone(168);
  assert.deepEqual(claimableIssues(state).map((i) => i.number).sort(), [169, 170, 171]);

  markDone(169);
  // #172 depende de #168 (done) + #169 (done) → ahora reclamable
  assert.ok(
    claimableIssues(state).some((i) => i.number === 172),
    "#172 se desbloquea al completar #169 (dep. restante)",
  );
  // #170/#171 siguen reclamables (sin dependientes); #172 se añade.
  const claimable = claimableIssues(state).map((i) => i.number).sort();
  assert.deepEqual(claimable, [170, 171, 172]);
});

test("integration: ciclos se rompen determinísticamente sin bloqueo", () => {
  const state = {
    repo_path: ".", repo: "org/repo", phase: "implement", round: 1,
    issues: [
      { number: 1, title: "A", depends_on: [3] },
      { number: 2, title: "B", depends_on: [1] },
      { number: 3, title: "C", depends_on: [2] },
    ],
    tasks: [],
  };
  const { waves, dropped } = rebuildGraph(state);
  assert.ok(waves >= 1, "rebuildGraph no se cuelga ante ciclos");
  assert.ok(dropped.some((d) => d.cycle), "se rompe una arista del ciclo");
  assert.equal(
    state.issues.every((i) => Number.isFinite(i.wave)),
    true,
    "todos los nodos obtienen wave tras romper ciclo",
  );
  // cyclicNodes detecta el ciclo en aristas originales
  const edges = new Map([
    [1, new Set([3])],
    [2, new Set([1])],
    [3, new Set([2])],
  ]);
  assert.ok(cyclicNodes(edges).size > 0, "cyclicNodes reporta el ciclo");
});

test("integration: dependencias externas al run no bloquean (invariante #242c)", () => {
  const state = {
    repo_path: ".", repo: "org/repo", phase: "implement", round: 1,
    issues: [
      { number: 10, title: "Local", depends_on: [999] }, // #999 no existe en state.issues
    ],
    tasks: [],
  };
  rebuildGraph(state);
  // depSatisfied: una dep que no está en state.issues = no parte del run = satisfecha
  assert.equal(depSatisfied(state, 999), true, "dep externa fuera del run → satisfecha");
  assert.ok(
    depsSatisfied(state, state.issues[0]),
    "depsSatisfied true para dep externa no confirmable",
  );
  assert.deepEqual(claimableIssues(state).map((i) => i.number), [10]);
});

test("integration: reconcileDependencies propaga dep_state y waves desde el DAG nativo", () => {
  const state = {
    repo_path: ".", repo: "org/repo", phase: "implement", round: 1,
    issues: [
      { number: 168, title: "Base", depends_on: [] },
      { number: 169, title: "Child", depends_on: [168] },
      { number: 170, title: "Sib", depends_on: [168] },
    ],
    tasks: [],
  };
  rebuildGraph(state);
  // DAG nativo: #169 blocked_by #168 (state pending), #170 sin deps nativas.
  const nativeMap = {
    "169": { status: "ok", deps: [{ number: 168, state: "pending" }] },
  };
  reconcileDependencies(state, nativeMap);

  // dep_state propagado desde nativeMap a cada issue
  assert.equal(
    state.issues.find((i) => i.number === 169).dep_state?.[168],
    "pending",
    "dep_state[168]='pending' propagado desde nativeMap",
  );

  // Waves asignadas desde el grafo topológico nativo
  const byNumber = Object.fromEntries(state.issues.map((i) => [i.number, i.wave]));
  assert.equal(byNumber[168], 0, "wave 0: base sin deps");
  assert.equal(byNumber[169], 1, "wave 1: #169 depende de #168");
  assert.equal(byNumber[170], 0, "wave 0: #170 sin deps (no en nativeMap, no participa)");

  // #169 tiene pending → depSatisfied rescata vía depSatisfied(task status = done)
  assert.equal(depsSatisfied(state, state.issues[1]), false, "pending sin task done → bloquea");
  // Con task done: se rescata la satisfacción
  state.tasks.push({ phase: "implement", round: 1, issue: { number: 168 }, status: "done" });
  assert.equal(depsSatisfied(state, state.issues[1]), true, "pending + task done → depsSatisfied true");
});

/* ------------------------------------------------------------------ */
/*  Phase ordering                                                     */
/* ------------------------------------------------------------------ */

test("integration: PHASES en el orden correcto discover→review", () => {
  assert.deepEqual(PHASES, ["discover", "plan", "grill", "issues", "implement", "review"]);
  assert.equal(PHASES.length, 6);
});

test("integration: topoOrderStable devuelve orden determinista para el DAG round-4", () => {
  const state = buildRound4State();
  rebuildGraph(state);
  // topoOrderStable: todos los nodos con dep satisfied primero, luego por wave/number.
  const edges = new Map();
  for (const it of state.issues) {
    edges.set(it.number, new Set(it.depends_on || []));
  }
  const { order } = topoOrderStable(edges);
  const byNum = new Map(state.issues.map((i) => [i.number, i]));
  const positions = order.map((n) => byNum.get(n).number);
  // #168 debe aparecer antes que cualquiera de sus dependientes
  const idx168 = positions.indexOf(168);
  assert.ok(
    idx168 < positions.indexOf(169),
    "#168 antes que #169",
  );
  assert.ok(
    idx168 < positions.indexOf(170),
    "#168 antes que #170",
  );
  assert.ok(
    idx168 < positions.indexOf(171),
    "#168 antes que #171",
  );
  assert.ok(
    idx168 < positions.indexOf(172),
    "#168 antes que #172",
  );
  // #169 antes que #172
  assert.ok(
    positions.indexOf(169) < positions.indexOf(172),
    "#169 antes que #172",
  );
});
