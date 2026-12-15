// Issue #364 acceptance tests: deterministic fixtures, provider absent, unsafe
// trust, stale head, dedupe, dry-run artifact bounds, convergence/budget safety.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { runDryRun, parseDryRunArgs } from "../../../../../tools/projections-dry-run.mjs";
import { collectRoundProjections, clampTimeoutMs } from "../lib/projections.mjs";

const repo = "example/test";
const base = "a".repeat(40);
const head = "b".repeat(40);
const pull = { base: { sha: base, repo: { full_name: repo } }, head: { sha: head } };
const snap = (entities) => ({ extraction: { entities, relationships: [] } });
const noChangeDoc = {
  format: "projections.comparison",
  before: snap([{ id: "job:build" }]),
  after: snap([{ id: "job:build" }]),
  comparison: { changes: [{ id: "job:build", status: "unchanged" }] },
};
const workflowChangeDoc = {
  format: "projections.comparison",
  before: snap([{ id: "job:build" }]),
  after: snap([{ id: "job:deploy", permissions: "write" }]),
  comparison: { changes: [{ id: "job:deploy", status: "modified" }] },
};
const makeFixture = (overrides = {}) => ({
  pull,
  version: "projections 0.4.0",
  definitions: { "factory-ci": "name: factory-ci\njobs: validate" },
  comparisons: { "factory-ci": noChangeDoc },
  ...overrides,
});

test("stub dry run with no workflow change is conclusive, digest-bound and advisory", async () => {
  const { artifact, serialized, exitCode } = await runDryRun({
    repo,
    pr: 438,
    ids: ["factory-ci"],
    fixture: makeFixture(),
  });
  assert.equal(exitCode, 0);
  assert.equal(artifact.summary.status, "no-structural-change");
  assert.equal(artifact.advisoryOnly, true);
  assert.equal(artifact.schemaVersion, "projections-dry-run/v1");
  const digest = artifact.reviews[0].projections[0].definitionDigest;
  assert.match(digest, /^[0-9a-f]{64}$/);
  // Raw extraction payload never leaves the harness.
  assert.ok(!serialized.includes('"entities"'));
  assert.ok(!serialized.includes('"relationships"'));
});

test("stub dry run detects a known workflow change with bounded sample", async () => {
  const { artifact, exitCode } = await runDryRun({
    repo,
    pr: 438,
    ids: ["factory-ci"],
    fixture: makeFixture({ comparisons: { "factory-ci": workflowChangeDoc } }),
  });
  assert.equal(exitCode, 0);
  assert.equal(artifact.summary.status, "findings");
  const changed = artifact.reviews[0].projections[0].counts;
  assert.equal(changed.modified, 1);
  assert.ok(
    artifact.reviews[0].projections[0].sample.some(
      (s) => s.id === "job:deploy" && s.status === "modified",
    ),
  );
});

test("provider absent is explicit incomplete evidence, never clear", async () => {
  const { artifact, exitCode } = await runDryRun({
    repo,
    pr: 438,
    ids: ["factory-ci"],
    fixture: makeFixture({ version: undefined }),
  });
  assert.equal(exitCode, 3);
  assert.equal(artifact.summary.status, "incomplete");
  assert.match(artifact.summary.reason, /not installed/);
  assert.equal(artifact.summary.providerVersion, null);
  assert.deepEqual(artifact.reviews[0].projections, []);
});

test("malformed comparison document stays incomplete", async () => {
  const { artifact, exitCode } = await runDryRun({
    repo,
    pr: 438,
    ids: ["factory-ci"],
    fixture: makeFixture({ comparisons: { "factory-ci": { format: "wrong" } } }),
  });
  assert.equal(exitCode, 3);
  assert.equal(artifact.summary.status, "incomplete");
  assert.match(artifact.reviews[0].projections[0].reason, /invalid comparison document/);
});

test("timeout is classified explicitly and never passes", async () => {
  const timeoutErr = Object.assign(new Error("projections compare timed out"), {
    killed: true,
    signal: "SIGTERM",
  });
  const { artifact, exitCode } = await runDryRun({
    repo,
    pr: 438,
    ids: ["factory-ci"],
    fixture: makeFixture(),
    run: async (bin, args) => {
      if (args[0] === "--version") return "projections 0.4.0";
      if (bin === "git") return "";
      throw timeoutErr;
    },
    runGh: async () => JSON.stringify(pull),
  });
  assert.equal(exitCode, 3);
  assert.equal(artifact.summary.status, "incomplete");
  assert.equal(artifact.summary.projectionStatuses[0].reason, "projection comparison timed out");
});

test("stale head revalidation drops projections to incomplete", async () => {
  let ghCalls = 0;
  const { artifact, exitCode } = await runDryRun({
    repo,
    pr: 438,
    ids: ["factory-ci"],
    fixture: makeFixture(),
    runGh: async () => {
      ghCalls++;
      return JSON.stringify(ghCalls === 1 ? pull : { ...pull, head: { sha: "c".repeat(40) } });
    },
  });
  assert.equal(exitCode, 3);
  assert.equal(artifact.summary.status, "incomplete");
  assert.match(artifact.summary.reason, /PR revisions changed during extraction/);
  assert.deepEqual(artifact.reviews[0].projections, []);
});

