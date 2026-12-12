// #347: `sf resume` — manifiesto de continuación determinista y de solo lectura
// para retomar un repo tras un handoff: cobertura del ledger, issues abiertas por
// eje, huecos, presupuesto restante y siguiente work order. Sin red: no hay gh.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, join, relative } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { promisify } from "node:util";

import { AUDIT_AXES, emptyAudit, recordFinding } from "../lib/audit.mjs";
import { loadState, saveState } from "../lib/state.mjs";
import { resumeManifest, resumeBootstrapPrompt } from "../lib/prompts.mjs";

const execFileAsync = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const sfPath = join(here, "..", "sf.mjs");

const run = (args) => execFileAsync(process.execPath, [sfPath, ...args], { encoding: "utf8" });

async function repo(t) {
  const dir = await mkdtemp(join(tmpdir(), "sf-347-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

// Fábrica inicializada con fase/round concretos, inventario cacheado y ledger
// con un hallazgo de security (eje cubierto) y un hueco sin issue.
async function seededRepo(t) {
  const dir = await repo(t);
  await run(["init", dir, "--repo", "org/repo", "--rounds", "3"]);
  const state = await loadState(dir);
  Object.assign(state, {
    status: "running",
    phase: "implement",
    round: 2,
    audit: recordFinding(emptyAudit(), {
      axis: "security",
      file: "runner/sf.mjs:10",
      severity: "P2",
      rule: "sin validación de entrada",
    }).audit,
    inventory: {
      issues: [
        { number: 12, title: "perf\n  con   saltos", labels: ["audit:perf"] },
        { number: 5, title: "correr tests", labels: ["audit:security"] },
        { number: 9, title: "sin eje" },
      ],
      prs: [{ number: 31, title: "PR abierto", status: "open" }],
    },
  });
  state.tasks.push({
    id: "r2-implement-01",
    round: 2,
    phase: "implement",
    title: "Implementar manifiesto",
    status: "pending",
  });
  await saveState(dir, state);
  return { dir, state };
}

// Huella determinista de todo el contenido de .software-factory (para pruebas
// de no-mutación): rutas relativas + sha256 del contenido de cada fichero.
async function snapshot(dir) {
  const base = join(dir, ".software-factory");
  const out = [];
  const walk = async (current) => {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) await walk(full);
      else {
        const content = await readFile(full);
        out.push([relative(base, full), createHash("sha256").update(content).digest("hex")]);
      }
    }
  };
  await walk(base);
  return out.sort();
}

test("sf resume es de solo lectura: no muta .software-factory ni con ni sin --dry", async (t) => {
  const { dir } = await seededRepo(t);
  const before = await snapshot(dir);
  const out1 = await run(["resume", dir]);
  const out2 = await run(["resume", dir, "--dry"]);
  const after = await snapshot(dir);
  assert.deepEqual(after, before, "el árbol de .software-factory no cambia tras resume");
  assert.match(out1.stdout, /Software Factory — continuación/);
  assert.match(out2.stdout, /Software Factory — continuación/);
});

test("sf resume es determinista: misma salida byte a byte para el mismo estado", async (t) => {
  const { dir } = await seededRepo(t);
  const json1 = await run(["resume", dir, "--json"]);
  const json2 = await run(["resume", dir, "--json"]);
  assert.equal(json1.stdout, json2.stdout);
  const parsed = JSON.parse(json1.stdout);
  assert.equal(parsed.schema, 1);
  assert.equal(parsed.repo, "org/repo");
  assert.equal(parsed.round, 2);
  assert.equal(parsed.phase, "implement");
  const text1 = await run(["resume", dir]);
  const text2 = await run(["resume", dir]);
  assert.equal(text1.stdout, text2.stdout);
});

test("el manifiesto lista ejes ya cubiertos y ejes pendientes cuando hay ledger", async (t) => {
  const { dir } = await seededRepo(t);
  const { stdout } = await run(["resume", dir, "--json"]);
  const manifest = JSON.parse(stdout);
  assert.equal(manifest.ledger.has_ledger, true);
  assert.deepEqual(manifest.ledger.axes_covered, ["security"]);
  for (const axis of AUDIT_AXES) {
    if (axis !== "security") assert.ok(manifest.ledger.axes_pending.includes(axis));
  }
  // Hueco del ledger: hallazgo abierto sin issue asociada.
  assert.equal(manifest.ledger.gaps.length, 1);
  assert.equal(manifest.ledger.gaps[0].axis, "security");
  // Presupuesto coherente con auditSummary.
  const state = await loadState(dir);
  const { auditSummary } = await import("../lib/audit.mjs");
  const summary = auditSummary(state);
  assert.deepEqual(manifest.ledger.budget, summary.budget);
});

test("el prompt de continuación exige NO re-auditar los ejes cubiertos (#347 handoff)", async (t) => {
  const { dir } = await seededRepo(t);
  const { stdout } = await run(["resume", dir]);
  const coveredLine = stdout.split("\n").find((l) => l.startsWith("Ejes ya cubiertos")) || "";
  const block = stdout.slice(stdout.indexOf("Ejes ya cubiertos"), stdout.indexOf("Issues abiertas"));
  assert.match(block, /NO re-auditar/);
  assert.match(coveredLine, /Ejes ya cubiertos/);
  assert.ok(block.includes("security"), "el eje cubierto aparece en la lista de no re-auditar");
  assert.ok(!coveredLine.includes("perf"), "el eje pendiente no se declara cubierto");
  assert.ok(block.includes("perf"), "el eje pendiente se lista como auditable");
  assert.match(stdout, /Siguiente work order/);
  assert.ok(stdout.includes("r2-implement-01"));
});

test("las issues abiertas se agrupan por eje (audit:<eje>) y se ordenan por número", async (t) => {
  const { dir } = await seededRepo(t);
  const { stdout } = await run(["resume", dir, "--json"]);
  const manifest = JSON.parse(stdout);
  assert.equal(manifest.open_issues.total, 3);
  assert.deepEqual(
    manifest.open_issues.by_axis.perf.map((i) => i.number),
    [12],
  );
  assert.deepEqual(
    manifest.open_issues.by_axis.security.map((i) => i.number),
    [5],
  );
  assert.deepEqual(
    manifest.open_issues.by_axis.unassigned.map((i) => i.number),
    [9],
  );
  assert.equal(manifest.open_issues.by_axis.perf[0].title, "perf con saltos",
    "los títulos se aplanan (flattenIssueText)");
  assert.equal(manifest.open_prs, 1);
});

test("resumeManifest es puro: no muta la entrada y dos llamadas dan el mismo JSON", () => {
  const state = {
    repo: "org/repo",
    repo_path: "C:\\repo",
    status: "running",
    phase: "review",
    round: 3,
    max_rounds: 3,
    audit: recordFinding(emptyAudit(), { axis: "code", file: "a.mjs:1" }).audit,
    issues: [{ number: 7, title: "x", labels: ["audit:docs"] }],
    inventory: null,
  };
  const frozen = JSON.parse(JSON.stringify(state));
  const a = resumeManifest(state);
  const b = resumeManifest(state);
  assert.equal(JSON.stringify(a), JSON.stringify(b));
  assert.deepEqual(state, frozen, "resumeManifest no muta el state de entrada");
  assert.equal(a.ledger.axes_covered.join(","), "code");
  assert.equal(a.next_work_order, null);
});

test("sf resume sin estado falla con mensaje accionable (exit != 0)", async (t) => {
  const dir = await repo(t);
  await assert.rejects(
    () => run(["resume", dir]),
    (err) => {
      assert.notEqual(err.code, 0);
      assert.match(err.stderr + err.stdout, /init|estado/i);
      return true;
    },
  );
});