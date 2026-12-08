// #177 (GF-08): readiness de PRs y política de merge. Fija la clasificación,
// la regla de no-bypass (nunca --admin/--no-verify), el orden del PR train y la
// lectura inyectable (fail-closed).
import test from "node:test";
import assert from "node:assert/strict";
import {
  parsePrReadiness,
  classifyPrReadiness,
  planPrMerge,
  planPrTrain,
  planBehindRebase,
  isOwnedBranch,
  readPrReadiness,
  PR_READINESS_STATES,
} from "../lib/pr-readiness.mjs";

const json = (v) => JSON.stringify(v);

function info(over = {}) {
  return {
    number: 7,
    state: "OPEN",
    isDraft: false,
    mergedAt: null,
    baseRefName: "main",
    mergeCommit: null,
    reviewDecision: null,
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    checks: { pass: 2, fail: 0, pending: 0 },
    headRefOid: "task/issue-7",
    ...over,
  };
}

test("parsePrReadiness cuenta checks por estado y normaliza merged", () => {
  const p = parsePrReadiness(
    json({
      number: 9,
      state: "OPEN",
      mergedAt: null,
      statusCheckRollup: [
        { status: "COMPLETED", conclusion: "SUCCESS" },
        { status: "IN_PROGRESS", conclusion: null },
        { status: "COMPLETED", conclusion: "FAILURE" },
      ],
    }),
  );
  assert.deepEqual(p.checks, { pass: 1, fail: 1, pending: 1 });
  const merged = parsePrReadiness(
    json({ number: 9, state: "OPEN", mergedAt: "2026-01-01T00:00:00Z" }),
  );
  assert.equal(merged.state, "MERGED");
  assert.equal(parsePrReadiness("{bad"), null);
});

test("classifyPrReadiness separa cerrado, draft, conflicto, checks, review y ready", () => {
  assert.equal(classifyPrReadiness(info({ state: "MERGED" })).state, "merged");
  assert.equal(classifyPrReadiness(info({ state: "CLOSED" })).state, "closed");
  assert.equal(classifyPrReadiness(info({ isDraft: true })).state, "draft");
  assert.equal(classifyPrReadiness(info({ mergeable: "CONFLICTING" })).state, "conflict");
  assert.equal(
    classifyPrReadiness(info({ checks: { pass: 0, fail: 2, pending: 0 } })).state,
    "waiting_checks",
  );
  assert.equal(
    classifyPrReadiness(info({ checks: { pass: 0, fail: 0, pending: 1 } })).state,
    "waiting_checks",
  );
  assert.equal(
    classifyPrReadiness(info({ reviewDecision: "CHANGES_REQUESTED" })).state,
    "waiting_review",
  );
  assert.equal(
    classifyPrReadiness(info({ reviewDecision: "REVIEW_REQUIRED" })).state,
    "waiting_review",
  );
  assert.equal(classifyPrReadiness(info({ mergeStateStatus: "BEHIND" })).state, "behind");
  assert.equal(classifyPrReadiness(info({ mergeStateStatus: "BLOCKED" })).state, "waiting_review");
  assert.equal(classifyPrReadiness(info()).state, "ready");
  assert.equal(classifyPrReadiness(null).state, "unknown");
  assert.equal(
    classifyPrReadiness(info({ mergeable: "UNKNOWN", mergeStateStatus: "UNKNOWN" })).state,
    "unknown",
  );
});

test("classifyPrReadiness rechaza una base distinta de la objetivo", () => {
  const r = classifyPrReadiness(info({ baseRefName: "release" }), { targetBase: "main" });
  assert.equal(r.state, "unknown");
  assert.match(r.reason, /release/);
});

