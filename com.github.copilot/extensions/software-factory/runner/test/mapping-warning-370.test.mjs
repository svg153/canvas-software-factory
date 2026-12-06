// #370: cmdPr no debe borrar mapping_warning ante lectura fallida del body.
// Cuando getPrBody devuelve null (gh falló transitoriamente), el warning
// previamente guardado en state.prs[].mapping_warning debe persistir.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import test from "node:test";

import { loadState, newTask, saveState } from "../lib/state.mjs";

const execFileAsync = promisify(execFile);
const runnerPath = resolve(dirname(fileURLToPath(import.meta.url)), "..", "sf.mjs");
const prBodyPreload = resolve(dirname(fileURLToPath(import.meta.url)), "..", "test-support", "fake-gh-pr-body.mjs");

function envWithBody(tempDir, body) {
  return {
    ...process.env,
    NODE_OPTIONS: `--import=${pathToFileURL(prBodyPreload).href}`,
    SF_TEST_FAKE_GH_PR_BODY: body,
  };
}

function envWithFail(tempDir) {
  return {
    ...process.env,
    NODE_OPTIONS: `--import=${pathToFileURL(prBodyPreload).href}`,
    SF_TEST_FAKE_GH_PR_BODY_FAIL: "1",
  };
}

async function setupImplementTask(t) {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-370-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const repo = join(tempDir, "repo");
  await mkdir(repo);
  await execFileAsync(process.execPath, [runnerPath, "init", repo, "--repo", "org/repo", "--rounds", "1"], {
    env: envWithBody(tempDir, ""),
  });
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

// ── Regression: warning persiste tras fallo de getPrBody ─────────────────────

test("#370 sf pr: lectura fallida del body NO borra mapping_warning previo", async (t) => {
  const { repo, tempDir, impl } = await setupImplementTask(t);

  // Paso 1: registrar el PR con un mismatch conocido para que se guarde un warning.
  const runMismatch = (...args) =>
    execFileAsync(process.execPath, [runnerPath, ...args], {
      env: envWithBody(tempDir, "Arreglo\n\nCloses #308"),
    });
  const out1 = JSON.parse((await runMismatch("pr", repo, impl.id, "https://github.com/org/repo/pull/314")).stdout);
  assert.equal(out1.ok, true);
  assert.ok(out1.notice, "el mismatch genera un notice");
  assert.match(out1.notice, /#306/);
  assert.match(out1.notice, /#308/);

  let st = await loadState(repo);
  assert.ok(st.prs[0].mapping_warning, "el warning se persiste tras el mismatch");

  // Paso 2: re-registrar el mismo PR con gh fallando (getPrBody devuelve null).
  // El warning NO debe borrarse: se conserva la senal.
  const runFail = (...args) =>
    execFileAsync(process.execPath, [runnerPath, ...args], {
      env: envWithFail(tempDir),
    });
  const out2 = JSON.parse((await runFail("pr", repo, impl.id, "https://github.com/org/repo/pull/314")).stdout);
  assert.equal(out2.ok, true, "el registro no se bloquea aunque el body sea ilegible");
  assert.equal(out2.notice, undefined, "sin lectura no se afirma mismatch nuevo");

  st = await loadState(repo);
  assert.ok(st.prs[0].mapping_warning, "el warning persiste tras fallo transitorio de gh");
  assert.match(st.prs[0].mapping_warning, /#306/);
  assert.match(st.prs[0].mapping_warning, /#308/);
});

test("#370 sf pr: lectura fallida del body no borra mapping_warning de un mismatch previo (segundo re-registro)", async (t) => {
  const { repo, tempDir, impl } = await setupImplementTask(t);

  // Registrar mismatch.
  const runMismatch = (...args) =>
    execFileAsync(process.execPath, [runnerPath, ...args], {
      env: envWithBody(tempDir, "Fix\n\nCloses #999"),
    });
  await runMismatch("pr", repo, impl.id, "https://github.com/org/repo/pull/400");
  let st = await loadState(repo);
  assert.ok(st.prs[0].mapping_warning);

  // Varios re-registros con gh caído: el warning no desaparece.
  for (let i = 0; i < 3; i++) {
    const runFail = (...args) =>
      execFileAsync(process.execPath, [runnerPath, ...args], {
        env: envWithFail(tempDir),
      });
    await runFail("pr", repo, impl.id, "https://github.com/org/repo/pull/400");
    st = await loadState(repo);
    assert.ok(st.prs[0].mapping_warning, `re-registro ${i + 1}: el warning sigue presente`);
  }
});

test("#370 sf pr: lectura OK posterior sí actualiza el warning (regresión camino feliz)", async (t) => {
  const { repo, tempDir, impl } = await setupImplementTask(t);

  // Paso 1: mismatch → warning guardado.
  const runMismatch = (...args) =>
    execFileAsync(process.execPath, [runnerPath, ...args], {
      env: envWithBody(tempDir, "Closes #308"),
    });
  await runMismatch("pr", repo, impl.id, "https://github.com/org/repo/pull/314");
  let st = await loadState(repo);
  assert.ok(st.prs[0].mapping_warning, "warning inicial presente");

  // Paso 2: re-registrar con gh fallando → warning persiste.
  const runFail = (...args) =>
    execFileAsync(process.execPath, [runnerPath, ...args], {
      env: envWithFail(tempDir),
    });
  await runFail("pr", repo, impl.id, "https://github.com/org/repo/pull/314");
  st = await loadState(repo);
  assert.ok(st.prs[0].mapping_warning, "warning persiste tras fallo");

  // Paso 3: re-registrar con lectura exitosa y mapeo correcto → warning se borra.
  const runOk = (...args) =>
    execFileAsync(process.execPath, [runnerPath, ...args], {
      env: envWithBody(tempDir, "Implementa\n\nCloses #306"),
    });
  await runOk("pr", repo, impl.id, "https://github.com/org/repo/pull/314");
  st = await loadState(repo);
  assert.equal(st.prs[0].mapping_warning, undefined, "mapeo correcto con lectura exitosa: warning eliminado");
});

test("#370 sf pr: primer registro con lectura fallida no crea mapping_warning (no hay senal previa)", async (t) => {
  const { repo, tempDir, impl } = await setupImplementTask(t);

  //gh caído desde el principio: no hay warning que conservar ni que borrar.
  const runFail = (...args) =>
    execFileAsync(process.execPath, [runnerPath, ...args], {
      env: envWithFail(tempDir),
    });
  const out = JSON.parse((await runFail("pr", repo, impl.id, "https://github.com/org/repo/pull/500")).stdout);
  assert.equal(out.ok, true);
  assert.equal(out.notice, undefined, "sin lectura no se afirma mismatch");

  const st = await loadState(repo);
  assert.equal(st.prs[0].mapping_warning, undefined, "sin warning previo: no se inventa uno nuevo");
  assert.equal(st.prs[0].closes, undefined, "sin lectura no se registran closes");
});