// Tests del modelo de estados de issue (#170): descubrimiento de statuses
// nativos, clasificación en 5 dimensiones y guardia contra cierres incidentales
// en la sincronización con Projects. gh se simula con runGh inyectable.
import test from "node:test";
import assert from "node:assert/strict";

import {
  NATIVE_PLANNING_STATUSES,
  CLOSING_CATEGORIES,
  normalizeStatusName,
  statusCategory,
  isClosingStatusName,
  planningStatusesArgs,
  discoverPlanningStatuses,
  classifyIssueStatus,
  planProjectStatusWrites,
  assertExplicitStatusTransition,
} from "../lib/issue-status.mjs";
import { syncProjectStatuses } from "../lib/gh.mjs";

test("normalizeStatusName ignora mayúsculas, espacios y emojis (paridad con la sync de GitHub)", () => {
  assert.equal(normalizeStatusName("🏁 Done  "), "done");
  assert.equal(normalizeStatusName("not planned"), "notplanned");
  assert.equal(normalizeStatusName("IN-PROGRESS"), "inprogress");
  assert.equal(normalizeStatusName(null), "");
});

test("catálogo nativo: categorías y detección de status terminal", () => {
  assert.equal(NATIVE_PLANNING_STATUSES.length, 7);
  assert.equal(statusCategory("Done"), "completed");
  assert.equal(statusCategory("🚫 Not planned"), "not_planned");
  assert.equal(statusCategory("duplicate"), "duplicate");
  assert.equal(statusCategory("In Review"), "started");
  assert.equal(statusCategory("Backlog"), "backlog");
  assert.equal(statusCategory("Prioridad"), null); // campo custom: no nativo
  for (const name of ["Done", "Not Planned", "Duplicate"]) {
    assert.ok(isClosingStatusName(name), `${name} debe ser terminal`);
  }
  for (const name of ["Backlog", "Todo", "In progress", "In Review", "Prio: High", null]) {
    assert.ok(!isClosingStatusName(name), `${name} no debe ser terminal`);
  }
  assert.ok(CLOSING_CATEGORIES.includes("completed"));
});

test("planningStatusesArgs construye la ruta preview y rechaza slugs inseguros", () => {
  assert.deepEqual(planningStatusesArgs("acme/app"), ["api", "/repos/acme/app/planning-statuses"]);
  assert.throws(() => planningStatusesArgs("no-slug"), /slug de repo inválido/);
  assert.throws(() => planningStatusesArgs("acme/-app"), /slug de repo inválido/);
  assert.throws(() => planningStatusesArgs(null), /slug de repo inválido/);
});

test("discoverPlanningStatuses distingue soportado, vacío y no soportado", async () => {
  const ok = [
    { id: 1, name: "Backlog", category: "backlog" },
    { id: 5, name: "Done", category: "completed" },
  ];
  const sup = await discoverPlanningStatuses("acme/app", { runGh: async () => JSON.stringify(ok) });
  assert.equal(sup.supported, true);
  assert.deepEqual(sup.statuses, [
    { id: 1, name: "Backlog", category: "backlog" },
    { id: 5, name: "Done", category: "completed" },
  ]);

  // Soportado pero sin statuses: null (no soportado) y [] (vacío) no son lo mismo.
  const empty = await discoverPlanningStatuses("acme/app", { runGh: async () => "[]" });
  assert.equal(empty.supported, true);
  assert.deepEqual(empty.statuses, []);

  const junk = await discoverPlanningStatuses("acme/app", {
    runGh: async () => '{"message":"Not Found"}',
  });
  assert.equal(junk.supported, false);
  assert.equal(junk.statuses, null);
  assert.match(junk.note, /no es una lista/);

  const fail = await discoverPlanningStatuses("acme/app", {
    runGh: async () => {
      throw new Error("gh: 404 Not Found");
    },
  });
  assert.equal(fail.supported, false);
  assert.equal(fail.statuses, null);
  assert.match(fail.note, /404/);
});

