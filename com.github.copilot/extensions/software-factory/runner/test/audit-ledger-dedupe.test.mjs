import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { promisify } from "node:util";

import { createIssuesFromDraft } from "../lib/gh.mjs";
import {
  AUDIT_AXES,
  fingerprint,
  normalizeAudit,
  recordFinding,
  setFindingStatus,
} from "../lib/audit.mjs";

const execFileAsync = promisify(execFile);
const runnerPath = join(dirname(fileURLToPath(import.meta.url)), "..", "sf.mjs");

const AXIS = AUDIT_AXES[0]; // "code"

// Escribe un draft en <tempDir>/.software-factory/issues-draft.json y devuelve
// el estado mínimo listo para createIssuesFromDraft.
async function withDraft(items) {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-ledger-"));
  await mkdir(join(tempDir, ".software-factory"));
  await writeFile(
    join(tempDir, ".software-factory", "issues-draft.json"),
    JSON.stringify({ issues: items }),
  );
  return tempDir;
}

function ghStub() {
  let n = 0;
  return async () => {
    n += 1;
    return `https://github.com/org/repo/issues/${n}`;
  };
}

// #350: dos redacciones distintas del mismo defecto (mismo eje|archivo:línea|regla,
// títulos distintos) producen UNA sola issue: la segunda colisiona en la huella.
test("dedupes two differently-worded items with the same fingerprint", async (t) => {
  const tempDir = await withDraft([
    { title: "Runner no valida el eje del hallazgo", audit: { axis: AXIS, file: "lib/audit.mjs:42", rule: "axis-validate" } },
    { title: "Falta validación de eje en auditoría", audit: { axis: AXIS, file: "lib/audit.mjs:42", rule: "axis-validate" } },
  ]);
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const state = { repo_path: tempDir, repo: "org/repo", project_id: "", issues: [] };

  const created = await createIssuesFromDraft(state, { runGh: ghStub(), persistState: async () => {} });

  assert.equal(created.length, 1, "una sola issue por huella duplicada");
  assert.deepEqual(created.ledger, { known: 1, recorded: 1 });
  assert.equal(state.audit.findings.length, 1);
  const [finding] = state.audit.findings;
  assert.equal(finding.fp, fingerprint({ axis: AXIS, file: "lib/audit.mjs:42", rule: "axis-validate" }));
  assert.equal(finding.status, "new", "el hallazgo registrado al crear la issue nace 'new'");
  assert.equal(finding.issue, 1, "la huella queda ligada a la issue creada");
  assert.match(state.notes, /no se crea issue duplicada \(#350\)/);
});

// Un hallazgo ya "known" de rounds anteriores bloquea la re-emisión aunque el
// título del draft sea nuevo: round 2 sobre superficie intacta → 0 issues nuevas.
test("skips items whose fingerprint is already a known finding", async (t) => {
  const tempDir = await withDraft([
    { title: "Hallazgo reformulado en round 2", audit: { axis: AXIS, file: "lib/gh.mjs:120", rule: "input-check" } },
  ]);
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const seeded = recordFinding(normalizeAudit({}), {
    axis: AXIS,
    file: "lib/gh.mjs:120",
    rule: "input-check",
    round: 1,
    issue: 77,
  });
  const state = {
    repo_path: tempDir,
    repo: "org/repo",
    project_id: "",
    issues: [{ number: 77, title: "Original" }],
    round: 2,
    audit: seeded.audit,
  };

  const created = await createIssuesFromDraft(state, { runGh: ghStub(), persistState: async () => {} });

  assert.equal(created.length, 0);
  assert.equal(created.ledger.known, 1);
  assert.equal(state.audit.findings.length, 1, "no se duplica el hallazgo");
  assert.equal(state.audit.findings[0].status, "new", "el skip por huella no muta el hallazgo existente");
  assert.equal(state.audit.findings[0].issue, 77);
  assert.match(state.notes, /ya está cubierto por el hallazgo/);
});

// Un hallazgo marcado "fixed" que reaparece (regresión) vuelve a emitir la issue
// y el hallazgo pasa a "known" con la issue ligada: deja de bloquear el siguiente
// audit del mismo eje pero sigue cubierto.
test("re-emits a regressed finding and marks it known with the new issue", async (t) => {
  const tempDir = await withDraft([
    { title: "Regresión: la validación desapareció", audit: { axis: AXIS, file: "lib/gh.mjs:120", rule: "input-check" } },
  ]);
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const seeded = recordFinding(normalizeAudit({}), {
    axis: AXIS,
    file: "lib/gh.mjs:120",
    rule: "input-check",
    round: 1,
    issue: 77,
  });
  const fixed = setFindingStatus(seeded.audit, seeded.fp, "fixed");
  const state = {
    repo_path: tempDir,
    repo: "org/repo",
    project_id: "",
    issues: [{ number: 77, title: "Original" }],
    round: 2,
    audit: fixed,
  };

  const created = await createIssuesFromDraft(state, { runGh: ghStub(), persistState: async () => {} });

  assert.equal(created.length, 1, "una regresión vuelve a emitir issue");
  assert.equal(state.audit.findings.length, 1);
  const [finding] = state.audit.findings;
  assert.equal(finding.status, "known", "regressed pasa a known al re-cubrirse");
  assert.equal(finding.issue, 1, "la huella se re-liga a la nueva issue");
});

// Metadatos de auditoría inválidos (eje inexistente) no rompen la fase: la
// deduplicación cae al título y la issue se crea normalmente.
test("falls back to title dedupe when audit metadata is invalid", async (t) => {
  const tempDir = await withDraft([
    { title: "Item con metadatos inválidos", audit: { axis: "no-existe", file: "lib/audit.mjs:1" } },
    { title: "Otro item sin metadatos" },
  ]);
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const state = { repo_path: tempDir, repo: "org/repo", project_id: "", issues: [] };

  const created = await createIssuesFromDraft(state, { runGh: ghStub(), persistState: async () => {} });

  assert.equal(created.length, 2, "sin metadatos válidos se emiten ambas issues");
  assert.deepEqual(created.ledger, { known: 0, recorded: 0 });
  assert.equal(normalizeAudit(state.audit).findings.length, 0, "no se registra nada en el ledger");
});

// `sf status` expone el resumen del ledger (#350): findings totales, cobertura
// y convergencia en la salida JSON.
test("sf status exposes the audit ledger summary", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-status-audit-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  await mkdir(join(tempDir, ".software-factory"));
  const seeded = recordFinding(normalizeAudit({}), {
    axis: AXIS,
    file: "lib/audit.mjs:42",
    round: 1,
    issue: 1,
  });
  await writeFile(
    join(tempDir, ".software-factory", "state.json"),
    JSON.stringify({
      round: 1,
      phase: "discover",
      status: "running",
      tasks: [],
      issues: [],
      notes: "",
      audit: seeded.audit,
    }),
  );

  const { stdout } = await execFileAsync(process.execPath, [runnerPath, "status", tempDir]);
  const summary = JSON.parse(stdout);

  assert.ok(summary.audit, "status incluye el resumen del ledger");
  assert.equal(summary.audit.findings.total, 1);
  assert.equal(summary.audit.round, 1);
  assert.equal(summary.audit.axes[AXIS].total, 1);
});