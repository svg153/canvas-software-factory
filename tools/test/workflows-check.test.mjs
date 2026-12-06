// Tests del gate de parseo de workflows YAML (issue #262): garantizan que
// tools/check-workflows.mjs es un gate REAL y fail-fast de CI:
//   - sale 0 cuando todos los .github/workflows/*.yml parsean con js-yaml,
//   - sale != 0 cuando algún workflow tiene indentación rota (la regresión de
//     #262: un paso indentado con 12 espacios hace que GitHub omita el
//     workflow entero en silencio),
//   - sale != 0 cuando no hay workflows que comprobar (fail-closed).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { checkWorkflowsYaml } from "../check-workflows.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..");
const script = join(repoRoot, "tools", "check-workflows.mjs");

// Fixture mínimo con el defecto de #262: un paso de `steps:` indentado con 12
// espacios en lugar de 6, que produce YAML mal formado (js-yaml lo rechaza).
const BROKEN_YML = [
  "name: Broken",
  "on: push",
  "jobs:",
  "  test:",
  "    runs-on: ubuntu-latest",
  "    steps:",
  "      - uses: actions/checkout@v4",
  "            - name: Badly indented step (12 spaces)",
  "              run: echo hi",
  "",
].join("\n");

const GOOD_YML = [
  "name: Good",
  "on: push",
  "jobs:",
  "  test:",
  "    runs-on: ubuntu-latest",
  "    steps:",
  "      - uses: actions/checkout@v4",
  "",
].join("\n");

async function workflowFixture(contents) {
  const root = await mkdtemp(join(tmpdir(), "sf-workflows-"));
  await mkdir(join(root, ".github", "workflows"), { recursive: true });
  await writeFile(join(root, ".github", "workflows", "broken.yml"), contents);
  return root;
}

// Ejecuta el CLI del gate sobre un directorio y devuelve su código de salida.
function runCli(root) {
  return new Promise((res, rej) => {
    const p = spawn(process.execPath, [script, root], { stdio: "ignore" });
    p.on("error", rej);
    p.on("close", (code) => res(code));
  });
}

test("checkWorkflowsYaml: workflows con indentación rota fallan (regresión #262)", async () => {
  const root = await workflowFixture(BROKEN_YML);
  try {
    const errors = await checkWorkflowsYaml(root);
    assert.ok(errors.length, "se esperaba al menos un error de parseo");
    assert.ok(/broken\.yml/.test(errors.join("\n")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("checkWorkflowsYaml: workflows válidos no producen errores", async () => {
  const root = await workflowFixture(GOOD_YML);
  try {
    assert.deepEqual(await checkWorkflowsYaml(root), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("checkWorkflowsYaml: los workflows del repo real parsean (regresión)", async () => {
  assert.deepEqual(await checkWorkflowsYaml(repoRoot), []);
});

test("checkWorkflowsYaml: sin workflows que comprobar falla (fail-closed)", async () => {
  const root = await mkdtemp(join(tmpdir(), "sf-noworkflows-"));
  try {
    const errors = await checkWorkflowsYaml(root);
    assert.ok(
      errors.some((e) => /fail-closed/.test(e)),
      errors.join("\n"),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("CLI: sale 0 con workflows válidos (gate verde)", async () => {
  const root = await workflowFixture(GOOD_YML);
  try {
    assert.equal(await runCli(root), 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("CLI: sale != 0 con indentación rota (fail-fast)", async () => {
  const root = await workflowFixture(BROKEN_YML);
  try {
    const code = await runCli(root);
    assert.equal(code, 1, `se esperaba exit 1, obtenido ${code}`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