test("classifyIssueStatus: solo closed+completed cuenta como completada", () => {
  const completed = classifyIssueStatus({ issue: { state: "closed", stateReason: "completed" } });
  assert.equal(completed.isCompleted, true);
  assert.equal(completed.isDismissed, false);
  assert.equal(completed.verdict, "completed");

  const dismissed = classifyIssueStatus({
    issue: { state: "closed", state_reason: "not_planned" },
  });
  assert.equal(dismissed.isCompleted, false, "not_planned NO es completado");
  assert.equal(dismissed.isDismissed, true);
  assert.equal(dismissed.verdict, "dismissed");

  const dupe = classifyIssueStatus({ issue: { state: "closed", stateReason: "duplicate" } });
  assert.equal(dupe.isCompleted, false);
  assert.equal(dupe.isDismissed, true);

  // Status nativo completed (forma objeto de gh api) + cerrado: completada.
  const viaStatus = classifyIssueStatus({
    issue: { state: "closed", status: { name: "Done", category: "completed" } },
  });
  assert.equal(viaStatus.isCompleted, true);
});

test("classifyIssueStatus: «Done» en issue abierta NO es completada y queda como mismatch", () => {
  const c = classifyIssueStatus({
    issue: { state: "open", stateReason: null },
    projectStatus: "Done",
  });
  assert.equal(c.isCompleted, false, "Done sin cierre nunca desbloquea código");
  assert.equal(c.verdict, "open");
  assert.ok(c.mismatches.some((m) => /sin cierre completed/.test(m)));

  const viaNative = classifyIssueStatus({ issue: { state: "open", status: "Not planned" } });
  assert.ok(viaNative.mismatches.some((m) => /terminal pero la issue está abierta/.test(m)));
});

test("classifyIssueStatus: preview on/off, nulo vs desconocido y desajustes de nombre", () => {
  // Feature soportado y status sin asignar: planningStatus null, sin nota de soporte.
  const supported = classifyIssueStatus({
    issue: { state: "open", status: null },
    statusesSupported: true,
  });
  assert.equal(supported.planningStatus, null);
  assert.equal(supported.statusKnown, true);
  assert.ok(!supported.mismatches.some((m) => /no disponibles/.test(m)));

  // Feature NO soportado: null significa desconocido, no pendiente.
  const unsupported = classifyIssueStatus({ issue: { state: "open" }, statusesSupported: false });
  assert.equal(unsupported.statusKnown, false);
  assert.ok(unsupported.mismatches.some((m) => /desconocido, no pendiente/.test(m)));

  // Project vs nativo: mismo significado con nombre distinto (espacios/emoji) => sin mismatch.
  const aligned = classifyIssueStatus({
    issue: { state: "open", status: { name: "In review", category: "started" } },
    projectStatus: "👀 In Review",
  });
  assert.ok(!aligned.mismatches.some((m) => /no coincide/.test(m)));

  // Project vs nativo en categorías distintas => mismatch explícito.
  const off = classifyIssueStatus({
    issue: { state: "open", status: { name: "Todo", category: "planned" } },
    projectStatus: "In Progress",
  });
  assert.ok(off.mismatches.some((m) => /no coincide con el status nativo/.test(m)));

  // Ejecución vs issue: las dimensiones se reportan separadas.
  const exec = classifyIssueStatus({
    issue: { state: "open", stateReason: null },
    execution: "done",
    statusesSupported: true,
  });
  assert.equal(exec.execution, "done");
  assert.equal(exec.isCompleted, false);
  assert.ok(exec.mismatches.some((m) => /tarea del runner marcada done/.test(m)));
});

test("planProjectStatusWrites: nunca terminales incidentales; doble escritor omite todo", () => {
  const edits = [
    { url: "u1", status: "Backlog" },
    { url: "u2", status: "Done" },
    { url: "u3", status: "Not planned" },
    { url: "u4", status: "Duplicate" },
    { url: "u5", status: "In Progress" },
  ];

  const def = planProjectStatusWrites(edits);
  assert.deepEqual(
    def.allowed.map((e) => e.url),
    ["u1", "u5"],
  );
  assert.equal(def.skipped.length, 3);
  assert.ok(def.skipped.every((e) => /transición explícita requerida/.test(e.reason)));

  const explicit = planProjectStatusWrites(edits, { allowClosingStatuses: true });
  assert.equal(explicit.allowed.length, 5);
  assert.equal(explicit.skipped.length, 0);

  const synced = planProjectStatusWrites(edits, { statusSyncEnabled: true });
  assert.equal(
    synced.allowed.length,
    0,
    "con sync nativa el runner no escribe Status (doble escritor)",
  );
  assert.equal(synced.skipped.length, 5);
  assert.ok(synced.skipped.every((e) => /doble escritor/.test(e.reason)));

  // Nombres no nativos (campo custom) no cierran: pasan.
  const custom = planProjectStatusWrites([{ url: "u6", status: "Prio: High" }]);
  assert.equal(custom.allowed.length, 1);

  assert.deepEqual(planProjectStatusWrites(null), { allowed: [], skipped: [] });
});

