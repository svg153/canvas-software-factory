#!/usr/bin/env node
// Evidence harness for the architecture-review benchmark corpus (#419).
//
// Modes:
//   node run.mjs                     build the corpus, verify reproducibility
//                                    against ground-truth.json, write
//                                    artifacts/architecture-benchmark/evidence-manifest.json
//   node run.mjs --write-ground-truth  regenerate ground-truth.json after an
//                                    intentional fixture change (review the
//                                    diff of recorded SHAs; never hand-edit)
//
// Offline and zero-cost: only `node` and `git`. No network, no LLM calls.

import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildBenchmark, checkRecord, deterministicRecord } from "./corpus.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..");
const groundTruthPath = join(here, "ground-truth.json");
const catalogPath = join(here, "tools-catalog.json");
const outDir = resolve(process.env.BENCHMARK_OUTPUT || join(repoRoot, "artifacts", "architecture-benchmark"));

function loadJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function gitVersion() {
  try {
    return execFileSync("git", ["--version"], { encoding: "utf8" }).trim();
  } catch {
    return "unavailable";
  }
}

function summarize(records) {
  const byCategory = {};
  let pass = 0;
  let fail = 0;
  const failedChecks = [];
  for (const record of records) {
    byCategory[record.category] = (byCategory[record.category] ?? 0) + 1;
    const verdict = checkRecord(record);
    record.verdict = verdict;
    if (verdict.pass) pass += 1;
    else {
      fail += 1;
      failedChecks.push({ id: record.id, checks: verdict.checks.filter((c) => !c.pass) });
    }
  }
  return {
    records: records.length,
    passed: pass,
    failed: fail,
    byCategory,
    knownPositives: records.filter((r) => r.knownPositive).map((r) => r.id),
    knownNegatives: records.filter((r) => r.knownNegative).map((r) => r.id),
    failedChecks,
  };
}

function verifyAgainstGroundTruth(built) {
  const groundTruth = loadJson(groundTruthPath);
  const problems = [];
  for (const [id, sha] of Object.entries(groundTruth.commits ?? {})) {
    if (built.commits[id] !== sha) problems.push(`commit ${id}: expected ${sha}, got ${built.commits[id]}`);
  }
  const byId = new Map(built.records.map((r) => [r.id, r]));
  for (const expected of groundTruth.records ?? []) {
    const actual = byId.get(expected.id);
    if (!actual) {
      problems.push(`record ${expected.id}: missing from build`);
      continue;
    }
    const expectedJson = JSON.stringify(deterministicRecord(expected.record));
    const actualJson = JSON.stringify(deterministicRecord(actual));
    if (expectedJson !== actualJson) problems.push(`record ${expected.id}: deterministic output differs from ground truth`);
  }
  for (const record of built.records) {
    if (!groundTruth.records.some((e) => e.id === record.id)) problems.push(`record ${record.id}: not in ground truth`);
  }
  return problems;
}

function main() {
  const writeGroundTruth = process.argv.includes("--write-ground-truth");
  const built = buildBenchmark({ log: (m) => console.error(m) });
  const records = built.records;
  const coverage = summarize(records);

  if (writeGroundTruth) {
    const groundTruth = {
      corpusVersion: 1,
      note: "Deterministic fixture revisions. Regenerate with `node run.mjs --write-ground-truth` only after an intentional fixture change; review the SHA diff and update expectations in corpus.mjs (RECORD_SPECS/checkRecord) to match. Never hand-edit recorded values.",
      commits: built.commits,
      records: records.map((r) => ({ id: r.id, record: deterministicRecord(r) })),
    };
    writeFileSync(groundTruthPath, JSON.stringify(groundTruth, null, 2) + "\n");
    console.log(`ground truth written: ${groundTruthPath} (commits: ${Object.keys(built.commits).length}, records: ${records.length})`);
    return;
  }

  let reproducibility = "verified";
  try {
    const problems = verifyAgainstGroundTruth(built);
    if (problems.length > 0) {
      reproducibility = "mismatch";
      console.error("REPRODUCIBILITY MISMATCH:\n- " + problems.join("\n- "));
    }
  } catch (error) {
    reproducibility = "ground-truth-unavailable";
    console.error(`ground truth verification skipped: ${error.message}`);
  }

  for (const record of records) {
    if (!record.verdict.pass) {
      console.error(`VERDICT FAIL ${record.id}: ${record.verdict.checks.filter((c) => !c.pass).map((c) => c.name).join("; ")}`);
    }
  }

  const catalog = loadJson(catalogPath);
  const manifest = {
    manifestVersion: 1,
    issue: 419,
    generatedAt: new Date().toISOString(),
    environment: { node: process.version, git: gitVersion(), platform: process.platform },
    costProfile: {
      llmCalls: 0,
      networkAccess: false,
      installs: 0,
      note: "Zero-cost default. Token usage is reported only when actually measured for a run; it is never estimated.",
    },
    reproducibility: {
      status: reproducibility,
      groundTruth: "experiments/architecture-benchmark/ground-truth.json",
      method: "fixed fixture identity and commit dates make every revision SHA reproducible; the build is re-verified against the checked-in ground truth on every run",
    },
    coverage,
    records,
    tools: catalog.tools,
    screenshotEvidence: {
      source: "experiments/structural-review-lab/browser.mjs",
      workflow: ".github/workflows/structural-review-lab.yml",
      retentionDays: 30,
      note: "Selected screenshots are produced by the offline Chromium lab pipeline and kept as CI artifacts; this corpus records the pointer, never fabricated imagery.",
    },
  };
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "evidence-manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  console.log(`evidence manifest written: ${join(outDir, "evidence-manifest.json")}`);
  console.log(`reproducibility: ${reproducibility}; records: ${records.length}; verdicts passed: ${coverage.passed}/${coverage.records}`);
  if (reproducibility !== "verified" || coverage.failed > 0) process.exitCode = 1;
}

main();