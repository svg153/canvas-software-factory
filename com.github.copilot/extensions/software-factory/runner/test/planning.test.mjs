// #178 (GF-10): previsualización de plan a nivel roadmap y replan sin duplicar.
import test from "node:test";
import assert from "node:assert/strict";
import {
  previewPlanOrder,
  blockedReason,
  partitionReplan,
  seedsAfterCutoff,
  normalizePlanTitle,
} from "../lib/planning.mjs";

function baseState() {
  return {
    issues: [
      { number: 1, title: "Base", depends_on: [], wave: 0, delivery: { state: "merged" } },
      { number: 2, title: "Consumidor", depends_on: [1], wave: 1 },
      { number: 3, title: "Pendiente", depends_on: [4], wave: 1 },
      { number: 4, title: "Sin entregar", depends_on: [], wave: 0, delivery: { state: "waiting" } },
    ],
    tasks: [],
  };
}

test("previewPlanOrder separa listas y bloqueos sin mutar el estado", () => {
  const state = baseState();
  const before = JSON.parse(JSON.stringify(state));
  const plan = previewPlanOrder(state);
  assert.deepEqual(
    plan.ready.map((i) => i.number).sort((a, b) => a - b),
    [2, 4],
  );
  assert.deepEqual(
    plan.blocked.map((i) => i.number).sort((a, b) => a - b),
    [3],
  );
  assert.deepEqual(state, before, "la previsualización no muta el estado");
});

test("blockedReason cita la evidencia de entrega de la dependencia", () => {
  const state = baseState();
  const issue3 = state.issues.find((i) => i.number === 3);
  const reason = blockedReason(state, issue3);
  assert.match(reason, /#4/);
  assert.match(reason, /waiting/);
});

test("partitionReplan no duplica por id, título ni número", () => {
  const draft = [
    { id: "a", title: "Uno" },
    { id: "b", title: "Dos" },
    { title: "Tres" },
    { number: 9, title: "Cuatro" },
  ];
  const existing = [{ id: "a", number: 1, title: "Otro título" }, { title: "dos" }, 9];
  const { keep, remaining } = partitionReplan(draft, existing);
  assert.deepEqual(
    keep.map((i) => i.title),
    ["Uno", "Dos", "Cuatro"],
  );
  assert.deepEqual(
    remaining.map((i) => i.title),
    ["Tres"],
  );
});

test("seedsAfterCutoff devuelve solo semillas posteriores al corte", () => {
  const seeds = [
    { id: "seed1", text: "a" },
    { id: "seed2", text: "b" },
    { id: "seed3", text: "c" },
  ];
  assert.deepEqual(
    seedsAfterCutoff(seeds, "seed1").map((s) => s.id),
    ["seed2", "seed3"],
  );
  assert.equal(seedsAfterCutoff(seeds, "basura").length, 3);
  assert.equal(seedsAfterCutoff(seeds, "seed3").length, 0);
});

test("normalizePlanTitle colapsa espacios y mayúsculas", () => {
  assert.equal(normalizePlanTitle("  Hola   Mundo "), "hola mundo");
});
