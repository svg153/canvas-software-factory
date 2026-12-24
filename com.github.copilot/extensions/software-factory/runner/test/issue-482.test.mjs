// #482: las issues cerradas en GitHub no deben seguir reclamables. Fija tres
// piezas del fix: la evidencia registra el estado de la issue (`issueState`),
// `unclaimedIssues` descarta las cerradas, y el refresh puede cubrir issues
// reclamables vía `extraNumbers` además de las referenciadas en `depends_on`.
import test from "node:test";
import assert from "node:assert/strict";
import { classifyDelivery, selectDeliveryTargets, refreshDeliveryEvidence } from "../lib/delivery.mjs";
import { unclaimedIssues, claimableIssues } from "../lib/graph.mjs";

const json = (v) => JSON.stringify(v);

test("classifyDelivery registra el estado GitHub de la issue en la evidencia (#482)", () => {
  assert.equal(
    classifyDelivery({ issue: { state: "closed", stateReason: "completed" }, prs: [] }).issueState,
    "closed",
  );
  assert.equal(classifyDelivery({ issue: { state: "open" }, prs: [] }).issueState, "open");
  assert.equal(classifyDelivery({ issue: {}, prs: [] }).issueState, null);
  // Cerrada sin merge sigue siendo `blocked` para dependientes, pero ya no es
  // claimable: el gate usa issueState, no solo state.
  const closed = classifyDelivery({
    issue: { state: "closed", stateReason: "not_planned" },
    prs: [],
    targetBase: "main",
  });
  assert.equal(closed.state, "failed");
  assert.equal(closed.issueState, "closed");
});

test("unclaimedIssues descarta issues con evidencia issueState closed (#482)", () => {
  const state = {
    issues: [
      { number: 1, title: "A" }, // sin evidencia: reclamable
      { number: 2, title: "B", delivery: { state: "blocked", issueState: "closed" } },
      { number: 3, title: "C", delivery: { state: "failed", issueState: "closed" } },
      { number: 4, title: "D", delivery: { state: "open", issueState: "open" } }, // open: reclamable
      { number: 5, title: "E", delivery: { state: "merged", issueState: "closed" } },
    ],
    tasks: [],
  };
  assert.deepEqual(unclaimedIssues(state).map((i) => i.number), [1, 4]);
  assert.deepEqual(claimableIssues(state).map((i) => i.number), [1, 4]);
});

test("selectDeliveryTargets añade números extra a los referenciados y respeta maxIssues (#482)", () => {
  const issues = [
    { number: 1, depends_on: [2] },
    { number: 2, depends_on: [] },
    { number: 3, depends_on: [] },
    { number: 4, depends_on: [] },
  ];
  assert.deepEqual(selectDeliveryTargets(issues, { extraNumbers: new Set([3]) }).map((i) => i.number), [2, 3]);
  assert.deepEqual(selectDeliveryTargets(issues, { extraNumbers: [3, 4] }).map((i) => i.number), [2, 3, 4]);
  assert.deepEqual(selectDeliveryTargets(issues).map((i) => i.number), [2]);
  assert.deepEqual(selectDeliveryTargets(issues, { maxIssues: 1 }).map((i) => i.number), [2]);
  assert.deepEqual(
    selectDeliveryTargets(issues, { maxIssues: 2, extraNumbers: new Set([3, 4]) }).map((i) => i.number),
    [2, 3],
    "el cap se aplica tras la unión y ordena por número",
  );
});

test("refreshDeliveryEvidence con extraNumbers cubre issues no-referenciadas y persiste issueState (#482)", async () => {
  const state = {
    issues: [
      { number: 1, depends_on: [] }, // no es objetivo de ninguna dependencia
      { number: 2, depends_on: [] },
    ],
    tasks: [],
  };
  const runGh = async (args) => {
    if (args[0] === "issue") {
      return json({ state: "CLOSED", stateReason: "not_planned", closedByPullRequestsReferences: [] });
    }
    return json({ number: 0, state: "NONE" });
  };
  const res = await refreshDeliveryEvidence(state, {
    slug: "o/r",
    runGh,
    targetBase: "main",
    extraNumbers: new Set([1]),
    now: () => "2026-12-13T00:00:00Z",
  });
  assert.equal(res.checked, 1, "solo la issue extra se refresca");
  assert.equal(state.issues[0].delivery.state, "failed");
  assert.equal(state.issues[0].delivery.issueState, "closed");
  assert.equal(state.issues[1].delivery, undefined);
  // Con la evidencia fresca, el gate de implement ya no la reclama.
  assert.deepEqual(unclaimedIssues(state).map((i) => i.number), [2]);
});