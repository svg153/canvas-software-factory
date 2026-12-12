// #349: guard de convergencia (re-auditoría con --force-audit, parada del
// advance al converger) y presupuesto decreciente de hallazgos en
// createIssuesFromDraft. Sin red: gh simulado y repos git solo donde el CLI
// los necesita; advance se evalúa en --dry-run.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { promisify } from "node:util";

import {
  auditSummary,
  budgetForRound,
  budgetForState,
  coveredAxis,
  emptyAudit,
  recordFinding,
} from "../lib/audit.mjs";
import { loadState, paths, saveState } from "../lib/state.mjs";
import { createIssuesFromDraft } from "../lib/gh.mjs";

const execFileAsync = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const sfPath = join(here, "..", "sf.mjs");

async function repo(t) {
  const dir = await mkdtemp(join(tmpdir(), "sf-349-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const run = (args) => execFileAsync(process.execPath, [sfPath, ...args], { encoding: "utf8" });

// Planta fase/round concretos sobre una fábrica recién inicializada.
async function seedPhase(dir, { phase, round = 1 }) {
  await run(["init", dir, "--repo", "org/repo", "--rounds", "3"]);
  const state = await loadState(dir);
  Object.assign(state, { status: "running", phase, round });
  await saveState(dir, state);
}

const draftDir = async (t, items, state) => {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-349-draft-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  await mkdir(join(tempDir, ".software-factory"), { recursive: true });
  await writeFile(
    join(tempDir, ".software-factory", "issues-draft.json"),
    JSON.stringify({ issues: items }),
  );
  return { tempDir, state };
};

const ghStub = () => {
  let next = 100;
  return async () => `https://github.com/org/repo/issues/${next++}`;
};

// ---------------------------------------------------------------- unit: audit

test("budgetForState respeta el override audit_budget y cae a la curva si no", () => {
  assert.equal(budgetForState({ audit_budget: 5, round: 1 }), 5);
  assert.equal(budgetForState({ audit_budget: 5, round: 3 }), 5);
  assert.equal(budgetForState({ round: 3 }), budgetForRound(3));
  assert.equal(budgetForState({ audit_budget: 0, round: 2 }), budgetForRound(2));
  assert.equal(budgetForState({ audit_budget: "abc", round: 2 }), budgetForRound(2));
});

test("auditSummary usa el override audit_budget como total del presupuesto", () => {
  const s = auditSummary({ round: 1, status: "running", audit: emptyAudit(), audit_budget: 4 });
  assert.equal(s.budget.total, 4);
  assert.equal(s.budget.remaining, 4);
  assert.equal(s.converged, false);
});

test("coveredAxis detecta ejes cubiertos con mayúsculas/espacios distintos", () => {
  const { audit } = recordFinding(emptyAudit(), {
    axis: "security",
    file: "runner/lib/x.mjs:12",
    severity: "P2",
    rule: "shell",
    round: 1,
  });
  assert.equal(coveredAxis(audit, "Security"), true);
  assert.equal(coveredAxis(audit, "security"), true);
  assert.equal(coveredAxis(audit, "docs"), false);
  assert.equal(coveredAxis(emptyAudit(), "code"), false);
});

// ------------------------------------------------------------------ CLI: init

test("init --audit-budget N persiste el override y deja rastro en events.log", async (t) => {
  const dir = await repo(t);
  await run(["init", dir, "--repo", "org/repo", "--rounds", "3", "--audit-budget", "5"]);
  const state = await loadState(dir);
  assert.equal(state.audit_budget, 5);
  const events = await readFile(paths(dir).log, "utf8");
  assert.match(events, /audit budget override 5/);
  const { stdout } = await run(["audit", dir, "show"]);
  const show = JSON.parse(stdout);
  assert.equal(show.budget.total, 5);
  assert.equal(show.budget.remaining, 5);
});

test("init --audit-budget rechaza valores no enteros (exit 1)", async (t) => {
  const dir = await repo(t);
  await assert.rejects(
    run(["init", dir, "--repo", "org/repo", "--audit-budget", "abc"]),
    (e) => e.code === 1,
  );
});

// ----------------------------------------------------------------- CLI: audit

const rec = (dir, over = {}) =>
  run([
    "audit",
    dir,
    "record",
    "--axis",
    over.axis ?? "security",
    "--file",
    over.file ?? "runner/lib/x.mjs:12",
    "--severity",
    over.severity ?? "P2",
    "--rule",
    over.rule ?? "shell",
  ]);

test("re-auditar un eje ya cubierto se rechaza sin --force-audit (exit 2)", async (t) => {
  const dir = await repo(t);
  await run(["init", dir, "--repo", "org/repo"]);
  await rec(dir);
  // Mismo eje, archivo distinto: hallazgo "new" pero el eje ya está cubierto.
  await assert.rejects(
    rec(dir, { file: "runner/lib/y.mjs:3" }),
    (e) => e.code === 2 && /--force-audit/.test(e.stderr),
  );
  const state = await loadState(dir);
  assert.equal(state.audit.findings.length, 1, "el guard no debe tocar el estado");
});

test("--force-audit sin --reason se rechaza (exit 2)", async (t) => {
  const dir = await repo(t);
  await run(["init", dir, "--repo", "org/repo"]);
  await rec(dir);
  await assert.rejects(
    run([
      "audit",
      dir,
      "record",
      "--axis",
      "security",
      "--file",
      "runner/lib/y.mjs:3",
      "--severity",
      "P1",
      "--rule",
      "shell",
      "--force-audit",
    ]),
    (e) => e.code === 2 && /--reason/.test(e.stderr),
  );
  const state = await loadState(dir);
  assert.equal(state.audit.findings.length, 1);
});

test("--force-audit con --reason registra el hallazgo y deja rastro en events.log", async (t) => {
  const dir = await repo(t);
  await run(["init", dir, "--repo", "org/repo"]);
  await rec(dir);
  const { stdout } = await run([
    "audit",
    dir,
    "record",
    "--axis",
    "security",
    "--file",
    "runner/lib/y.mjs:3",
    "--severity",
    "P1",
    "--rule",
    "shell",
    "--force-audit",
    "--reason",
    "hallazgo genuinamente nuevo en otro archivo",
  ]);
  assert.equal(JSON.parse(stdout).status, "new");
  const state = await loadState(dir);
  assert.equal(state.audit.findings.length, 2);
  const events = await readFile(paths(dir).log, "utf8");
  assert.match(events, /force-audit reason="hallazgo genuinamente nuevo en otro archivo"/);
});

test("un eje no cubierto se registra sin --force-audit", async (t) => {
  const dir = await repo(t);
  await run(["init", dir, "--repo", "org/repo"]);
  await rec(dir);
  const { stdout } = await run([
    "audit",
    dir,
    "record",
    "--axis",
    "docs",
    "--file",
    "README.md:3",
    "--severity",
    "P3",
    "--rule",
    "stale-doc",
  ]);
  assert.equal(JSON.parse(stdout).status, "new");
  const state = await loadState(dir);
  assert.equal(state.audit.findings.length, 2);
});

// ------------------------------------------------------------- CLI: status/advance

test("sf status expone converged/reason/budget_remaining en top-level", async (t) => {
  const dir = await repo(t);
  await run(["init", dir, "--repo", "org/repo"]);
  const { stdout } = await run(["status", dir]);
  const s = JSON.parse(stdout);
  assert.equal(s.converged, false);
  assert.equal(s.reason, "no_evidence_yet");
  assert.equal(s.budget_remaining, budgetForRound(1));
});

test("advance para la fábrica en round 2 sin hallazgos materiales nuevos (#349)", async (t) => {
  const dir = await repo(t);
  await seedPhase(dir, { phase: "review", round: 1 });
  await run([
    "audit",
    dir,
    "record",
    "--axis",
    "docs",
    "--file",
    "README.md:1",
    "--severity",
    "P3",
    "--rule",
    "stale-doc",
  ]);
  const state1 = await loadState(dir);
  state1.round = 2;
  await saveState(dir, state1);
  const { stdout } = await run(["advance", dir, "--dry-run"]);
  const preview = JSON.parse(stdout);
  assert.equal(preview.converged, true);
  assert.equal(preview.reason, "no_new_material_findings");
  assert.equal(preview.status, "done");
  assert.equal(preview.budget_remaining, budgetForRound(2));
  const after = await loadState(dir);
  assert.equal(after.status, "running", "dry-run no toca el estado");
  assert.equal(after.phase, "review");
});

test("advance en round 1 no converge (sin evidencia todavía)", async (t) => {
  const dir = await repo(t);
  await seedPhase(dir, { phase: "review", round: 1 });
  const { stdout } = await run(["advance", dir, "--dry-run"]);
  const preview = JSON.parse(stdout);
  assert.equal(preview.converged, false);
  assert.equal(preview.to, "discover");
  assert.equal(preview.round, 2);
  const after = await loadState(dir);
  assert.equal(after.round, 1, "dry-run no toca el estado");
});

// ------------------------------------------- createIssuesFromDraft: presupuesto

test("createIssuesFromDraft aplica el tope audit_budget del round (#349)", async (t) => {
  const items = Array.from({ length: 5 }, (_, i) => ({
    title: `Issue ${i + 1}`,
    body: `Cuerpo ${i + 1}`,
    labels: [],
    audit: { axis: "docs", file: `README.md:${i + 1}`, severity: "P3" },
  }));
  const { tempDir, state } = await draftDir(t, items, {
    repo_path: "", // se fija tras crear el dir temporal
    repo: "org/repo",
    project_id: "",
    issues: [],
    round: 1,
    audit_budget: 2,
    audit: emptyAudit(),
    notes: "",
  });
  state.repo_path = tempDir;
  const created = await createIssuesFromDraft(state, { runGh: ghStub() });
  assert.equal(created.length, 2);
  assert.deepEqual(created.budget, { total: 2, applied: true, skipped: 3 });
  assert.match(state.notes, /presupuesto de hallazgos agotado \(2 este round, #349\)/);
  const newFindings = state.audit.findings.filter((f) => f.status === "new" && f.round === 1);
  assert.equal(newFindings.length, 2);
});

test("createIssuesFromDraft respeta la curva decreciente sin override (round 3 → 3)", async (t) => {
  const items = Array.from({ length: 8 }, (_, i) => ({
    title: `Issue ${i + 1}`,
    body: `Cuerpo ${i + 1}`,
    labels: [],
  }));
  const { tempDir, state } = await draftDir(t, items, {
    repo_path: "",
    repo: "org/repo",
    project_id: "",
    issues: [],
    round: 3,
    audit: emptyAudit(),
    notes: "",
  });
  state.repo_path = tempDir;
  const created = await createIssuesFromDraft(state, { runGh: ghStub() });
  assert.equal(created.length, budgetForRound(3));
  assert.equal(created.budget.total, budgetForRound(3));
  assert.equal(created.budget.applied, true);
  assert.equal(created.budget.skipped, 8 - budgetForRound(3));
});