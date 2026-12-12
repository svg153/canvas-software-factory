// Self-test del secret scanning gate (#338): demuestra de forma
// determinista (sin red) que una línea añadida con un secreto fake hace
// FALLAR el check y que un diff limpio pasa. Mismo patrón que
// audit-deps.test.mjs: fixtures inyectados, CLI verificado por exit code.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { evaluateDiff, addedLinesFromDiff, isAllowedFile } from "../check-secrets-diff.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const tool = path.resolve(__dirname, "..", "check-secrets-diff.mjs");
const fixturePath = (name) => path.join(__dirname, "fixtures", name);
const leakFixture = readFileSync(fixturePath("secrets-diff-leak.diff"), "utf8");
const cleanFixture = readFileSync(fixturePath("secrets-diff-clean.diff"), "utf8");

test("detecta secretos fake en líneas añadidas (sin falsos negativos)", () => {
  const result = evaluateDiff(leakFixture);
  assert.equal(result.ok, false);
  // 3 secretos en el fixture: ghp_ PAT, AKIA y DSN con credencial.
  assert.equal(result.findings.length, 3);
  assert.deepEqual(
    result.findings.map((f) => `${f.file}:${f.line}`),
    ["tools/demo/leak.mjs:1", "tools/demo/leak.mjs:2", "tools/demo/leak.mjs:3"],
  );
});

test("un diff limpio pasa (sin falsos positivos)", () => {
  const result = evaluateDiff(cleanFixture);
  assert.equal(result.ok, true);
  assert.deepEqual(result.findings, []);
});

test("parsea solo líneas añadidas con archivo y número de línea", () => {
  const lines = addedLinesFromDiff(leakFixture);
  assert.equal(lines.length, 3);
  assert.equal(lines[0].text.startsWith("export const TOKEN"), true);
  // Header "+++" nunca se devuelve como línea añadida.
  assert.equal(
    lines.some((l) => l.text.startsWith("++")),
    false,
  );
});

test("los fixtures bajo tools/test/ quedan exentos (secretos fakes del repo)", () => {
  assert.equal(isAllowedFile("tools/test/fixtures/x.diff"), true);
  assert.equal(isAllowedFile("tools/demo/leak.mjs"), false);
  const diff = [
    "diff --git a/tools/test/fixtures/fake.diff b/tools/test/fixtures/fake.diff",
    "--- /dev/null",
    "+++ b/tools/test/fixtures/fake.diff",
    "@@ -0,0 +1 @@",
    '+export const FAKE = "ghp_AAAAABBBBBCCCCCDDDDDSEEEEXXXXXYYYYYYYY";',
  ].join("\n");
  const result = evaluateDiff(diff);
  assert.equal(result.ok, true);
  assert.deepEqual(result.findings, []);
});

test("CLI: fixture con secreto sale 1 con mensaje accionable; limpio sale 0", () => {
  const bad = spawnSync(
    process.execPath,
    [tool, "--diff-file", fixturePath("secrets-diff-leak.diff")],
    { encoding: "utf8" },
  );
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /FAIL/);
  assert.match(bad.stderr, /tools\/demo\/leak\.mjs:1/);

  const good = spawnSync(
    process.execPath,
    [tool, "--diff-file", fixturePath("secrets-diff-clean.diff")],
    { encoding: "utf8" },
  );
  assert.equal(good.status, 0);
  assert.match(good.stdout, /PASS/);
});

test("CLI: fail-closed sin --diff-file (exit 2, no aprueba en silencio)", () => {
  const res = spawnSync(process.execPath, [tool], { encoding: "utf8" });
  assert.equal(res.status, 2);
  assert.match(res.stderr, /ERROR/);
});
