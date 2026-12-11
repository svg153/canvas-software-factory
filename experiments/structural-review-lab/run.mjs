// Public synthetic fixtures and pinned native CLI; no model, no private source.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import assert from "node:assert/strict";
const out = resolve(process.env.LAB_OUTPUT || "artifacts/structural-review-lab");
const cli = process.env.PROJECTIONS_CLI || "projections";
mkdirSync(out, { recursive: true });
const root = mkdtempSync(join(tmpdir(), "structural-review-lab-"));
const run = (binary, args, cwd = root) => execFileSync(binary, args, { cwd, encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: 60000 }).trim();
const git = (...args) => run("git", ["-c", "user.name=Review Lab", "-c", "user.email=lab@example.invalid", "-c", "commit.gpgsign=false", ...args]);
const records = [];
function commit(message) {
  git("add", ".");
  git("commit", "-qm", message);
  return git("rev-parse", "HEAD");
}
function measure(name, before, after, expectation) {
  const started = performance.now();
  const raw = run(cli, ["compare", before + ".." + after, "-p", "ci", "--json", "--no-cache"]);
  const elapsedMs = Math.round(performance.now() - started);
  const doc = JSON.parse(raw);
  assert.equal(doc.format, "projections.comparison");
  assert.ok(Array.isArray(doc.comparison.changes));
  const changes = doc.comparison.changes.filter(c => c.status !== "unchanged");
  const counts = Object.fromEntries(["added", "removed", "modified"].map(s => [s, changes.filter(c=>c.status===s).length]));
  const diff = git("diff", "--numstat", before, after);
  const lines = diff.split("\n").filter(Boolean).map(line=>line.split("\t"));
  const record = { name, fixture: true, base: before, head: after, expected: expectation, elapsedMs, jsonBytes: Buffer.byteLength(raw), counts, changes: changes.map(c=>({id:c.id,status:c.status})), files:lines.length, linesAdded:lines.reduce((n,l)=>n+Number(l[0]),0), linesRemoved:lines.reduce((n,l)=>n+Number(l[1]),0) };
  writeFileSync(join(out,name+".json"),raw+"\n");
  records.push(record);
  return record;
}
try {
  assert.equal(run(cli,["--version"]),"projections 0.4.0");
  git("init","-q","--initial-branch=main");
  mkdirSync(join(root,".github/workflows"),{recursive:true});
  mkdirSync(join(root,".github/projections"),{recursive:true});
  writeFileSync(join(root,".github/projections/ci.json"),JSON.stringify({id:"ci",title:"Lab CI",extractor:"github-actions-jobs",inputs:{workflowPath:".github/workflows/ci.yml"},renderer:"github-actions"}));
  const wf = join(root,".github/workflows/ci.yml");
  const original = "name: Lab CI\non: [push]\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo build\n  test:\n    needs: build\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo test\n";
  writeFileSync(wf,original);
  writeFileSync(join(root,"price.mjs"),"export const total = (price, tax) => price * (1 + tax);\n");
  const base=commit("Baseline");
  writeFileSync(wf,original+"  review:\n    needs: test\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo review\n");
  const added=commit("Add review job");
  const a=measure("add-review",base,added,"Workflow job addition and dependency edge");
  assert.ok(a.counts.added>0,"expected structural addition");
  writeFileSync(wf,original);
  const removed=commit("Remove review job");
  const b=measure("remove-review",added,removed,"Workflow job removal");
  assert.ok(b.counts.removed>0,"expected structural removal");
  writeFileSync(join(root,"price.mjs"),"export const total = (price, tax) => price * (1 - tax);\n");
  const logic=commit("Deliberately incorrect business logic");
  const c=measure("logic-only",removed,logic,"Known blind spot: CI projection should not detect a logic-only defect");
  assert.equal(c.changes.length,0);
  assert.equal(c.files,1);
  // Real comparison document, not generated HTML from an LLM.
  run(cli,["show","--from",join(out,"add-review.json"),"--html",join(out,"add-review.html")]);
  run(cli,["show","--from",join(out,"add-review.json"),"--png",join(out,"add-review.png")]);
  writeFileSync(join(out,"results.json"),JSON.stringify({version:"0.4.0",records,htmlBytes:statSync(join(out,"add-review.html")).size},null,2)+"\n");
  console.log(JSON.stringify(records));
} finally { rmSync(root,{recursive:true,force:true}); }
