// #324: validación del mapeo task↔issue↔PR en la generación de work orders /
// registro de PRs. Cubre el helper puro (lib/mapping.mjs) y el comportamiento e2e de
// `sf pr` (warning en mismatch, silencio en mapeo correcto) y la propagación del aviso
// al work order de feedback.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import test from "node:test";

import {
  extractClosingIssueNumbers,
  taskIssueNumber,
  validateTaskPrMapping,
} from "../lib/mapping.mjs";
import { feedbackPrompt } from "../lib/prompts.mjs";
import { loadState, newTask, saveState } from "../lib/state.mjs";

const execFileAsync = promisify(execFile);
const runnerPath = resolve(dirname(fileURLToPath(import.meta.url)), "..", "sf.mjs");
const prBodyPreload = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "test-support",
  "fake-gh-pr-body.mjs",
);

function envWithBody(tempDir, body) {
  return {
    ...process.env,
    NODE_OPTIONS: `--import=${pathToFileURL(prBodyPreload).href}`,
    SF_TEST_FAKE_GH_PR_BODY: body,
  };
}

// ── Helper puro: extracción de "Closes #N" ───────────────────────────────────
test("#324 extractClosingIssueNumbers detecta keywords de cierre", () => {
  assert.deepEqual(extractClosingIssueNumbers("Arreglo menor.\n\nCloses #308"), [308]);
  assert.deepEqual(extractClosingIssueNumbers("Fixes #12 and #13"), [12, 13]);
  assert.deepEqual(extractClosingIssueNumbers("Closes: #5, #6"), [5, 6]);
  assert.deepEqual(
    extractClosingIssueNumbers("Resolves https://github.com/org/repo/issues/77"),
    [77],
  );
  assert.deepEqual(extractClosingIssueNumbers("Sin keywords, solo #99 suelto"), []);
  assert.deepEqual(extractClosingIssueNumbers(""), []);
  assert.deepEqual(extractClosingIssueNumbers(null), []);
  // Deduplica y ordena.
  assert.deepEqual(extractClosingIssueNumbers("Closes #306. Related #306"), [306]);
});

test("#324 taskIssueNumber lee la issue de la tarea (meta/raíz/título)", () => {
  assert.equal(taskIssueNumber({ issue: { number: 306 } }), 306);
  assert.equal(taskIssueNumber({ meta: { issue: { number: "308" } } }), 308);
  assert.equal(taskIssueNumber({ title: "Implementar #275 algo" }), 275);
  assert.equal(taskIssueNumber({ title: "Auditoría del repo" }), null);
});

