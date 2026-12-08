// #175 (GF-12): relaciones no bloqueantes. Fija la invariante: relates-to y
// duplicate NUNCA alteran el orden topológico ni liberan dependencias.
import test from "node:test";
import assert from "node:assert/strict";
import {
  normalizeRelations,
  attachRelations,
  relationAffectsScheduling,
  relationSatisfiesDependency,
  discoverRelationCapability,
  RELATION_KINDS,
} from "../lib/relations.mjs";
import { rebuildGraph, depSatisfied } from "../lib/graph.mjs";

test("normalizeRelations conserva solo kinds conocidos y marca no-scheduling", () => {
  const { relations, dropped } = normalizeRelations(
    [
      { kind: "relates_to", number: 2 },
      { kind: "duplicate", number: 3 },
      { kind: "blocks", number: 4 },
      { kind: "relates_to", number: "x" },
      { kind: "relates_to", number: 1 }, // self-loop
      { kind: "relates_to", number: 2 }, // duplicada
    ],
    { slug: "o/r", selfNumber: 1 },
  );
  assert.deepEqual(
    relations.map((r) => `${r.kind}#${r.number}`),
    ["relates_to#2", "duplicate#3"],
  );
  assert.ok(relations.every((r) => r.scheduling === false));
  assert.ok(relations.every((r) => r.cross_repo === false));
  assert.equal(dropped.length, 3);
  assert.deepEqual([...RELATION_KINDS].sort(), ["duplicate", "relates_to"]);
});

test("normalizeRelations detecta cross-repo y no admite mapeos canónicos como aristas", () => {
  const { relations, dropped } = normalizeRelations(
    [
      { kind: "relates_to", number: 9, repo: "other/repo" },
      { kind: "duplicate", number: 10, canonical: true },
    ],
    { slug: "o/r", selfNumber: 1 },
  );
  assert.equal(relations.length, 1);
  assert.equal(relations[0].cross_repo, true);
  assert.equal(relations[0].repo, "other/repo");
  assert.equal(relations[0].scheduling, false);
  assert.ok(dropped.some((d) => /canónico/.test(d.reason)));
});

test("las relaciones nunca afectan al scheduling ni satisfacen dependencias", () => {
  assert.equal(relationAffectsScheduling("relates_to"), false);
  assert.equal(relationAffectsScheduling("duplicate"), false);
  assert.equal(relationSatisfiesDependency(), false);
});

test("attachRelations rellena relations sin tocar depends_on", () => {
  const state = { issues: [{ number: 1, depends_on: [], wave: 0 }] };
  const res = attachRelations(state, { 1: [{ kind: "relates_to", number: 2 }] }, { slug: "o/r" });
  assert.equal(res.changed, 1);
  assert.deepEqual(state.issues[0].depends_on, []);
  assert.equal(state.issues[0].relations.length, 1);
  assert.equal(state.issues[0].relations[0].scheduling, false);
});

test("rebuildGraph ignora relations: el grafo solo usa depends_on", () => {
  const state = {
    issues: [
      { number: 1, depends_on: [], relations: [{ kind: "relates_to", number: 2 }] },
      { number: 2, depends_on: [] },
    ],
  };
  rebuildGraph(state);
  assert.deepEqual(
    state.issues.map((i) => i.wave),
    [0, 0],
  );
  assert.deepEqual(
    state.issues.map((i) => i.depends_on),
    [[], []],
  );
});

test("un duplicate cerrado no libera una dependencia (solo merge verificado)", () => {
  const state = {
    issues: [{ number: 2, depends_on: [], delivery: { state: "failed" } }],
    tasks: [],
  };
  assert.equal(depSatisfied(state, 2), false);
});

test("discoverRelationCapability degrada explícitamente a no soportado", async () => {
  const r = await discoverRelationCapability({});
  assert.equal(r.supported, false);
  assert.equal(r.relations, false);
  assert.match(r.note, /relates-to/);
});
