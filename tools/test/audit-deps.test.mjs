// Tests del gate de auditoría de dependencias (issue #226).
//
// Demuestran que tools/audit-deps.mjs es un gate REAL y fail-fast:
//   - evaluateAudit() decide según la política --audit-level=high (bloquea
//     high/critical, no bloquea info/low/moderate),
//   - el CLI, alimentado con un FIXTURE que inyecta vulnerabilidades high/critical
//     (via AUDIT_INPUT_FILE, sin red), sale con exit != 0 -> el paso de CI falla.
//
// Así se cumple el criterio "un audit con high vulnerabilidades inyectadas (fixture)
// hace fallar el paso" de forma determinista, sin depender del registry real.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { evaluateAudit, parseArgs } from "../audit-deps.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..");
const script = join(repoRoot, "tools", "audit-deps.mjs");
const fixtures = join(here, "fixtures");

function fixture(name) {
  return join(fixtures, name);
}

function loadFixture(name) {
  return readFileSync(join(fixtures, name), "utf8");
}

// Ejecuta el CLI del gate con un informe inyectado y devuelve su exit code.
function runCli(reportFile, level = "high") {
  const res = spawnSync(process.execPath, [script, "--dir", repoRoot, "--level", level], {
    env: { ...process.env, AUDIT_INPUT_FILE: reportFile },
    encoding: "utf8",
  });
  return res;
}

// ---- evaluateAudit: política sobre informes ----

test("evaluateAudit: informe limpio pasa", () => {
  const r = evaluateAudit(JSON.parse(loadFixture("audit-clean.json")), "high");
  assert.equal(r.ok, true);
  assert.equal(r.offending, 0);
});

test("evaluateAudit: high inyectado falla la politica high", () => {
  const r = evaluateAudit(JSON.parse(loadFixture("audit-high.json")), "high");
  assert.equal(r.ok, false);
  assert.equal(r.counts.high, 1);
  assert.equal(r.offending, 1);
});

test("evaluateAudit: critical inyectado falla la politica high", () => {
  const r = evaluateAudit(JSON.parse(loadFixture("audit-critical.json")), "high");
  assert.equal(r.ok, false);
  assert.equal(r.counts.critical, 1);
});

test("evaluateAudit: solo moderate/low NO bloquea con level=high", () => {
  const r = evaluateAudit(JSON.parse(loadFixture("audit-moderate.json")), "high");
  assert.equal(r.ok, true);
  assert.equal(r.offending, 0);
});

test("evaluateAudit: high NO bloquea cuando el nivel elegido es critical", () => {
  const r = evaluateAudit(JSON.parse(loadFixture("audit-high.json")), "critical");
  assert.equal(r.ok, true, "con level=critical, un high no es offender");
});

test("evaluateAudit: critica si cuenta desde el mapa por paquete (sin metadata)", () => {
  const report = { vulnerabilities: { foo: { severity: "critical" } } };
  const r = evaluateAudit(report, "high");
  assert.equal(r.ok, false);
  assert.equal(r.counts.critical, 1);
});

test("evaluateAudit: informe de error de npm audit es fail-closed", () => {
  const r = evaluateAudit({ error: { code: "ENOTLOCKFILE" } }, "high");
  assert.equal(r.ok, false);
  assert.equal(r.configError, true);
});

// Issue #243: un informe RECONOCIBLE pero vacío (o sin forma evaluable) es
// estado unknown y debe bloquear, no aprobar en silencio (fail-open).

test("evaluateAudit: informe vacío {} es fail-closed (#243)", () => {
  const r = evaluateAudit(JSON.parse(loadFixture("audit-empty.json")), "high");
  assert.equal(r.ok, false);
  assert.equal(r.configError, true);
  assert.equal(r.unknownShape, true);
  assert.equal(r.offending, 0, "no debe fingir hallazgos: es unknown, no 0 vulns");
});

test("evaluateAudit: null / no-objeto es fail-closed (#243)", () => {
  for (const bad of [null, undefined, 42, "no-json"]) {
    const r = evaluateAudit(bad, "high");
    assert.equal(r.ok, false, `esperaba ok=false para ${JSON.stringify(bad)}`);
    assert.equal(r.configError, true);
  }
});

// ---- parseArgs ----

test("parseArgs: valores por defecto y overrides", () => {
  assert.deepEqual(parseArgs([]), { dir: ".", level: "high" });
  assert.deepEqual(parseArgs(["--dir", "x", "--level", "critical"]), {
    dir: "x",
    level: "critical",
  });
  assert.throws(() => parseArgs(["--level", "bogus"]), /no soportado/);
});

// ---- CLI end-to-end con fixtures (la demostración del gate) ----

test("CLI: fixture con high inyectado -> exit != 0 (el paso de CI fallaria)", () => {
  const res = runCli(fixture("audit-high.json"), "high");
  assert.equal(res.status, 1, `stdout=${res.stdout}\nstderr=${res.stderr}`);
  assert.match(res.stderr, /FAIL/);
});

test("CLI: fixture con critical inyectado -> exit != 0", () => {
  const res = runCli(fixture("audit-critical.json"), "high");
  assert.equal(res.status, 1);
});

test("CLI: fixture limpio -> exit 0 (gate verde)", () => {
  const res = runCli(fixture("audit-clean.json"), "high");
  assert.equal(res.status, 0, `stdout=${res.stdout}\nstderr=${res.stderr}`);
  assert.match(res.stdout, /PASS/);
});

test("CLI: fixture solo-moderate -> exit 0 con level=high", () => {
  const res = runCli(fixture("audit-moderate.json"), "high");
  assert.equal(res.status, 0);
});

test("CLI: nivel invalido -> exit 2 (config, no un falso aprobado)", () => {
  const res = runCli(fixture("audit-clean.json"), "medium");
  assert.equal(res.status, 2);
});

test("CLI: fixture vacío {} -> exit 2 (unknown shape, fail-closed, #243)", () => {
  const res = runCli(fixture("audit-empty.json"), "high");
  assert.equal(res.status, 2, `stderr=${res.stderr}`);
  assert.match(res.stderr, /ERROR/);
});

test("parseArgs: --dir sin valor -> lanza (#243)", () => {
  assert.throws(() => parseArgs(["--dir"]), /requiere un valor/);
});
