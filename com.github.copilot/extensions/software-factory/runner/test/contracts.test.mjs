// #348/F3: contrato de auditoría por eje — determinista, sin LLM ni red.
// Fixtures positivo/negativo por eje + gate CLI en `complete`.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { promisify } from "node:util";

import { AUDIT_AXES } from "../lib/audit.mjs";
import {
  AXIS_CONTRACTS,
  BASE_SECTIONS,
  checkAuditContract,
  checkAuditReport,
  resolveAuditAxis,
  sectionPresent,
} from "../lib/contracts.mjs";

const execFileAsync = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const sfPath = join(here, "..", "sf.mjs");

async function repo(t) {
  const dir = await mkdtemp(join(tmpdir(), "sf-contracts-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const run = (args) => execFileAsync(process.execPath, [sfPath, ...args], { encoding: "utf8" });

// Fixture: informe que satisface el contrato de `axis`.
function reportFor(axis, { omitEvidence = false, skipSection = null } = {}) {
  const sections = [...BASE_SECTIONS, AXIS_CONTRACTS[axis].section];
  const body = sections
    .filter((s) => s !== skipSection)
    .map((s) => `${s}\n- contenido del eje`)
    .join("\n\n");
  return omitEvidence ? body : `${body}\n\nEvidencia: runner/lib/x.mjs:12`;
}

// ---------- predicado puro ----------

test("checkAuditContract: un informe completo de cada eje satisface su contrato", () => {
  for (const axis of AUDIT_AXES) {
    const verdict = checkAuditContract(reportFor(axis), axis);
    assert.equal(verdict.ok, true, `eje ${axis}`);
    assert.deepEqual(verdict.missingSections, []);
    assert.equal(verdict.hasEvidence, true);
    assert.deepEqual(verdict.reasons, []);
  }
});

test("checkAuditContract: sin la sección propia del eje falla", () => {
  const verdict = checkAuditContract(reportFor("security", { skipSection: "## Superficie de ataque" }), "security");
  assert.equal(verdict.ok, false);
  assert.deepEqual(verdict.missingSections, ["## Superficie de ataque"]);
  assert.match(verdict.reasons.join(" "), /falta la sección "## Superficie de ataque"/);
});

test("checkAuditContract: faltan también las secciones base de ADR-0002", () => {
  for (const base of BASE_SECTIONS) {
    const verdict = checkAuditContract(reportFor("code", { skipSection: base }), "code");
    assert.equal(verdict.ok, false);
    assert.ok(verdict.missingSections.includes(base));
  }
});

test("checkAuditContract: sin evidencia archivo:línea no completa, con ella sí", () => {
  const negative = checkAuditContract(reportFor("tests", { omitEvidence: true }), "tests");
  assert.equal(negative.ok, false);
  assert.equal(negative.hasEvidence, false);
  assert.match(negative.reasons.join(" "), /evidencia archivo:línea/);
  const positive = checkAuditContract(reportFor("tests"), "tests");
  assert.equal(positive.ok, true);
});

test("checkAuditContract: el informe de otro eje no satisface el contrato (fixture negativo)", () => {
  // Un informe de security no puede cerrar la auditoría de code y viceversa.
  const codeVerdict = checkAuditContract(reportFor("security"), "code");
  assert.equal(codeVerdict.ok, false);
  assert.deepEqual(codeVerdict.missingSections, ["## Deuda técnica"]);
  const securityVerdict = checkAuditContract(reportFor("code"), "security");
  assert.equal(securityVerdict.ok, false);
  assert.deepEqual(securityVerdict.missingSections, ["## Superficie de ataque"]);
});

test("checkAuditContract: eje inválido lanza (misma convención que audit.mjs)", () => {
  assert.throws(() => checkAuditContract("## Hallazgos x.mjs:1", "nope"), /eje inválido/);
  assert.throws(() => checkAuditContract("", undefined), /eje inválido/);
});

test("sectionPresent tolera nivel de encabezado, indentación y dos puntos finales", () => {
  assert.equal(sectionPresent("### Hallazgos\ntexto", "## Hallazgos"), true);
  assert.equal(sectionPresent("  ## Validación:\nsiguiente", "## Validación"), true);
  assert.equal(sectionPresent("###### Superficie de ataque:\nx", "## Superficie de ataque"), true);
  assert.equal(sectionPresent("## Huecos de cobertura", "## Medidas"), false);
});

test("EVIDENCE_RE acepta rutas Windows y POSIX", () => {
  assert.equal(checkAuditReport("algo\nC:\\repo\\x.mjs:12").ok, true);
  assert.equal(checkAuditReport("algo\nrunner/lib/x.mjs:12").ok, true);
  assert.equal(checkAuditReport("algo sin referencia").ok, false);
});

test("EVIDENCE_RE rechaza horas y ratios sin ruta (falsos positivos, revisión PR #363)", () => {
  assert.equal(checkAuditReport("la reunión fue a las 10:30").ok, false);
  assert.equal(checkAuditReport("ratio 3:1 ok").ok, false);
  assert.equal(checkAuditReport("t02:12:15 sin ruta").ok, false);
});

test("checkAuditContract ignora secciones eco dentro de bloques de código", () => {
  const eco = [
    "```markdown",
    "## Hallazgos",
    "## Validación",
    "## Deuda técnica",
    "```",
    "contenido real sin secciones",
    "runner/lib/x.mjs:12",
  ].join("\n");
  const verdict = checkAuditContract(eco, "code");
  assert.equal(verdict.ok, false);
  assert.equal(verdict.hasEvidence, true); // la evidencia sí cuenta dentro del texto
  assert.ok(verdict.missingSections.includes("## Hallazgos"));
});

test("checkAuditReport: sin eje solo exige evidencia", () => {
  const ok = checkAuditReport("texto libre con docs/audit-convergence.md:126");
  assert.equal(ok.ok, true);
  const bad = checkAuditReport("texto libre sin evidencia");
  assert.equal(bad.ok, false);
  assert.match(bad.reasons.join(" "), /evidencia/);
});

// ---------- resolveAuditAxis ----------

test("resolveAuditAxis: meta.axis, issue.axis y labels audit:<eje>", () => {
  assert.equal(resolveAuditAxis({ meta: { axis: "security" } }), "security");
  assert.equal(resolveAuditAxis({ meta: { axis: " Security " } }), "security");
  assert.equal(resolveAuditAxis({ meta: { issue: { axis: "a11y" } } }), "a11y");
  assert.equal(resolveAuditAxis({ meta: { issue: { labels: ["audit", "AUDIT:perf"] } } }), "perf");
  assert.equal(resolveAuditAxis({ meta: { issue: { labels: ["audit:nope"] } } }), null);
  assert.equal(resolveAuditAxis({ meta: {} }), null);
  assert.equal(resolveAuditAxis({}), null);
  assert.equal(resolveAuditAxis(undefined), null);
  // meta.axis inválido no oculta un label válido posterior
  assert.equal(resolveAuditAxis({ meta: { axis: "nope", issue: { labels: ["audit:docs"] } } }), "docs");
});

// ---------- gate CLI en complete ----------

async function initRepoWithTask(t, taskPatch) {
  const dir = await repo(t);
  await run(["init", dir, "--repo", "o/r"]);
  await run(["start", dir]);
  const statePath = join(dir, ".software-factory", "state.json");
  const st = JSON.parse(await readFile(statePath, "utf8"));
  const task = {
    id: "r1-discover-01",
    phase: "discover",
    round: 1,
    status: "awaiting_agent",
    title: "Auditoría",
    result_file: join(dir, ".software-factory", "results", "r1-discover-01.md"),
    ...taskPatch,
  };
  st.tasks = [task];
  await writeFile(statePath, JSON.stringify(st));
  await mkdir(dirname(task.result_file), { recursive: true });
  return { dir, task };
}

const writeResult = (task, text) => writeFile(task.result_file, text, "utf8");

test("CLI: complete de discover sin evidencia archivo:línea falla con el contrato", async (t) => {
  const { dir, task } = await initRepoWithTask(t, {});
  await writeResult(task, "## Hallazgos\n- algo\n\n## Validación\n- nada");
  await assert.rejects(
    run(["complete", dir, task.id]),
    (e) => {
      assert.equal(e.code, 1);
      assert.match(e.stderr, /Contrato de auditoría/);
      assert.match(e.stderr, /evidencia archivo:línea/);
      return true;
    },
  );
  // el estado no cambió: la tarea sigue pendiente de cierre
  const st = JSON.parse(await readFile(join(dir, ".software-factory", "state.json"), "utf8"));
  assert.equal(st.tasks[0].status, "awaiting_agent");
});

test("CLI: complete de discover con evidencia pasa el contrato", async (t) => {
  const { dir, task } = await initRepoWithTask(t, {});
  await writeResult(task, "## Hallazgos\n- algo\n\n## Validación\n- nada\n\nVer: runner/lib/x.mjs:12");
  const out = await run(["complete", dir, task.id]);
  const parsed = JSON.parse(out.stdout);
  assert.equal(parsed.ok, true);
  const st = JSON.parse(await readFile(join(dir, ".software-factory", "state.json"), "utf8"));
  assert.equal(st.tasks[0].status, "done");
});

test("CLI: tarea con eje declarado aplica el contrato del eje; --force lo omite", async (t) => {
  const { dir, task } = await initRepoWithTask(t, { meta: { axis: "security" } });
  // informe de otro eje: secciones base + evidencia, pero falta la sección del eje
  await writeResult(task, "## Hallazgos\n- x\n\n## Validación\n- y\n\nVer: runner/lib/x.mjs:12");
  await assert.rejects(
    run(["complete", dir, task.id]),
    (e) => {
      assert.equal(e.code, 1);
      assert.match(e.stderr, /eje "security"/);
      assert.match(e.stderr, /## Superficie de ataque/);
      return true;
    },
  );
  // informe propio del eje: pasa
  await writeResult(task, reportFor("security"));
  const out = await run(["complete", dir, task.id]);
  assert.equal(JSON.parse(out.stdout).ok, true);

  // con eje y contrato roto, --force sigue siendo la alternativa explícita
  const statePath = join(dir, ".software-factory", "state.json");
  const st = JSON.parse(await readFile(statePath, "utf8"));
  const forcedTask = {
    id: "r1-discover-02",
    phase: "discover",
    round: 1,
    status: "awaiting_agent",
    title: "Auditoría docs",
    meta: { axis: "docs" },
    result_file: join(dir, ".software-factory", "results", "r1-discover-02.md"),
  };
  st.tasks.push(forcedTask);
  await writeFile(statePath, JSON.stringify(st));
  await writeResult(forcedTask, "informe incompleto sin secciones");
  await assert.rejects(run(["complete", dir, "r1-discover-02"]), (e) => e.code === 1);
  const forced = await run(["complete", dir, "r1-discover-02", "--force"]);
  assert.equal(JSON.parse(forced.stdout).ok, true);
});

test("CLI: complete --fail no aplica el contrato (tarea fallida ≠ done)", async (t) => {
  const { dir, task } = await initRepoWithTask(t, { meta: { axis: "security" } });
  await writeResult(task, "sin ninguna sección");
  const out = await run(["complete", dir, task.id, "--fail"]);
  assert.equal(JSON.parse(out.stdout).ok, true);
  const st = JSON.parse(await readFile(join(dir, ".software-factory", "state.json"), "utf8"));
  assert.equal(st.tasks[0].status, "failed");
});