test("#324 validateTaskPrMapping marca mismatch sin cambiar el resultado cuando hay duda", () => {
  const task = { issue: { number: 306 }, title: "Implementar #306 X" };
  // Correcto: el PR cierra la issue declarada.
  const ok = validateTaskPrMapping(task, "Closes #306");
  assert.equal(ok.ok, true);
  assert.equal(ok.warning, null);
  assert.deepEqual(ok.closes, [306]);
  // Mismatch: bug del round 15 (tarea declaraba #306, el PR cerraba #308).
  const bad = validateTaskPrMapping(task, "Closes #308");
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.closes, [308]);
  assert.match(bad.warning, /#306/);
  assert.match(bad.warning, /#308/);
  // Sin datos suficientes (body sin keyword) -> no se afirma un mismatch.
  assert.equal(validateTaskPrMapping(task, "solo texto").ok, true);
  assert.equal(validateTaskPrMapping({ title: "sin numero" }, "Closes #5").ok, true);
});

// ── #371: filtro por repo y referencias cualificadas owner/repo#N ───────────
const OWN = "svg153/canvas-software-factory";

test("#371 detecta referencias cualificadas del repo propio", () => {
  // Antes fallaba: 'Closes owner/repo#123' producía closes=[].
  assert.deepEqual(extractClosingIssueNumbers(`Closes ${OWN}#123`, OWN), [123]);
  // Mezcla de forma corta y cualificada del mismo repo.
  assert.deepEqual(extractClosingIssueNumbers(`Closes #12 and ${OWN}#13`, OWN), [12, 13]);
  // La comparación de repo es insensible a mayúsculas (GitHub lo es).
  assert.deepEqual(extractClosingIssueNumbers("Fixes SVG153/Canvas-Software-Factory#9", OWN), [9]);
});

test("#371 ignora referencias a otros repos cuando el repo está configurado", () => {
  // Cita una issue/PR de un tercero: no debe contar (evita avisos falsos).
  assert.deepEqual(extractClosingIssueNumbers("Closes other/repo#123", OWN), []);
  assert.deepEqual(extractClosingIssueNumbers("Closes https://github.com/o/r/issues/77", OWN), []);
  // El mapeo del repo propio no se ve afectado por las referencias ajenas.
  assert.deepEqual(extractClosingIssueNumbers(`Closes #5 and other/repo#9`, OWN), [5]);
  // URL del repo propio sí cuenta.
  assert.deepEqual(
    extractClosingIssueNumbers(`Resolves https://github.com/${OWN}/issues/77`, OWN),
    [77],
  );
});

test("#371 sin repo configurado conserva el comportamiento histórico", () => {
  // repo ausente/null o inválido: todas las formas cuentan (no regresión de #324).
  assert.deepEqual(extractClosingIssueNumbers("Closes owner/repo#123"), [123]);
  assert.deepEqual(extractClosingIssueNumbers("Closes owner/repo#123", null), [123]);
  assert.deepEqual(
    extractClosingIssueNumbers("Resolves https://github.com/org/repo/issues/77", ""),
    [77],
  );
});

test("#371 validateTaskPrMapping acota el cierre al repo configurado", () => {
  const task = { issue: { number: 306 }, title: "Implementar #306 X" };
  // La issue citada es de otro repo: no hay closes propios -> no se afirma mismatch.
  const foreign = validateTaskPrMapping(task, "Closes other/repo#306", OWN);
  assert.equal(foreign.ok, true);
  assert.deepEqual(foreign.closes, []);
  // Referencia cualificada del repo propio que no coincide con la tarea -> mismatch.
  const bad = validateTaskPrMapping(task, `Closes ${OWN}#308`, OWN);
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.closes, [308]);
});

// ── El work order de feedback propaga el aviso ──────────────────────────────
test("#324 feedbackPrompt incluye el aviso de mapeo solo cuando pr.mapping_warning existe", () => {
  const state = { repo_path: "/repo", repo: "org/repo", round: 1 };
  const task = {
    id: "r1-implement-01",
    round: 1,
    result_file: "/repo/results/x.md",
    source_task: "r1-implement-00",
  };
  const clean = feedbackPrompt(state, task, { number: 42, url: "u" });
  assert.doesNotMatch(clean, /mapeo task↔issue/, "sin mismatch no debe aparecer el aviso");
  const warned = feedbackPrompt(state, task, {
    number: 42,
    url: "u",
    mapping_warning:
      "Mapeo task↔issue inconsistente: la tarea declara #306 pero el PR cierra #308.",
  });
  assert.match(warned, /mapeo task↔issue/i, "el aviso queda visible en el work order de feedback");
  assert.match(warned, /closingIssuesReferences/, "indica cómo confirmar la issue real");
});

// ── e2e: sf pr registra, valida y avisa ─────────────────────────────────────
async function setupImplementTask(t) {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-324-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const repo = join(tempDir, "repo");
  await mkdir(repo);
  await execFileAsync(
    process.execPath,
    [runnerPath, "init", repo, "--repo", "org/repo", "--rounds", "1"],
    {
      env: envWithBody(tempDir, ""),
    },
  );
  const state = await loadState(repo);
  state.status = "running";
  state.phase = "implement";
  state.round = 1;
  const impl = newTask(state, "implement", "Implementar #306 Demo");
  impl.issue = { number: 306, title: "Demo" };
  impl.status = "awaiting_agent";
  await saveState(repo, state);
  return { repo, tempDir, impl };
}