test("planPrMerge: manual por defecto, auto solo con opt-in, nunca admin", () => {
  const ready = classifyPrReadiness(info());
  const manual = planPrMerge(ready);
  assert.equal(manual.allowed, true);
  assert.equal(manual.mode, "manual");
  assert.deepEqual(manual.args, ["pr", "merge", "7", "--merge", "--delete-branch"]);
  const auto = planPrMerge(ready, { autoMerge: true });
  assert.equal(auto.mode, "auto");
  assert.ok(auto.args.includes("--auto"));
  for (const plan of [manual, auto]) {
    assert.equal(plan.args.includes("--admin"), false);
    assert.equal(plan.args.includes("--no-verify"), false);
  }
});

test("planPrMerge incluye --repo para no resolver el repo desde el cwd", () => {
  const ready = classifyPrReadiness(info());
  const manual = planPrMerge(ready, { repo: "org/repo" });
  assert.deepEqual(manual.args, [
    "pr",
    "merge",
    "7",
    "--merge",
    "--repo",
    "org/repo",
    "--delete-branch",
  ]);
  const auto = planPrMerge(ready, { repo: "org/repo", autoMerge: true });
  assert.ok(auto.args.includes("--repo"));
  assert.equal(auto.args[auto.args.indexOf("--repo") + 1], "org/repo");
  // Un repo inválido no se inyecta (no se construyen args raros).
  const invalid = planPrMerge(ready, { repo: "-bad/repo" });
  assert.equal(invalid.args.includes("--repo"), false);
});

test("planPrMerge rechaza PRs no listos (fail-closed)", () => {
  for (const state of PR_READINESS_STATES) {
    if (state === "ready") continue;
    const plan = planPrMerge({ state, pr: 7 });
    assert.equal(plan.allowed, false, `estado ${state} no debe ser mergeable`);
  }
  assert.equal(planPrMerge({ state: "ready", pr: null }).allowed, false);
});

test("isOwnedBranch solo acepta ramas de la fábrica", () => {
  assert.equal(isOwnedBranch("task/issue-42"), true);
  assert.equal(isOwnedBranch("sf/issue-42"), true);
  assert.equal(isOwnedBranch("rescue/sync-2026"), false);
  assert.equal(isOwnedBranch("feature/user-work"), false);
  assert.equal(isOwnedBranch("main"), false);
  assert.equal(isOwnedBranch(""), false);
});

test("planBehindRebase solo rebasa ramas propias detrás de la base", () => {
  const owned = planBehindRebase({ state: "behind", head: "task/issue-7" });
  assert.equal(owned.action, "rebase");
  assert.deepEqual(owned.args, ["push", "--force-with-lease"]);
  assert.equal(planBehindRebase({ state: "behind", head: "feature/user" }).action, "none");
  assert.equal(planBehindRebase({ state: "ready", head: "task/issue-7" }).action, "none");
});

test("planPrTrain ordena por ola, número y antigüedad y excluye cerrados", () => {
  const prs = [
    { number: 30, status: "open", recorded_at: "2026-01-02" },
    { number: 10, status: "open", recorded_at: "2026-01-03" },
    { number: 20, status: "open", recorded_at: "2026-01-01" },
    { number: 99, status: "merged" },
    { number: 98, status: "closed" },
  ];
  const issueByPr = new Map([
    [30, { number: 3, wave: 0 }],
    [10, { number: 1, wave: 1 }],
    [20, { number: 2, wave: 1 }],
  ]);
  assert.deepEqual(
    planPrTrain(prs, { issueByPr }).map((p) => p.number),
    [30, 10, 20],
  );
});

test("readPrReadiness usa gh inyectado y degrada a unknown si falla", async () => {
  const ok = await readPrReadiness("o/r", 7, {
    runGh: async () =>
      json({
        number: 7,
        state: "OPEN",
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
        statusCheckRollup: [],
      }),
  });
  assert.equal(ok.state, "ready");
  const bad = await readPrReadiness("o/r", 7, {
    runGh: async () => {
      throw new Error("API caída");
    },
  });
  assert.equal(bad.state, "unknown");
  assert.equal(planPrMerge({ ...bad, pr: 7 }).allowed, false);
});
