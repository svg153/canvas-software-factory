#!/usr/bin/env node
// Short demo script (#419): builds the deterministic corpus in a scratch
// directory, runs the fixture analyzers and prints a compact results table.
// No artifacts are written; `node run.mjs` produces the durable evidence
// manifest. Offline, zero-cost: node + git only.

import { buildBenchmark, checkRecord } from "./corpus.mjs";

const { commits, records } = buildBenchmark();

console.log("Architecture-review benchmark corpus (#419) — deterministic fixtures");
console.log(`commits: ${Object.keys(commits).length}, first=${commits.c0.slice(0, 12)}, last=${commits.c9.slice(0, 12)}`);
console.log("");
const pad = (s, n) => String(s).padEnd(n);
console.log(pad("record", 28) + pad("category", 20) + pad("struct(+/~/edge+)", 18) + pad("verdict", 8) + "headline");
for (const record of records) {
  const verdict = checkRecord(record);
  const structural =
    record.structural !== undefined
      ? `${record.structural.jobsAdded.length}/${record.structural.jobsRemoved.length}/${record.structural.edgesAdded.length}`
      : "-";
  const headline =
    record.pipeline !== undefined
      ? "screenshot pipeline pointer"
      : `diff=${record.codeDiff.files}f +${record.codeDiff.linesAdded}/-${record.codeDiff.linesRemoved}, findings=${record.declaredFindingsAfter.length}`;
  console.log(pad(record.id, 28) + pad(record.category, 20) + pad(structural, 18) + pad(verdict.pass ? "PASS" : "FAIL", 8) + headline);
}
const failed = records.filter((r) => !checkRecord(r).pass);
console.log("");
console.log(failed.length === 0 ? "all verdicts PASS" : `${failed.length} verdict(s) FAILED`);
process.exitCode = failed.length === 0 ? 0 : 1;