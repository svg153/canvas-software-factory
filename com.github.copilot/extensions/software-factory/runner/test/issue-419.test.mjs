import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildBenchmark,
  checkRecord,
  deterministicRecord,
  detectCycles,
  moduleGraph,
  parseWorkflowJobs,
  declaredFindings,
  RECORD_SPECS,
  workflowEdges,
} from "../../../../../experiments/architecture-benchmark/corpus.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const groundTruthPath = resolve(here, "..", "..", "..", "..", "..", "experiments", "architecture-benchmark", "ground-truth.json");

test("issue-419: corpus builds reproducibly and matches ground truth", () => {
  const groundTruth = JSON.parse(readFileSync(groundTruthPath, "utf8"));
  const first = buildBenchmark();
  const second = buildBenchmark();
  assert.deepEqual(second.commits, first.commits, "two builds must produce identical SHAs");
  assert.deepEqual(second.commits, groundTruth.commits, "build SHAs must match checked-in ground truth");
  const firstById = new Map(first.records.map((r) => [r.id, r]));
  for (const expected of groundTruth.records) {
    const actual = firstById.get(expected.id);
    assert.ok(actual, `record ${expected.id} present in build`);
    assert.deepEqual(
      deterministicRecord(actual),
      deterministicRecord(expected.record),
      `record ${expected.id} deterministic output matches ground truth`,
    );
  }
});

test("issue-419: every record passes its deterministic verdict checks", () => {
  const { records } = buildBenchmark();
  for (const record of records) {
    const verdict = checkRecord(record);
    assert.ok(
      verdict.pass,
      `record ${record.id} failed: ${verdict.checks.filter((c) => !c.pass).map((c) => c.name).join("; ")}`,
    );
  }
  const ids = records.map((r) => r.id);
  for (const spec of RECORD_SPECS) assert.ok(ids.includes(spec.id), `spec ${spec.id} produced`);
  assert.ok(ids.includes("ui-screenshot-evidence"), "ui evidence record produced");
});

test("issue-419: fixture analyzers detect the planted structures", () => {
  const jobs = parseWorkflowJobs(`name: ci
on: push
jobs:
  build:
    runs-on: ubuntu-latest
  test:
    needs: build
    runs-on: ubuntu-latest
`);
  assert.deepEqual(Object.keys(jobs).sort(), ["build", "test"]);
  assert.deepEqual(workflowEdges(jobs), ["test->build"]);
  assert.deepEqual(detectCycles(jobs), []);

  const cyclic = parseWorkflowJobs(`jobs:
  a:
    needs: b
  b:
    needs: a
`);
  assert.ok(detectCycles(cyclic).length > 0, "cycle a<->b detected");

  const graph = moduleGraph({
    "src/app.mjs": `import { log } from "./logger.mjs";\nlog("x");\n`,
    "src/logger.mjs": `export const log = (m) => console.log(m);\n`,
  });
  assert.ok(graph.nodes.includes("src/logger.mjs"));
  assert.ok(graph.edges.includes("src/app.mjs->src/logger.mjs"));

  const findings = declaredFindings(
    { jobs: ["build"], modules: ["src/ghost.mjs"] },
    { jobs: { build: {}, deploy: {} }, moduleNodes: ["src/app.mjs"], moduleEdges: [] },
  );
  assert.ok(findings.some((f) => f.kind === "claimed-module-missing" && f.detail === "src/ghost.mjs"));
  assert.ok(findings.some((f) => f.kind === "undeclared-job" && f.detail === "deploy"));
});