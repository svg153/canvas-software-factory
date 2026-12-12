// Issue #416 acceptance tests: approved structural intent across Discover, Plan,
// Grill, Implement and Review. Pure functions only — no network, no CLI, no LLM.
// The five public fixtures under .github/projections/intent-fixtures/ encode the
// required scenarios (human-approved objective, unexpected structural change,
// semantic-only blind spot, negative rule, stale plan) with expect blocks; digests
// are always computed at runtime, never hardcoded.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  PLAN_VERSION,
  MAX_CANDIDATES,
  MAX_HISTORY_ROUNDS,
  planDigest,
  discoverCandidates,
  buildIntentPlan,
  grillIntent,
  checkInvariantScope,
  compareIntent,
  reviewIntent,
} from "../lib/projection-intent.mjs";

const here = fileURLToPath(import.meta.url);
const fixtureDir = resolve(here, "..", "..", "..", "..", "..", "..", ".github", "projections", "intent-fixtures");
const loadFixture = (name) => JSON.parse(readFileSync(resolve(fixtureDir, name), "utf8"));

const base = "a".repeat(40);
const head = "b".repeat(40);
const NOW = new Date("2026-12-13T00:00:00.000Z");

function buildApprovedPlan(fx, targetKey = "target") {
  const built = buildIntentPlan({
    objective: fx.objective,
    projectionId: fx.projectionId,
    base: fx.base,
    head: fx.head,
    target: fx[targetKey],
    invariantScope: fx.invariantScope,
    knownUnknowns: fx.knownUnknowns,
  });
  assert.equal(built.status, "planned");
  return built;
}

function grillFixture(fx, built, extra = {}) {
  return grillIntent({
    plan: built,
    approval: { ...fx.approval, digest: built.planDigest },
    now: NOW,
    ...extra,
  });
}

// --- Fixture: human-approved intent (happy path) --------------------------------

test("fixture approved-intent: discover, plan, grill, implement and review all pass", () => {
  const fx = loadFixture("approved-intent.json");

  const discover = discoverCandidates({ history: fx.discover.history, definitions: fx.discover.definitions });
  assert.equal(discover.status, fx.discover.expect.status);
  assert.equal(discover.partial, fx.discover.expect.partial);
  assert.deepEqual(discover.candidates.map((c) => c.id), fx.discover.expect.candidateIds);
  assert.match(discover.policy, /at most 3 projection IDs/);

  const built = buildApprovedPlan(fx);
  assert.equal(built.version, PLAN_VERSION);
  assert.equal(built.blindSpots.length, 2);

  const grilled = grillFixture(fx, built);
  assert.equal(grilled.status, fx.expect.grill);
  assert.equal(grilled.stale, false);
  assert.equal(grilled.evidence.kind, "structural-intent-approval");
  assert.equal(grilled.evidence.planDigest, built.planDigest);
  assert.equal(grilled.evidence.actor, "owner");
  assert.equal(grilled.evidence.at, "2026-12-13T00:00:00.000Z");
  assert.equal(grilled.artifactPlan, null); // no pr/repo supplied: evidence only

  const implemented = compareIntent({ current: fx.current, planned: built, built: fx.built });
  assert.equal(implemented.status, fx.expect.implement);
  assert.equal(implemented.requiredDeltaCount, fx.expect.requiredDeltaCount);
  assert.equal(implemented.plannedVsBuilt.count, 0);
  assert.equal(implemented.invariants.status, "preserved");
  assert.equal(implemented.advisoryOnly, true);

  const reviewed = reviewIntent({
    planDigest: built.planDigest,
    observedDigest: built.planDigest,
    base: fx.base,
    head: fx.head,
    trustedRules: fx.trustedRules,
  });
  assert.equal(reviewed.status, fx.expect.review);
  assert.equal(reviewed.mergeAuthority, "external");
});

// --- Fixture: intentionally unexpected structural change --------------------------

test("fixture unexpected-structural-change: implement reports the exact deviation", () => {
  const fx = loadFixture("unexpected-structural-change.json");
  const built = buildApprovedPlan(fx);
  assert.equal(grillFixture(fx, built).status, fx.expect.grill);

  const implemented = compareIntent({ current: fx.current, planned: built, built: fx.built });
  assert.equal(implemented.status, fx.expect.implement);
  assert.equal(implemented.plannedVsBuilt.count, fx.expect.plannedVsBuiltCount);
  assert.deepEqual(
    [...implemented.plannedVsBuilt.changes].sort((a, b) => (a.collection + a.id).localeCompare(b.collection + b.id)),
    [...fx.expect.plannedVsBuiltChanges].sort((a, b) => (a.collection + a.id).localeCompare(b.collection + b.id))
  );
  assert.equal(implemented.invariants.status, fx.expect.invariants);
});