test("#324 sf pr: mapeo correcto NO produce warning ni notice (regresión anti-falso-positivo)", async (t) => {
  const { repo, tempDir, impl } = await setupImplementTask(t);
  const run = (...args) =>
    execFileAsync(process.execPath, [runnerPath, ...args], {
      env: envWithBody(tempDir, "Implementa X\n\nCloses #306"),
    });

  const out = JSON.parse(
    (await run("pr", repo, impl.id, "https://github.com/org/repo/pull/314")).stdout,
  );
  assert.equal(out.ok, true);
  assert.equal(out.notice, undefined, "mapeo correcto: sin notice");
  const st = await loadState(repo);
  assert.equal(st.prs[0].mapping_warning, undefined, "no se persiste warning en mapeo correcto");
  assert.deepEqual(st.prs[0].closes, [306], "registra los closes detectados");
  const events = await readFile(join(repo, ".software-factory", "events.log"), "utf8");
  assert.doesNotMatch(
    events,
    /mapeo task↔issue inconsistente/,
    "no se loguea aviso en mapeo correcto",
  );
});

test("#324 sf pr: mismatch (tarea #306 vs PR cierra #308) loguea warning y lo expone", async (t) => {
  const { repo, tempDir, impl } = await setupImplementTask(t);
  const run = (...args) =>
    execFileAsync(process.execPath, [runnerPath, ...args], {
      env: envWithBody(tempDir, "Arreglo\n\nCloses #308"),
    });

  const out = JSON.parse(
    (await run("pr", repo, impl.id, "https://github.com/org/repo/pull/314")).stdout,
  );
  assert.equal(out.ok, true, "el registro no se bloquea, solo se avisa");
  assert.ok(out.notice, "debe exponerse un notice con el mismatch");
  assert.match(out.notice, /#306/);
  assert.match(out.notice, /#308/);

  const st = await loadState(repo);
  assert.deepEqual(st.prs[0].closes, [308], "queda registrado el issue que el PR cierra realmente");
  assert.match(st.prs[0].mapping_warning, /inconsistente/, "warning persistido en el PR");

  const events = await readFile(join(repo, ".software-factory", "events.log"), "utf8");
  assert.match(
    events,
    /AVISO: mapeo task↔issue inconsistente en PR #314/,
    "el mismatch queda en events.log",
  );

  // El work order de feedback generado a partir de este PR arrastra el aviso.
  await run("complete", repo, impl.id, "--force");
  const next = JSON.parse((await run("next", repo)).stdout);
  const fb = (next.tasks || []).find((x) => /Feedback PR #314/.test(x.title));
  assert.ok(fb, "se emite el work order de feedback del PR");
  const stFb = await loadState(repo);
  const order = await readFile(stFb.tasks.find((x) => x.id === fb.id).prompt_file, "utf8");
  assert.match(
    order,
    /mapeo task↔issue/i,
    "el work order de feedback muestra el aviso del mismatch",
  );
});

test("#324 sf pr: sin body de PR utilizable no se inventa un mismatch (best-effort)", async (t) => {
  const { repo, tempDir, impl } = await setupImplementTask(t);
  // envWithBody(tempDir, "") => pr view devuelve {"body": ""} => sin closes => ok.
  const run = (...args) =>
    execFileAsync(process.execPath, [runnerPath, ...args], { env: envWithBody(tempDir, "") });
  const out = JSON.parse(
    (await run("pr", repo, impl.id, "https://github.com/org/repo/pull/500")).stdout,
  );
  assert.equal(out.notice, undefined, "body vacío: no se afirma un mismatch");
  const st = await loadState(repo);
  assert.equal(st.prs[0].mapping_warning, undefined);
});