test("dry run never installs, downloads or requests trust", async () => {
  const calls = [];
  const record = (sink) => async (bin, args) => {
    sink.push({ bin, args });
    if (bin === "git") return "";
    if (args[0] === "--version") return "projections 0.4.0";
    return JSON.stringify(noChangeDoc);
  };
  await runDryRun({
    repo,
    pr: 438,
    ids: ["factory-ci"],
    fixture: makeFixture(),
    run: record(calls),
    runGh: async () => JSON.stringify(pull),
  });
  for (const call of calls) {
    assert.ok(
      ["projections", "gh-projections", "git"].includes(call.bin),
      "unexpected binary " + call.bin,
    );
    assert.ok(!call.args.includes("--trust"), "must not request trust");
    assert.ok(
      !call.args.some((a) => /install|download/i.test(String(a))),
      "must not install or download",
    );
  }
});

test("collect clamps the timeout window and stays bounded", () => {
  assert.equal(clampTimeoutMs(undefined), 25_000);
  assert.equal(clampTimeoutMs(500), 25_000);
  assert.equal(clampTimeoutMs("30000"), 25_000);
  assert.equal(clampTimeoutMs(200_000), 150_000);
  assert.equal(clampTimeoutMs(30_000), 30_000);
});

test("dry run passes the clamped timeout into the collector", async () => {
  let seen;
  const { exitCode } = await runDryRun({
    repo,
    pr: 1,
    ids: ["factory-ci"],
    timeoutMs: 10,
    collect: async (opts) => {
      seen = opts.timeoutMs;
      return { status: "no-structural-change", projections: [] };
    },
  });
  assert.equal(seen, 25_000);
  assert.equal(exitCode, 0);
});

test("dry run validates usage and repository/PR shapes", async () => {
  assert.throws(() => parseDryRunArgs(["--pr", "1"]), /--repo must be owner\/name/);
  assert.throws(
    () => parseDryRunArgs(["--repo", repo, "--pr", "0"]),
    /--pr must be a positive integer/,
  );
  assert.throws(
    () => parseDryRunArgs(["--repo", repo, "--pr", "1", "--timeout", "10"]),
    /--timeout/,
  );
  assert.deepEqual(parseDryRunArgs(["--repo", repo, "--pr", "1"]).ids, ["factory-ci"]);
  await assert.rejects(
    () => runDryRun({ repo: "not a repo", pr: 1, ids: ["factory-ci"], fixture: makeFixture() }),
    /Invalid repository or PR/,
  );
});

test("dry run writes at most one bounded artifact when --out is set", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "sf-364-artifact-"));
  try {
    const out = path.join(dir, "artifact.json");
    const first = await runDryRun({
      repo,
      pr: 438,
      ids: ["factory-ci"],
      fixture: makeFixture(),
      out,
    });
    const file = await readFile(out, "utf8");
    assert.deepEqual(JSON.parse(file), first.artifact);
    assert.ok(Buffer.byteLength(file) < 1_000_000);
    const again = await runDryRun({ repo, pr: 438, ids: ["factory-ci"], fixture: makeFixture() });
    assert.equal(again.exitCode, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("round collection dedupes PRs and never mutates state", async () => {
  const state = {
    repo,
    repo_path: ".",
    round: 2,
    prs: [
      { number: 2, round: 2 },
      { number: 2, round: 2 },
      { number: 3, round: 2 },
    ],
  };
  const before = structuredClone(state);
  const result = await collectRoundProjections(state, {
    rawIds: "factory-ci",
    collect: async ({ pr }) => ({ pr, status: "no-structural-change", projections: [] }),
  });
  assert.deepEqual(state, before);
  assert.deepEqual(
    result.reviews.map((r) => r.pr),
    [2, 3],
  );
  assert.equal(result.advisoryOnly, true);
});

test("runner wiring keeps Projections opt-in, advisory and budget-safe", async () => {
  // Default off: collection only inside an explicit env gate and never in dry-run (#364 AC1).
  const sf = await readFile(new URL("../sf.mjs", import.meta.url), "utf8");
  assert.match(sf, /process\.env\.SF_PROJECTIONS_ENABLED === "1"/);
  assert.match(
    sf,
    /if \(!dryRun && state\.phase === "review" && process\.env\.SF_PROJECTIONS_ENABLED === "1"\)/,
  );
  assert.match(sf, /Projection configuration or evidence unavailable/);
  // The review prompt injects status-only advisory evidence, never raw data, and
  // never grants merge authority (convergence and budget behavior unchanged).
  const prompts = await readFile(new URL("../lib/prompts.mjs", import.meta.url), "utf8");
  assert.match(prompts, /Evidencia estructural advisory/);
  assert.match(prompts, /no sustituye pruebas, code review o aprobación/);
  // Only status is injected into the work order — raw comparison payloads stay out.
  // Format-tolerant: Prettier may split the chain across lines.
  assert.match(prompts, /projectionReviews\s*\.slice\(0,\s*3\)\s*\.map/);
});