// --- Fixture: semantic-only blind spot --------------------------------------------

test("fixture semantic-blindspot: topology match despite rewritten semantics, blind spots declared", () => {
  const fx = loadFixture("semantic-blindspot.json");
  const built = buildApprovedPlan(fx);
  assert.equal(grillFixture(fx, built).status, fx.expect.grill);
  assert.ok(fx.knownUnknowns.some((u) => u.includes("semantic")));
  assert.ok(built.plan.knownUnknowns.includes("topology comparison cannot detect semantic-only changes"));

  const implemented = compareIntent({ current: fx.current, planned: built, built: fx.built });
  assert.equal(implemented.status, fx.expect.implement);
  assert.equal(implemented.plannedVsBuilt.count, fx.expect.plannedVsBuiltCount);
  assert.equal(implemented.invariants.status, fx.expect.invariants);
  assert.equal(implemented.blindSpots.length, fx.expect.blindSpotsDeclared);
  assert.equal(implemented.advisoryOnly, true);
  assert.match(implemented.policy, /Semantic-only rewrites are a documented blind spot/);
});

// --- Fixture: negative rule (invariant violation) -----------------------------------

test("fixture negative-rule: invariant removal is caught exhaustively and fails the verdict", () => {
  const fx = loadFixture("negative-rule.json");
  const built = buildApprovedPlan(fx);
  assert.equal(grillFixture(fx, built).status, fx.expect.grill);

  const implemented = compareIntent({ current: fx.current, planned: built, built: fx.built });
  assert.equal(implemented.status, fx.expect.implement);
  assert.equal(implemented.invariants.status, fx.expect.invariants);
  assert.deepEqual(implemented.invariants.violations, [fx.expect.invariantViolation]);
});

// --- Fixture: stale plan (rewritten after approval) -----------------------------------

test("fixture stale-plan: rewritten plan invalidates the approval and blocks review", () => {
  const fx = loadFixture("stale-plan.json");
  const approved = buildApprovedPlan(fx, "targetApproved");
  const rewritten = buildApprovedPlan(fx, "targetRewritten");
  assert.notEqual(approved.planDigest, rewritten.planDigest);

  const grilled = grillFixture(fx, approved, { currentDigest: rewritten.planDigest });
  assert.equal(grilled.status, fx.expect.grill);
  assert.equal(grilled.stale, fx.expect.grillStale);
  assert.equal(grilled.evidence, null);
  assert.ok(grilled.reasons.some((r) => /stale/i.test(r)));
  assert.match(grilled.policy, /never rewritten or silently re-bound/);

  const reviewed = reviewIntent({
    planDigest: approved.planDigest,
    observedDigest: rewritten.planDigest,
    base: fx.base,
    head: fx.head,
    trustedRules: fx.trustedRules,
  });
  assert.equal(reviewed.status, fx.expect.review);
  assert.ok(reviewed.reasons.some((r) => fx.expect.reviewReasonsIncludeDigest ? /differs from the approved digest/i.test(r) : false));
});

// --- Discover: bounds, sorting and no auto-selection -----------------------------------

test("discoverCandidates rejects invalid limits and inputs", () => {
  assert.throws(() => discoverCandidates({ limit: 0 }), /limit/);
  assert.throws(() => discoverCandidates({ limit: MAX_CANDIDATES + 1 }), /limit/);
  assert.throws(() => discoverCandidates({ limit: 1.5 }), /limit/);
  assert.throws(() => discoverCandidates({ history: "nope" }), /history/);
  assert.throws(() => discoverCandidates({ definitions: 7 }), /definitions/);
});

test("discoverCandidates dedupes, sorts, keeps latest status and reports partial windows", () => {
  const history = [];
  for (let round = 1; round <= MAX_HISTORY_ROUNDS + 5; round += 1) {
    history.push({ round, projections: [{ id: "factory-ci", status: "complete" }, { id: "agent-topology", status: "incomplete" }] });
  }
  history[0].projections.push({ id: "older-round-candidate", status: "complete" });
  const r = discoverCandidates({ history, definitions: [{ id: "factory-pipeline" }, { id: "!!bad" }], limit: 3 });
  assert.equal(r.status, "ok");
  assert.equal(r.partial, true); // 23 rounds + 5th candidate beyond cap
  assert.deepEqual(r.candidates.map((c) => c.id), ["agent-topology", "factory-ci", "factory-pipeline"]);
  const ci = r.candidates.find((c) => c.id === "factory-ci");
  assert.equal(ci.lastRound, MAX_HISTORY_ROUNDS); // window keeps only the first 20 rounds
  assert.equal(ci.lastStatus, "complete");
  assert.deepEqual(ci.sources, ["history"]);
  assert.equal(r.bounded.historyWindow, MAX_HISTORY_ROUNDS);
});

