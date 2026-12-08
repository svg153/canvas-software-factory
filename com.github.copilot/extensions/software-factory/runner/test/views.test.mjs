// #179 (GF-09): vistas primarias — árbol de épicas, camino crítico y resumen
// accionable. Núcleo puro (sin DOM).
import test from "node:test";
import assert from "node:assert/strict";
import {
  issueTree,
  criticalPath,
  nextActions,
  blockedReasonOf,
  leafProgress,
} from "../lib/views.mjs";

test("issueTree construye jerarquía por parent_id y cuenta huérfanos", () => {
  const issues = [
    { number: 1, title: "Épica" },
    { number: 2, title: "Fase", parent_id: 1 },
    { number: 3, title: "Hoja A", parent_id: 2 },
    { number: 4, title: "Hoja B", parent_id: 2 },
    { number: 5, title: "Huérfana", parent_id: 99 },
  ];
  const { roots, childrenOf, orphans } = issueTree(issues);
  assert.deepEqual(
    roots.map((i) => i.number),
    [1, 5],
  );
  assert.deepEqual(
    childrenOf.get(1).map((i) => i.number),
    [2],
  );
  assert.deepEqual(
    childrenOf.get(2).map((i) => i.number),
    [3, 4],
  );
  assert.equal(orphans, 1);
});

test("criticalPath elige el camino más largo por número de nodos", () => {
  const issues = [
    { number: 1, depends_on: [] },
    { number: 2, depends_on: [1] },
    { number: 3, depends_on: [2] },
    { number: 4, depends_on: [1] },
    { number: 5, depends_on: [4] },
  ];
  const cp = criticalPath(issues);
  assert.equal(cp.length, 3);
  assert.deepEqual(cp.path, [1, 2, 3]);
});

test("criticalPath es determinista con empate y no se cuelga con ciclos", () => {
  const tie = criticalPath([
    { number: 1, depends_on: [] },
    { number: 2, depends_on: [1] },
    { number: 3, depends_on: [1] },
  ]);
  assert.equal(tie.length, 2);
  assert.deepEqual(tie.path, [1, 2]);

  const cyclic = criticalPath([
    { number: 1, depends_on: [3] },
    { number: 2, depends_on: [1] },
    { number: 3, depends_on: [2] },
  ]);
  assert.ok(cyclic.length >= 1 && cyclic.path.length === new Set(cyclic.path).size);
});

test("nextActions expone próxima issue, slot activo y bloqueos con motivo", () => {
  const state = {
    issues: [
      { number: 1, title: "Base", depends_on: [], wave: 0, delivery: { state: "merged" } },
      { number: 2, title: "Consumo", depends_on: [1], wave: 1 },
      { number: 3, title: "Pendiente", depends_on: [4], wave: 1 },
      { number: 4, title: "Sin entregar", depends_on: [], wave: 0, delivery: { state: "waiting" } },
    ],
    tasks: [{ id: "t9", phase: "implement", status: "awaiting_agent", issue: { number: 4 } }],
  };
  const summary = nextActions(state);
  assert.equal(summary.active.issue, 4);
  assert.equal(summary.next.number, 2);
  const blocked3 = summary.blocked.find((b) => b.number === 3);
  assert.match(blocked3.reason, /#4/);
  assert.match(blocked3.reason, /waiting/);
});

test("blockedReasonOf devuelve null si no hay dependencias pendientes", () => {
  const state = { issues: [{ number: 1, delivery: { state: "merged" } }] };
  assert.equal(blockedReasonOf(state, { depends_on: [1] }), null);
});

test("leafProgress cuenta solo hojas entregadas", () => {
  const issues = [
    { number: 1, title: "Épica" },
    { number: 2, title: "Hoja A", parent_id: 1, delivery: { state: "merged" } },
    { number: 3, title: "Hoja B", parent_id: 1, delivery: { state: "waiting" } },
    { number: 4, title: "Suelta", delivery: { state: "merged" } },
  ];
  assert.deepEqual(leafProgress(issues), { done: 2, total: 3 });
});
