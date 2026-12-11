// Tests del gate de closing keyword (issue #337): garantizan que
// tools/check-pr-close-keyword.mjs es un gate REAL y fail-closed:
//   - un body con keyword en inglés (Closes|Fixes|Resolves #N) pasa,
//   - un body sin keyword en rama task/issue-* falla (exit != 0),
//   - una keyword en español NO debe pasar (GitHub no la reconoce),
//   - un PR fuera de task/issue-* queda EXENTO (exit 0) para no bloquear
//     hotfixes ni PRs de otras sesiones.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { checkPrBody, hasCloseKeyword, isFactoryBranch } from "../check-pr-close-keyword.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..");
const script = join(repoRoot, "tools", "check-pr-close-keyword.mjs");

// Ejecuta el CLI y devuelve { code, stdout, stderr }.
function runCli(args, cwd) {
  return new Promise((res, rej) => {
    const p = spawn(process.execPath, [script, ...args], { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d) => { stdout += d; });
    p.stderr.on("data", (d) => { stderr += d; });
    p.on("error", rej);
    p.on("close", (code) => res({ code, stdout, stderr }));
  });
}

test("hasCloseKeyword: keywords inglesas con número pasan", () => {
  for (const body of [
    "Resumen del cambio. Closes #123",
    "Fixes #5 y también Resolves #9",
    "cierra con closes #42 en minúsculas",
    "Closes #1",
  ]) {
    assert.equal(hasCloseKeyword(body), true, body);
  }
});

test("hasCloseKeyword: body sin keyword falla", () => {
  for (const body of ["", "Resumen sin referencias", "Closes el issue", "Issue #123"]) {
    assert.equal(hasCloseKeyword(body), false, body);
  }
});

test("hasCloseKeyword: keywords en español NO cuentan (GitHub no las reconoce)", () => {
  for (const body of ["Cierra #131", "Resuelve #7", "Corrige #3", "cierra el issue #2"]) {
    assert.equal(hasCloseKeyword(body), false, body);
  }
});

test("isFactoryBranch: solo ramas task/issue-*", () => {
  assert.equal(isFactoryBranch("task/issue-337"), true);
  assert.equal(isFactoryBranch("task/issue-999-foo"), true);
  assert.equal(isFactoryBranch("main"), false);
  assert.equal(isFactoryBranch("task/hotfix-1"), false);
  assert.equal(isFactoryBranch(undefined), false);
});

test("checkPrBody: rama de fábrica sin keyword produce error; con keyword no", () => {
  assert.equal(checkPrBody("Sin referencia", "task/issue-337").length, 1);
  assert.deepEqual(checkPrBody("Closes #337", "task/issue-337"), []);
  assert.deepEqual(checkPrBody("Sin referencia", "main"), []);
});

test("CLI: rama task/issue-* con keyword inglesa sale 0", async () => {
  const root = await mkdtemp(join(tmpdir(), "sf-closekw-"));
  try {
    const bodyFile = join(root, "body.txt");
    await writeFile(bodyFile, "Closes #337", "utf8");
    const { code } = await runCli(["--head", "task/issue-337", "--body-file", bodyFile], root);
    assert.equal(code, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("CLI: rama task/issue-* sin keyword sale 1 con mensaje claro (fail-fast)", async () => {
  const root = await mkdtemp(join(tmpdir(), "sf-closekw-"));
  try {
    const bodyFile = join(root, "body.txt");
    await writeFile(bodyFile, "Cierra #337", "utf8");
    const { code, stderr } = await runCli(["--head", "task/issue-337", "--body-file", bodyFile], root);
    assert.equal(code, 1, `se esperaba exit 1, obtenido ${code}`);
    assert.match(stderr, /closing keyword/i);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("CLI: PR fuera de task/issue-* queda exento (exit 0)", async () => {
  const root = await mkdtemp(join(tmpdir(), "sf-closekw-"));
  try {
    const bodyFile = join(root, "body.txt");
    await writeFile(bodyFile, "Sin ninguna keyword", "utf8");
    const { code, stdout } = await runCli(["--head", "task/hotfix-1", "--body-file", bodyFile], root);
    assert.equal(code, 0);
    assert.match(stdout, /EXENTO/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("CLI: modo --pr-json (salida de gh pr view) funciona en ambos sentidos", async () => {
  const root = await mkdtemp(join(tmpdir(), "sf-closekw-"));
  try {
    const good = join(root, "pr-good.json");
    await writeFile(good, JSON.stringify({ body: "Fixes #337", headRefName: "task/issue-337" }), "utf8");
    assert.equal((await runCli(["--pr-json", good], root)).code, 0);

    const bad = join(root, "pr-bad.json");
    await writeFile(bad, JSON.stringify({ body: "Resuelve #337", headRefName: "task/issue-337" }), "utf8");
    assert.equal((await runCli(["--pr-json", bad], root)).code, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("CLI: argumentos insuficientes fallan (fail-closed, nunca falso positivo)", async () => {
  const root = await mkdtemp(join(tmpdir(), "sf-closekw-"));
  try {
    const { code, stderr } = await runCli([], root);
    assert.equal(code, 1);
    assert.match(stderr, /Uso:/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("CLI: --pr-json sin headRefName falla en vez de declararse EXENTO (fail-closed)", async () => {
  const root = await mkdtemp(join(tmpdir(), "sf-closekw-"));
  try {
    const noHead = join(root, "pr-no-head.json");
    await writeFile(noHead, JSON.stringify({ body: "Resuelve #337" }), "utf8");
    const { code, stderr } = await runCli(["--pr-json", noHead], root);
    assert.equal(code, 1, `se esperaba exit 1, obtenido ${code}`);
    assert.match(stderr, /headRefName/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});