test("discoverCandidates returns empty status and selects nothing on empty input", () => {
  const r = discoverCandidates({});
  assert.equal(r.status, "empty");
  assert.deepEqual(r.candidates, []);
  assert.equal(r.partial, false);
});

// --- Plan: fail-closed validation -------------------------------------------------------

test("buildIntentPlan rejects executable content, unknown invariants, duplicates and bad targets", () => {
  const fx = loadFixture("approved-intent.json");
  const good = {
    objective: fx.objective, projectionId: fx.projectionId, base: fx.base, head: fx.head,
    target: fx.target, invariantScope: fx.invariantScope, knownUnknowns: fx.knownUnknowns,
  };

  const script = buildIntentPlan({ ...good, objective: "do it <script>steal</script>" });
  assert.equal(script.status, "invalid-plan");
  assert.equal(script.planDigest, null);

  const missing = buildIntentPlan({ ...good, invariantScope: ["runner", "ghost-entity"] });
  assert.equal(missing.status, "invalid-plan");
  assert.ok(missing.reasons.some((r) => r.includes("ghost-entity")));

  const dup = buildIntentPlan({ ...good, invariantScope: ["runner", "runner"] });
  assert.equal(dup.status, "invalid-plan");

  const badTarget = buildIntentPlan({ ...good, target: { protocolVersion: 0, schema: "graph/v0", presence: "absent", entities: [], relationships: [] } });
  assert.equal(badTarget.status, "invalid-plan");
  assert.ok(badTarget.reasons.some((r) => /graph\/v0/.test(r)));

  const badSha = buildIntentPlan({ ...good, base: "not-a-sha" });
  assert.equal(badSha.status, "invalid-plan");

  const planned = buildIntentPlan(good);
  assert.equal(planned.status, "planned");
  assert.deepEqual(planned.plan.invariantScope, ["gh", "runner"]); // normalized, sorted
});

test("planDigest is deterministic across key order and sensitive to any content change", () => {
  const a = { version: PLAN_VERSION, objective: "x", knownUnknowns: ["u"], invariantScope: ["b", "a"] };
  const b = { invariantScope: ["b", "a"], knownUnknowns: ["u"], objective: "x", version: PLAN_VERSION };
  assert.equal(planDigest(a), planDigest(b));
  assert.notEqual(planDigest(a), planDigest({ ...a, objective: "y" }));
  assert.notEqual(planDigest(a), planDigest({ ...a, invariantScope: ["a", "b"] }));
  assert.throws(() => planDigest(null));
});

// --- Grill: explicit approval, digest binding, no auto-rewrite ---------------------------

test("grillIntent rejects silence, implicit approval and malformed approval records", () => {
  const fx = loadFixture("approved-intent.json");
  const built = buildApprovedPlan(fx);

  assert.equal(grillIntent({ plan: built, approval: undefined }).status, "invalid");
  assert.equal(grillIntent({ plan: built, approval: null }).status, "invalid");
  assert.equal(grillIntent({ plan: null, approval: fx.approval }).status, "invalid");

  const implicit = grillIntent({ plan: built, approval: { ...fx.approval, approved: false, digest: built.planDigest }, now: NOW });
  assert.equal(implicit.status, "rejected");
  assert.equal(implicit.stale, false);
  assert.equal(implicit.evidence, null);

  const noActor = grillIntent({ plan: built, approval: { approved: true, digest: built.planDigest }, now: NOW });
  assert.equal(noActor.status, "rejected");

  const badDate = grillIntent({ plan: built, approval: { ...fx.approval, digest: built.planDigest, at: "not-a-date" }, now: NOW });
  assert.equal(badDate.status, "rejected");
});

test("grillIntent detects digest mismatch and stale plans without rewriting", () => {
  const fx = loadFixture("approved-intent.json");
  const built = buildApprovedPlan(fx);
  const otherDigest = planDigest({ ...built.plan, objective: "different" });

  const mismatch = grillIntent({ plan: built, approval: { ...fx.approval, digest: otherDigest }, now: NOW });
  assert.equal(mismatch.status, "digest-mismatch");
  assert.equal(mismatch.stale, true);

  const stale = grillIntent({ plan: built, approval: { ...fx.approval, digest: built.planDigest }, currentDigest: otherDigest, now: NOW });
  assert.equal(stale.status, "digest-mismatch");
  assert.equal(stale.stale, true);
  assert.equal(stale.evidence, null);
});