test("assertExplicitStatusTransition exige motivo en transiciones terminales", () => {
  assert.equal(assertExplicitStatusTransition("Todo"), true);
  assert.equal(assertExplicitStatusTransition("Done", { reason: "cierre tras merge #12" }), true);
  assert.throws(() => assertExplicitStatusTransition("Done"), /motivo explícito/);
  assert.throws(
    () => assertExplicitStatusTransition("Duplicate", { reason: "  " }),
    /motivo explícito/,
  );
});

test("syncProjectStatuses aplica la guardia: Done no se empuja incidentalmente", async () => {
  const calls = [];
  const runGh = async (args) => {
    calls.push(args);
    return "";
  };
  const state = { project_id: "42", project_owner: "acme", repo: "acme/app" };
  const edits = [
    { url: "https://x/1", status: "Todo" },
    { url: "https://x/2", status: "Done" },
    { url: "https://x/3", status: "In Review" },
  ];

  const out = await syncProjectStatuses(state, edits, { runGh });
  assert.equal(out.updated, 2);
  assert.equal(out.skipped.length, 1);
  assert.equal(out.skipped[0].status, "Done");
  assert.equal(calls.length, 2, "solo las escrituras permitidas llegan a gh");
  assert.ok(!calls.some((a) => a.includes("Done")));

  // Cierre explícito opt-in: Done se escribe.
  const explicit = await syncProjectStatuses(state, [{ url: "https://x/2", status: "Done" }], {
    runGh,
    allowClosingStatuses: true,
  });
  assert.equal(explicit.updated, 1);
  assert.equal(explicit.skipped.length, 0);

  // Sincronización nativa activada: ninguna escritura llega a gh.
  const before = calls.length;
  const synced = await syncProjectStatuses(state, edits, { runGh, statusSyncEnabled: true });
  assert.equal(synced.updated, 0);
  assert.equal(synced.skipped.length, 3);
  assert.equal(calls.length, before, "doble escritor: cero llamadas item-edit");

  // Sin project_id: contrato estable también en skipped.
  const none = await syncProjectStatuses({ repo: "acme/app" }, edits, { runGh });
  assert.deepEqual(none.skipped, []);
});

  // Regresión #240: el service.mjs de sync_project ahora pasa allowClosingStatuses
  // (ver fix r2-implement-16). Esto restaura la sincronización de Done con el Project,
  // que se había roto en #170 cuando el guardián de cierres incidentales se aplicaba
  // sin permitir cierre explícito desde el caller de producción.
  test("regresión #240: sync_project restaura Done-sync (allowClosingStatuses: true)", async () => {
    const calls = [];
    const runGh = async (args) => {
      calls.push(args);
      return "";
    };
    const state = { project_id: "42", project_owner: "acme", repo: "acme/app" };

    // Llamada idéntica a la que hace service.mjs tras el fix: sin statusSyncEnabled,
    // pero con allowClosingStatuses: true.
    const out = await syncProjectStatuses(state, [
      { url: "https://x/1", status: "Backlog" },
      { url: "https://x/2", status: "Done" },
      { url: "https://x/3", status: "In Progress" },
    ], { runGh, allowClosingStatuses: true });

    assert.equal(out.updated, 3, "Backlog, Done e In Progress se escriben");
    assert.equal(out.skipped.length, 0, "cero omisiones cuando allowClosingStatuses está activa");
    assert.equal(calls.length, 3, "los 3 item-edit llegan a gh");
    assert.ok(calls.some((a) => a.includes("Done")), "Done está entre las escrituras");
  });
