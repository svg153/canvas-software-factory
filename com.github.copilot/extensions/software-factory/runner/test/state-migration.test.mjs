// #180 (GF-11): migración versionada del estado local.
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  CURRENT_SCHEMA,
  detectSchema,
  normalizeDepRef,
  planMigration,
  applyMigration,
  summarizeMigration,
} from "../lib/state-migration.mjs";

const execFileAsync = promisify(execFile);
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../../");
const runnerPath = join(
  repoRoot,
  "com.github.copilot",
  "extensions",
  "software-factory",
  "runner",
  "sf.mjs",
);

function legacyState() {
  return {
    repo: "org/repo",
    status: "paused",
    phase: "implement",
    round: 3,
    issues: [
      { number: 1, title: "Uno", depends_on: ["#2", 2, "draft-x"] },
      { number: 1, title: "Duplicada" },
      { title: "Sin número", depends_on: [] },
    ],
    tasks: [{ id: "t1", status: "done" }],
    prs: [{ number: 5, url: "u" }],
    seeds: [{ id: "seed1", text: "idea" }],
    notes: "histórico",
  };
}

test("detectSchema distingue legacy de v2", () => {
  assert.equal(detectSchema({}), 1);
  assert.equal(detectSchema({ schema_version: CURRENT_SCHEMA }), CURRENT_SCHEMA);
});

test("normalizeDepRef acepta números, strings y #N; rechaza ids de draft", () => {
  assert.equal(normalizeDepRef(12), 12);
  assert.equal(normalizeDepRef("12"), 12);
  assert.equal(normalizeDepRef("#12"), 12);
  assert.equal(normalizeDepRef("draft-x"), null);
  assert.equal(normalizeDepRef(0), null);
});

test("planMigration reporta cambios y conflictos sin mutar", () => {
  const state = legacyState();
  const before = JSON.parse(JSON.stringify(state));
  const plan = planMigration(state);
  assert.equal(plan.needed, true);
  assert.equal(plan.from, 1);
  assert.ok(plan.changes.some((c) => c.path === "issues[0].depends_on"));
  assert.ok(plan.changes.some((c) => c.path === "issues[0].relations"));
  assert.ok(plan.changes.some((c) => c.path === "prs[0].status"));
  assert.ok(
    plan.changes.some((c) => c.path === "audit"),
    "un estado sin ledger de auditoría recibe uno vacío (#350)",
  );
  const kinds = plan.conflicts.map((c) => c.kind).sort();
  assert.deepEqual(kinds, ["dep_ref", "duplicate", "issue"]);
  assert.deepEqual(state, before, "el plan no muta el estado");
});

test("applyMigration es no destructiva y preserva el flujo", () => {
  const state = legacyState();
  const { state: next, applied } = applyMigration(state, { now: () => "2026-12-08T00:00:00Z" });
  assert.equal(applied, true);
  assert.equal(next.schema_version, CURRENT_SCHEMA);
  assert.equal(next.schema_migrated_at, "2026-12-08T00:00:00Z");
  assert.equal(next.status, "paused");
  assert.equal(next.phase, "implement");
  assert.equal(next.round, 3);
  assert.equal(next.notes, "histórico");
  assert.equal(next.tasks.length, 1);
  assert.equal(next.seeds.length, 1);
  assert.deepEqual(next.issues[0].depends_on, [2]);
  assert.equal(next.issues[0].depends_on_conflicts, true);
  assert.deepEqual(next.issues[0].relations, []);
  assert.equal(next.prs[0].status, "open");
  assert.deepEqual(next.audit, { schema: 1, axes: {}, findings: [] });
  assert.equal(next.issues.length, 3, "no se elimina ninguna issue (aunque duplique)");
});

test("la migración es idempotente", () => {
  const { state: once } = applyMigration(legacyState());
  const plan = planMigration(once);
  assert.equal(plan.needed, false);
  const { applied } = applyMigration(once);
  assert.equal(applied, false);
});

test("una migración ya aplicada sigue detectando campos mal formados", () => {
  // Estado que dice ser v2 pero con depends_on escalar (editado a mano).
  const state = {
    schema_version: CURRENT_SCHEMA,
    issues: [{ number: 1, title: "A", depends_on: 3, relations: [] }],
    tasks: [],
    prs: [],
    seeds: [],
    notes: "",
  };
  const plan = planMigration(state);
  assert.equal(plan.needed, true, "un campo mal formado requiere reparación");
  assert.ok(plan.changes.some((c) => c.path === "issues[0].depends_on"));
  const { state: fixed, applied } = applyMigration(state);
  assert.equal(applied, true);
  assert.deepEqual(fixed.issues[0].depends_on, [3], "el escalar se normaliza a lista");
});

test("summarizeMigration no expone datos sensibles", () => {
  const summary = summarizeMigration(planMigration(legacyState()));
  assert.deepEqual(Object.keys(summary).sort(), [
    "changes",
    "conflict_kinds",
    "conflicts",
    "from",
    "needed",
    "to",
    "warnings",
  ]);
  assert.deepEqual(summary.conflict_kinds.sort(), ["dep_ref", "duplicate", "issue"]);
});

test("un estado nuevo ya nace en el esquema vigente (sf migrate no hace nada)", async () => {
  const { defaultState } = await import("../lib/state.mjs");
  const fresh = defaultState("/tmp/repo", { repo: "o/r" });
  assert.equal(fresh.schema_version, CURRENT_SCHEMA);
  assert.equal(fresh.notes, "");
  const plan = planMigration(fresh);
  assert.equal(plan.needed, false);
  assert.equal(plan.warnings.length, 0);
});

test("CLI migrate: --dry no escribe; --yes crea backup y migra", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-migrate-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const repo = join(tempDir, "repo");
  await mkdir(join(repo, ".software-factory"), { recursive: true });
  const statePath = join(repo, ".software-factory", "state.json");
  await writeFile(statePath, JSON.stringify(legacyState()));
  const run = (...args) => execFileAsync(process.execPath, [runnerPath, ...args], { cwd: repo });

  const dry = JSON.parse((await run("migrate", repo, "--dry")).stdout);
  assert.equal(dry.dry_run, true);
  assert.equal(JSON.parse(await readFile(statePath, "utf8")).schema_version, undefined);

  const out = JSON.parse((await run("migrate", repo, "--yes")).stdout);
  assert.equal(out.applied, true);
  const migrated = JSON.parse(await readFile(statePath, "utf8"));
  assert.equal(migrated.schema_version, CURRENT_SCHEMA);
  assert.equal(migrated.status, "paused");
  const files = await readdir(join(repo, ".software-factory"));
  const backup = files.find((f) => f.startsWith("state.json.bak-"));
  assert.ok(backup, "se creó un backup");
  if (process.platform !== "win32") {
    const { stat } = await import("node:fs/promises");
    const mode = (await stat(join(repo, ".software-factory", backup))).mode & 0o777;
    assert.equal(mode, 0o600, "el backup no es legible por otros usuarios");
  }
});