test("grillIntent emits bounded work-order evidence and a compact versioned Issue Artifact plan", () => {
  const fx = loadFixture("approved-intent.json");
  const built = buildApprovedPlan(fx);
  const grilled = grillIntent({
    plan: built,
    approval: { ...fx.approval, digest: built.planDigest },
    pr: 416,
    repo: "svg153/canvas-software-factory",
    now: NOW,
  });
  assert.equal(grilled.status, "approved");
  assert.equal(grilled.artifactPlan.delivery, "native-issue-artifact");
  assert.equal(grilled.artifactPlan.dryRun, true);
  assert.equal(grilled.artifactPlan.name, "projections-evidence-pr-416-v2026-12-13T00-00-00-000.md");
  assert.ok(grilled.artifactPlan.body.includes(built.planDigest));
  assert.ok(grilled.artifactPlan.body.includes("owner"));

  const bad = grillIntent({
    plan: built,
    approval: { ...fx.approval, digest: built.planDigest },
    pr: 0,
    now: NOW,
  });
  assert.equal(bad.status, "invalid"); // fail-closed, never a silent swallow
  assert.ok(bad.reasons.some((r) => r.includes("artifact plan inputs invalid")));
});

// --- Invariant scope: exhaustive negative-rule check --------------------------------------

test("checkInvariantScope reports preserved, violated and incomplete outcomes", () => {
  const fx = loadFixture("approved-intent.json");
  const neg = loadFixture("negative-rule.json");
  const target = fx.target;
  assert.equal(checkInvariantScope(target, fx.built, ["runner", "gh"]).status, "preserved");

  // gh is removed in the negative-rule built graph; the scan is exhaustive.
  const violated = checkInvariantScope(neg.target, neg.built, ["gh", "missing-entity"]);
  assert.equal(violated.status, "violated");
  assert.deepEqual(violated.violations, [
    { id: "gh", status: "removed" },
    { id: "missing-entity", status: "not-in-planned-target" },
  ]);

  const kindChanged = checkInvariantScope(target, { ...fx.built, entities: fx.built.entities.map((e) => (e.id === "runner" ? { ...e, kind: "script" } : e)) }, ["runner"]);
  assert.equal(kindChanged.status, "violated");
  assert.deepEqual(kindChanged.violations, [{ id: "runner", status: "modified" }]);

  assert.equal(checkInvariantScope({ bad: true }, fx.built, ["runner"]).status, "incomplete");
  assert.equal(checkInvariantScope(target, { ...fx.built, schema: "dag/v0" }, ["runner"]).status, "incomplete");
});

// --- Implement: compare verdicts and completeness ------------------------------------------

test("compareIntent is incomplete for malformed planned or built graphs and never false-clears", () => {
  const fx = loadFixture("approved-intent.json");
  const built = buildApprovedPlan(fx);

  const noPlan = compareIntent({ current: fx.current, planned: null, built: fx.built });
  assert.equal(noPlan.status, "incomplete");

  const missingCurrent = compareIntent({ current: null, planned: built, built: fx.built });
  assert.equal(missingCurrent.status, "incomplete");
  assert.equal(missingCurrent.requiredDeltaCount, null);

  const badBuilt = compareIntent({ current: fx.current, planned: built, built: { schema: "graph/v0" } });
  assert.equal(badBuilt.status, "incomplete");
});

// --- Review: digest + binding + trusted rules, advisory only ---------------------------------

test("reviewIntent blocks missing digests, binding drift and absent trusted rules", () => {
  const fx = loadFixture("approved-intent.json");
  const built = buildApprovedPlan(fx);
  const good = { planDigest: built.planDigest, observedDigest: built.planDigest, base: fx.base, head: fx.head, trustedRules: fx.trustedRules };

  assert.equal(reviewIntent(good).status, "approved");
  assert.equal(reviewIntent({ ...good, observedDigest: null }).status, "blocked");
  assert.equal(reviewIntent({ ...good, base: "not-a-sha", head: fx.head }).status, "blocked");
  assert.equal(reviewIntent({ ...good, trustedRules: [] }).status, "blocked");
  assert.equal(reviewIntent({ ...good, trustedRules: ["x".repeat(201)] }).status, "blocked");

  const approved = reviewIntent(good);
  assert.equal(approved.advisoryOnly, true);
  assert.equal(approved.mergeAuthority, "external"); // merge authority stays external (#416)
});