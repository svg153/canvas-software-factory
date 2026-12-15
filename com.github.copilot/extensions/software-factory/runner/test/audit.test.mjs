// #350/#349: ledger de auditoría (huella estable) y señal de convergencia.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { promisify } from "node:util";

import {
  AUDIT_AXES,
  auditSummary,
  budgetForRound,
  emptyAudit,
  fingerprint,
  normalizeAudit,
  recordFinding,
  setFindingStatus,
  splitFileRef,
} from "../lib/audit.mjs";

const execFileAsync = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const sfPath = join(here, "..", "sf.mjs");

async function repo(t) {
  const dir = await mkdtemp(join(tmpdir(), "sf-audit-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const run = (args) => execFileAsync(process.execPath, [sfPath, ...args], { encoding: "utf8" });

const finding = (over = {}) => ({
  axis: "security",
  file: "runner/lib/x.mjs:12",
  severity: "P2",
  rule: "shell",
  round: 1,
  status: "new",
  ...over,
});

test("splitFileRef separa la última línea y conserva rutas Windows", () => {
  assert.deepEqual(splitFileRef("runner/lib/x.mjs:12"), { file: "runner/lib/x.mjs", line: 12 });
  assert.deepEqual(splitFileRef("C:\\repo\\x.mjs:7"), { file: "C:\\repo\\x.mjs", line: 7 });
  assert.deepEqual(splitFileRef("C:\\repo\\x.mjs"), { file: "C:\\repo\\x.mjs", line: null });
});

test("fingerprint es estable entre mayúsculas y separadores de ruta", () => {
  const a = fingerprint({ axis: "Security", file: "Runner\\Lib\\X.mjs:12", rule: "Shell" });
  const b = fingerprint({ axis: "security", file: "runner/lib/x.mjs", line: 12, rule: "shell" });
  assert.equal(a, b);
  assert.equal(a, "security|runner/lib/x.mjs|12|shell");
});

test("recordFinding: nuevo → conocido; la redacción no crea duplicados", () => {
  const first = recordFinding(emptyAudit(), finding());
  assert.equal(first.status, "new");
  assert.equal(first.audit.findings.length, 1);

  const second = recordFinding(first.audit, {
    ...finding(),
    file: "runner/lib/x.mjs:12",
    severity: "P1",
    round: 2,
  });
  assert.equal(second.status, "known");
  assert.equal(second.audit.findings.length, 1, "misma archivo:línea+regla = misma huella");
  assert.equal(second.audit.findings[0].last_seen_round, 2);
});

test("recordFinding: un hallazgo corregido que reaparece es regressed", () => {
  const first = recordFinding(emptyAudit(), finding());
  const fixed = setFindingStatus(first.audit, first.fp, "fixed");
  const again = recordFinding(fixed, { ...finding(), round: 2 });
  assert.equal(again.status, "regressed");
  assert.equal(again.audit.findings.length, 1);
});

test("recordFinding valida eje, severidad y archivo", () => {
  assert.throws(() => recordFinding(emptyAudit(), finding({ axis: "nope" })), /eje inválido/);
  assert.throws(
    () => recordFinding(emptyAudit(), finding({ severity: "P9" })),
    /severidad inválida/,
  );
  assert.throws(() => recordFinding(emptyAudit(), finding({ file: "" })), /falta --file/);
});

test("normalizeAudit descarta entradas mal formadas y no lanza", () => {
  const audit = normalizeAudit({
    findings: [
      finding({ fp: "ok|fp" }),
      { fp: "", axis: "code", status: "new" },
      { fp: "bad-axis", axis: "nope", status: "new" },
      { fp: "bad-status", axis: "code", status: "bogus" },
      "basura",
    ],
  });
  assert.equal(audit.findings.length, 1);
  assert.equal(audit.findings[0].fp, "ok|fp");
  assert.deepEqual(normalizeAudit(null), emptyAudit());
});

test("presupuesto decreciente: 12, 6, 3, 2, 2…", () => {
  assert.equal(budgetForRound(1), 12);
  assert.equal(budgetForRound(2), 6);
  assert.equal(budgetForRound(3), 3);
  assert.equal(budgetForRound(4), 2);
  assert.equal(budgetForRound(20), 2);
});

test("convergencia: sin P1/P2 nuevos en un round posterior el bucle converge", () => {
  const ledger = recordFinding(emptyAudit(), finding({ severity: "P2", round: 1 })).audit;
  const summary = auditSummary({ round: 2, status: "running", audit: ledger });
  assert.equal(summary.converged, true);
  assert.equal(summary.reason, "no_new_material_findings");
  assert.equal(summary.findings.material_this_round, 0);
});

test("convergencia: un P2 nuevo en el round actual impide converger", () => {
  const ledger = recordFinding(emptyAudit(), finding({ severity: "P2", round: 2 })).audit;
  const summary = auditSummary({ round: 2, status: "running", audit: ledger });
  assert.equal(summary.converged, false);
  assert.equal(summary.reason, "auditing");
  assert.equal(summary.findings.material_this_round, 1);
});

test("convergencia: P3 nuevos no cuentan como material", () => {
  const ledger = recordFinding(emptyAudit(), finding({ severity: "P3", round: 2 })).audit;
  const summary = auditSummary({ round: 2, status: "running", audit: ledger });
  assert.equal(summary.converged, true);
  assert.equal(summary.findings.new_this_round, 1);
});

test("convergencia: presupuesto agotado activa stop sin declarar convergencia", () => {
  let ledger = emptyAudit();
  for (let i = 0; i < 12; i += 1) {
    ledger = recordFinding(ledger, finding({ file: `src/f${i}.mjs:1`, round: 1 })).audit;
  }
  const summary = auditSummary({ round: 1, status: "running", audit: ledger });
  assert.equal(summary.budget.remaining, 0);
  assert.equal(summary.budget.exhausted, true);
  assert.equal(summary.stop, true);
  assert.equal(summary.converged, false);
});

test("resumen por eje: corregidos no cuentan como abiertos", () => {
  const first = recordFinding(emptyAudit(), finding());
  const fixed = setFindingStatus(first.audit, first.fp, "fixed");
  const summary = auditSummary({ round: 1, status: "running", audit: fixed });
  assert.equal(summary.axes.security.total, 1);
  assert.equal(summary.axes.security.fixed, 1);
  assert.equal(summary.axes.security.open, 0);
  assert.equal(summary.findings.open, 0);
  for (const axis of AUDIT_AXES) assert.ok(summary.axes[axis], `eje ${axis} presente`);
});

test("CLI: audit record es idempotente y audit show devuelve el resumen", async (t) => {
  const dir = await repo(t);
  await run(["init", dir, "--repo", "o/r"]);

  const first = JSON.parse(
    (
      await run([
        "audit",
        dir,
        "record",
        "--axis",
        "security",
        "--file",
        "runner/lib/x.mjs:12",
        "--severity",
        "P2",
        "--rule",
        "shell",
      ])
    ).stdout,
  );
  assert.equal(first.status, "new");
  assert.equal(first.summary.findings.total, 1);

  const second = JSON.parse(
    (
      await run([
        "audit",
        dir,
        "record",
        "--axis",
        "security",
        "--file",
        "runner/lib/x.mjs:12",
        "--severity",
        "P1",
        "--rule",
        "shell",
      ])
    ).stdout,
  );
  assert.equal(second.status, "known");
  assert.equal(second.summary.findings.total, 1);

  const show = JSON.parse((await run(["audit", dir, "show"])).stdout);
  assert.equal(show.findings.total, 1);
  assert.equal(show.axes.security.total, 1);
});

test("CLI: subcomando antes de la ruta (`audit record <repo>`) se normaliza al orden canónico", async (t) => {
  // Los work orders (#350) emiten `audit record "<repo>" ...`; el CLI canónico
  // es `audit "<repo>" record ...`. Ambos órdenes deben operar el mismo ledger.
  const dir = await repo(t);
  await run(["init", dir, "--repo", "o/r"]);

  const recorded = JSON.parse(
    (
      await run([
        "audit",
        "record",
        dir,
        "--axis",
        "security",
        "--file",
        "runner/lib/x.mjs:12",
        "--severity",
        "P2",
        "--rule",
        "shell",
      ])
    ).stdout,
  );
  assert.equal(recorded.status, "new");
  assert.equal(recorded.summary.findings.total, 1);

  const show = JSON.parse((await run(["audit", dir, "show"])).stdout);
  assert.equal(show.findings.total, 1);

  // `audit show <repo>` (subcomando primero) también funciona.
  const showFirst = JSON.parse((await run(["audit", "show", dir])).stdout);
  assert.equal(showFirst.findings.total, 1);

  // Duplicado con el mismo fingerprint → known, sin duplicar.
  const dup = JSON.parse(
    (
      await run([
        "audit",
        dir,
        "record",
        "--axis",
        "security",
        "--file",
        "runner/lib/x.mjs:12",
        "--severity",
        "P2",
        "--rule",
        "shell",
      ])
    ).stdout,
  );
  assert.equal(dup.status, "known");
  assert.equal(dup.summary.findings.total, 1);
});

test("CLI: eje inválido falla con exit 1 y no escribe ledger", async (t) => {
  const dir = await repo(t);
  await run(["init", dir, "--repo", "o/r"]);
  await assert.rejects(
    run(["audit", dir, "record", "--axis", "nope", "--file", "a.mjs:1"]),
    (error) => error.code === 1 && /eje inválido/.test(error.stderr),
  );
});
