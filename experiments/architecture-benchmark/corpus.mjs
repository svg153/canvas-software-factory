// Reproducible architecture-review benchmark corpus (#419).
//
// Deterministic, offline, zero-cost: builds a synthetic Git repository with
// FIXED identity and FIXED commit dates so every revision SHA is stable
// across machines and runs. Only `node` and `git` are used; no network, no
// LLM calls, no third-party app access. Fixture content is synthetic and
// contains no application/customer data.
//
// Ground truth lives in ground-truth.json (checked in). Any change to the
// fixtures below changes the SHAs and MUST be accompanied by regenerating
// ground-truth.json (`node run.mjs --write-ground-truth`) and updating the
// expectations, never by silently editing the recorded values.

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";

export const FIXTURE_IDENTITY = {
  name: "SF Architecture Benchmark",
  email: "benchmark@example.invalid",
};

// Fixed epoch: every commit gets epoch + n seconds, so commit hashes (which
// include author/committer timestamps) are reproducible.
const EPOCH_MS = Date.UTC(2026, 0, 1, 0, 0, 0);

function gitDate(step) {
  const iso = new Date(EPOCH_MS + step * 1000).toISOString();
  return iso.slice(0, 19) + " +0000";
}

// --- Fixture file contents (synthetic, deterministic) ---------------------

export const FILES = {
  ciBaseline: `name: Benchmark CI
on: [push]
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: echo build
  test:
    runs-on: ubuntu-latest
    steps:
      - run: echo test
  lint:
    runs-on: ubuntu-latest
    steps:
      - run: echo lint
`,
  ciReviewAdded: `name: Benchmark CI
on: [push]
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: echo build
  test:
    runs-on: ubuntu-latest
    steps:
      - run: echo test
  lint:
    runs-on: ubuntu-latest
    steps:
      - run: echo lint
  review:
    needs: test
    runs-on: ubuntu-latest
    steps:
      - run: echo review
`,
  ciTestNeedsBuild: `name: Benchmark CI
on: [push]
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: echo build
  test:
    needs: build
    runs-on: ubuntu-latest
    steps:
      - run: echo test
  lint:
    runs-on: ubuntu-latest
    steps:
      - run: echo lint
`,
  ciCycle: `name: Benchmark CI
on: [push]
jobs:
  build:
    needs: test
    runs-on: ubuntu-latest
    steps:
      - run: echo build
  test:
    needs: build
    runs-on: ubuntu-latest
    steps:
      - run: echo test
  lint:
    runs-on: ubuntu-latest
    steps:
      - run: echo lint
`,
  packageBaseline: `{
  "name": "benchmark-fixture",
  "version": "1.0.0",
  "private": true,
  "dependencies": {
    "fixture-a": "1.0.0",
    "fixture-b": "2.0.0"
  }
}
`,
  packageWithNewDep: `{
  "name": "benchmark-fixture",
  "version": "1.0.0",
  "private": true,
  "dependencies": {
    "fixture-a": "1.0.0",
    "fixture-b": "2.0.0",
    "fixture-c": "1.0.0"
  }
}
`,
  schemaBaseline: `{
  "$schema": "http://json-schema.org/draft-07/schema#",
  "title": "Order",
  "type": "object",
  "required": ["id", "total"],
  "properties": {
    "id": { "type": "string" },
    "total": { "type": "number" }
  }
}
`,
  schemaChanged: `{
  "$schema": "http://json-schema.org/draft-07/schema#",
  "title": "Order",
  "type": "object",
  "required": ["id", "total", "currency"],
  "properties": {
    "id": { "type": "string" },
    "total": { "type": "number" },
    "currency": { "type": "string" }
  }
}
`,
  priceBaseline: `export const total = (price, tax) => price * (1 + tax);\n`,
  priceLogicBug: `export const total = (price, tax) => price * (1 - tax);\n`,
  priceWithLogger: `import { log } from "./logger.mjs";

export const total = (price, tax) => {
  log("total");
  return price * (1 - tax);
};
`,
  logger: `export const log = (message) => console.log(message);\n`,
  declaredBaseline: `{
  "version": 1,
  "jobs": ["build", "test", "lint"],
  "jobEdges": [],
  "modules": ["src/price.mjs"],
  "moduleEdges": []
}
`,
  declaredMisleading: `{
  "version": 2,
  "jobs": ["build", "test", "lint", "deploy"],
  "jobEdges": [["test", "build"], ["test", "deploy"]],
  "modules": ["src/pricing.mjs", "src/logger.mjs", "src/nonexistent.mjs"],
  "moduleEdges": [["src/pricing.mjs", "src/logger.mjs"], ["src/pricing.mjs", "src/nonexistent.mjs"]]
}
`,
};

// Commit sequence. Each entry: message + file mutations applied on top of the
// previous commit. `remove` deletes a tracked file.
const STEPS = [
  {
    id: "c0",
    message: "Baseline",
    files: {
      ".github/workflows/ci.yml": FILES.ciBaseline,
      "package.json": FILES.packageBaseline,
      "schemas/order.schema.json": FILES.schemaBaseline,
      "src/price.mjs": FILES.priceBaseline,
      "declared-architecture.json": FILES.declaredBaseline,
    },
  },
  { id: "c1", message: "Add review job", files: { ".github/workflows/ci.yml": FILES.ciReviewAdded } },
  { id: "c2", message: "Remove review job", files: { ".github/workflows/ci.yml": FILES.ciBaseline } },
  {
    id: "c3",
    message: "Add test-to-build dependency edge",
    files: { ".github/workflows/ci.yml": FILES.ciTestNeedsBuild },
  },
  {
    id: "c4",
    message: "Introduce dependency cycle and new dependency",
    files: {
      ".github/workflows/ci.yml": FILES.ciCycle,
      "package.json": FILES.packageWithNewDep,
    },
  },
  { id: "c5", message: "Change order schema", files: { "schemas/order.schema.json": FILES.schemaChanged } },
  {
    id: "c6",
    message: "Pure refactor: rename price module to pricing",
    remove: ["src/price.mjs"],
    files: { "src/pricing.mjs": FILES.priceBaseline },
  },
  { id: "c7", message: "Business-logic-only bug: flip tax sign", files: { "src/pricing.mjs": FILES.priceLogicBug } },
  {
    id: "c8",
    message: "Architecture drift: add logger module and wire it in",
    files: { "src/logger.mjs": FILES.logger, "src/pricing.mjs": FILES.priceWithLogger },
  },
  {
    id: "c9",
    message: "Misleading diagram: declared architecture claims nonexistent nodes",
    files: { "declared-architecture.json": FILES.declaredMisleading },
  },
];

// --- Pure analyzers (fixture-scoped, deterministic, no dependencies) ------

// Minimal line-based parser for the fixture workflow shape (2-space indented
// job keys, `needs:` as scalar or inline list). Fixture-scoped by design: it
// is not a general YAML parser and must not be reused for arbitrary inputs.
export function parseWorkflowJobs(text) {
  const jobs = {};
  let inJobs = false;
  let current = null;
  for (const rawLine of text.split("\n")) {
    const line = rawLine.replace(/\r$/, "");
    if (!line.trim() || line.trim().startsWith("#")) continue;
    if (!/^\s/.test(line)) {
      inJobs = /^jobs:\s*$/.test(line);
      current = null;
      continue;
    }
    if (!inJobs) continue;
    const jobMatch = line.match(/^ {2}([A-Za-z0-9_-]+):\s*$/);
    if (jobMatch) {
      current = jobMatch[1];
      jobs[current] = { needs: [] };
      continue;
    }
    const needsMatch = line.match(/^\s+needs:\s*(.*)$/);
    if (current && needsMatch) {
      const value = needsMatch[1].trim();
      if (value.startsWith("[")) {
        for (const part of value.slice(1, -1).split(",")) {
          const name = part.trim().replace(/^["']|["']$/g, "");
          if (name) jobs[current].needs.push(name);
        }
      } else if (value) {
        jobs[current].needs.push(value.replace(/^["']|["']$/g, ""));
      }
    }
  }
  return jobs;
}

export function workflowEdges(jobs) {
  const edges = [];
  for (const [job, spec] of Object.entries(jobs)) {
    for (const need of spec.needs) edges.push(`${job}->${need}`);
  }
  return edges.sort();
}

export function detectCycles(jobs) {
  const cycles = [];
  const state = {};
  const stack = [];
  function visit(node) {
    state[node] = "visiting";
    stack.push(node);
    for (const need of jobs[node]?.needs ?? []) {
      if (state[need] === "visiting") {
        const start = stack.indexOf(need);
        cycles.push([...stack.slice(start), need].join("->"));
      } else if (!state[need]) {
        visit(need);
      }
    }
    stack.pop();
    state[node] = "done";
  }
  for (const node of Object.keys(jobs)) if (!state[node]) visit(node);
  return cycles;
}

export function diffWorkflowGraphs(beforeJobs, afterJobs) {
  const beforeNames = new Set(Object.keys(beforeJobs));
  const afterNames = new Set(Object.keys(afterJobs));
  const beforeEdges = new Set(workflowEdges(beforeJobs));
  const afterEdges = new Set(workflowEdges(afterJobs));
  return {
    jobsAdded: [...afterNames].filter((n) => !beforeNames.has(n)).sort(),
    jobsRemoved: [...beforeNames].filter((n) => !afterNames.has(n)).sort(),
    edgesAdded: [...afterEdges].filter((e) => !beforeEdges.has(e)).sort(),
    edgesRemoved: [...beforeEdges].filter((e) => !afterEdges.has(e)).sort(),
    cyclesBefore: detectCycles(beforeJobs),
    cyclesAfter: detectCycles(afterJobs),
  };
}

export function parseDependencies(pkgText) {
  const pkg = JSON.parse(pkgText);
  return pkg.dependencies ?? {};
}

export function diffDependencies(beforeDeps, afterDeps) {
  const before = new Set(Object.keys(beforeDeps));
  const after = new Set(Object.keys(afterDeps));
  const added = [...after].filter((d) => !before.has(d)).sort();
  const removed = [...before].filter((d) => !after.has(d)).sort();
  const changed = [...after]
    .filter((d) => before.has(d) && beforeDeps[d] !== afterDeps[d])
    .sort();
  return { depsAdded: added, depsRemoved: removed, depsChanged: changed };
}

// Module graph from ES import/export-from specifiers. Fixture-scoped: only
// relative "./" specifiers, resolved without extension juggling.
export function moduleGraph(sources) {
  const nodes = new Set(Object.keys(sources));
  const edges = [];
  for (const [file, content] of Object.entries(sources)) {
    const dir = file.slice(0, file.lastIndexOf("/") + 1);
    const re = /(?:from|import)\s*\(?\s*["'](\.[^"']+)["']\s*\)?/g;
    for (const match of content.matchAll(re)) {
      const target = (dir + match[1])
        .split("/")
        .filter((s) => s !== "" && s !== ".")
        .join("/");
      nodes.add(target);
      edges.push(`${file}->${target}`);
    }
  }
  return { nodes: [...nodes].sort(), edges: edges.sort() };
}

// Compares a declared architecture document against the actual structure.
// Findings are directional and never collapsed into a score: "claimed-*"
// means the declaration asserts something absent from reality (misleading);
// "undeclared-*" means reality has something the declaration omits (drift).
export function declaredFindings(declared, actual) {
  const findings = [];
  const declaredJobs = new Set(declared.jobs ?? []);
  const actualJobs = new Set(Object.keys(actual.jobs ?? {}));
  for (const job of actualJobs) {
    if (!declaredJobs.has(job)) findings.push({ kind: "undeclared-job", detail: job });
  }
  for (const job of declaredJobs) {
    if (!actualJobs.has(job)) findings.push({ kind: "claimed-job-missing", detail: job });
  }
  const declaredEdges = new Set((declared.jobEdges ?? []).map(([a, b]) => `${a}->${b}`));
  const actualEdges = new Set(actual.jobEdges ?? []);
  for (const edge of actualEdges) {
    if (!declaredEdges.has(edge)) findings.push({ kind: "undeclared-job-edge", detail: edge });
  }
  for (const edge of declaredEdges) {
    if (!actualEdges.has(edge)) findings.push({ kind: "claimed-job-edge-missing", detail: edge });
  }
  const declaredModules = new Set(declared.modules ?? []);
  const actualModules = new Set(actual.moduleNodes ?? []);
  for (const mod of actualModules) {
    if (!declaredModules.has(mod)) findings.push({ kind: "undeclared-module", detail: mod });
  }
  for (const mod of declaredModules) {
    if (!actualModules.has(mod)) findings.push({ kind: "claimed-module-missing", detail: mod });
  }
  const declaredModuleEdges = new Set((declared.moduleEdges ?? []).map(([a, b]) => `${a}->${b}`));
  const actualModuleEdges = new Set(actual.moduleEdges ?? []);
  for (const edge of actualModuleEdges) {
    if (!declaredModuleEdges.has(edge)) findings.push({ kind: "undeclared-module-edge", detail: edge });
  }
  for (const edge of declaredModuleEdges) {
    if (!actualModuleEdges.has(edge)) {
      findings.push({ kind: "claimed-module-edge-missing", detail: edge });
    }
  }
  return findings.sort((a, b) => (a.kind + a.detail).localeCompare(b.kind + b.detail));
}

// --- Benchmark records (categories required by #419) ----------------------

export const RECORD_SPECS = [
  {
    id: "workflow-job-addition",
    category: "workflow-structure",
    base: "c0",
    head: "c1",
    expectation: "review job and its test dependency edge are detected as structural additions",
    knownPositive: true,
    knownNegative: false,
  },
  {
    id: "workflow-job-removal",
    category: "workflow-structure",
    base: "c1",
    head: "c2",
    expectation: "review job removal is detected as a structural removal",
    knownPositive: true,
    knownNegative: false,
  },
  {
    id: "dependency-edge-addition",
    category: "dependency-graph",
    base: "c2",
    head: "c3",
    expectation: "test->build edge added with zero job changes",
    knownPositive: true,
    knownNegative: false,
  },
  {
    id: "dependency-cycle",
    category: "dependency-graph",
    base: "c3",
    head: "c4",
    expectation: "build<->test cycle detected and fixture-c dependency addition recorded",
    knownPositive: true,
    knownNegative: false,
  },
  {
    id: "schema-change",
    category: "code-only",
    base: "c4",
    head: "c5",
    expectation: "structural analyzers see nothing; only the code diff reports the schema change",
    knownPositive: false,
    knownNegative: true,
    knownNegativeScope: "structural scope limit, not a defect of the diff baseline",
  },
  {
    id: "pure-refactor",
    category: "code-only",
    base: "c5",
    head: "c6",
    expectation: "module rename produces zero structural change and zero false positives",
    knownPositive: false,
    knownNegative: false,
  },
  {
    id: "business-logic-only-bug",
    category: "code-only",
    base: "c6",
    head: "c7",
    expectation: "known blind spot: structural analyzers cannot see the flipped tax sign",
    knownPositive: false,
    knownNegative: true,
    knownNegativeScope: "logic-only defect; requires review, never reported as clear",
  },
  {
    id: "architecture-drift",
    category: "declared-vs-actual",
    base: "c7",
    head: "c8",
    expectation: "stale declared diagram reports undeclared modules/edges against actual structure",
    knownPositive: true,
    knownNegative: false,
  },
  {
    id: "misleading-diagram",
    category: "declared-vs-actual",
    base: "c8",
    head: "c9",
    expectation: "declared diagram claiming deploy job and nonexistent module reports claimed-* findings",
    knownPositive: true,
    knownNegative: false,
  },
];

// --- Deterministic verdicts against the recorded expectations -------------
// Each check is a concrete assertion on the analyzer output, so a fixture or
// analyzer regression fails loudly instead of drifting silently. False
// positives/negatives are reported per record, never aggregated into a score
// (the compared tools do not share a scope).

export function checkRecord(record) {
  const checks = [];
  const add = (name, pass, detail) => checks.push({ name, pass: Boolean(pass), detail });
  const structuralEmpty = () =>
    record.structural.jobsAdded.length === 0 &&
    record.structural.jobsRemoved.length === 0 &&
    record.structural.edgesAdded.length === 0 &&
    record.structural.edgesRemoved.length === 0;
  switch (record.id) {
    case "workflow-job-addition":
      add("review job detected as added", record.structural.jobsAdded.join() === "review");
      add("review->test edge detected", record.structural.edgesAdded.includes("review->test"));
      add("no false removals", record.structural.jobsRemoved.length === 0);
      break;
    case "workflow-job-removal":
      add("review job detected as removed", record.structural.jobsRemoved.join() === "review");
      add("no false additions", record.structural.jobsAdded.length === 0);
      break;
    case "dependency-edge-addition":
      add("test->build edge detected", record.structural.edgesAdded.join() === "test->build");
      add("zero job changes", record.structural.jobsAdded.length === 0 && record.structural.jobsRemoved.length === 0);
      break;
    case "dependency-cycle":
      add("cycle detected after change", record.structural.cyclesAfter.length > 0);
      add("no cycle before change", record.structural.cyclesBefore.length === 0);
      add("fixture-c dependency addition recorded", record.dependencies.depsAdded.join() === "fixture-c");
      break;
    case "schema-change":
      add("structural analyzers see nothing", structuralEmpty());
      add("code diff reports the schema file", record.codeDiff.files === 1);
      break;
    case "pure-refactor":
      add("structural analyzers see nothing", structuralEmpty());
      add("code diff reports rename (1 rename line)", record.codeDiff.files === 1 && record.codeDiff.renamed === 1);
      break;
    case "business-logic-only-bug":
      add("known blind spot: structural analyzers see nothing", structuralEmpty());
      add("code diff still reports the change", record.codeDiff.files === 1);
      break;
    case "architecture-drift":
      add(
        "undeclared logger module reported",
        record.declaredFindingsAfter.some((f) => f.kind === "undeclared-module" && f.detail === "src/logger.mjs"),
      );
      add(
        "undeclared module edge reported",
        record.declaredFindingsAfter.some(
          (f) => f.kind === "undeclared-module-edge" && f.detail === "src/pricing.mjs->src/logger.mjs",
        ),
      );
      add("stale job edge reported", record.declaredFindingsAfter.some((f) => f.kind === "undeclared-job-edge"));
      break;
    case "misleading-diagram":
      add(
        "claimed deploy job reported missing",
        record.declaredFindingsAfter.some((f) => f.kind === "claimed-job-missing" && f.detail === "deploy"),
      );
      add(
        "claimed nonexistent module reported missing",
        record.declaredFindingsAfter.some(
          (f) => f.kind === "claimed-module-missing" && f.detail === "src/nonexistent.mjs",
        ),
      );
      add(
        "claimed test->deploy edge reported missing",
        record.declaredFindingsAfter.some(
          (f) => f.kind === "claimed-job-edge-missing" && f.detail === "test->deploy",
        ),
      );
      break;
    case "ui-screenshot-evidence":
      add("pipeline pointer recorded", record.pipeline?.script?.length > 0 && record.pipeline?.retentionDays > 0);
      break;
    default:
      add("unknown record id", false, record.id);
  }
  return { pass: checks.every((c) => c.pass), checks };
}

// Deterministic subset of a record used for ground-truth comparison. Timing
// and byte-size measurements vary per run and are deliberately excluded.
export function deterministicRecord(record) {
  const rest = { ...record };
  delete rest.elapsedMs;
  delete rest.outputBytes;
  delete rest.verdict;
  return rest;
}

// --- Deterministic repository builder -------------------------------------

export function buildBenchmark({ keepDir = false, log = () => {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), "architecture-benchmark-"));
  const gitArgs = [
    "-c", "user.name=" + FIXTURE_IDENTITY.name,
    "-c", "user.email=" + FIXTURE_IDENTITY.email,
    "-c", "commit.gpgsign=false",
    "-c", "core.autocrlf=false",
    "-c", "core.eol=lf",
    "-c", "init.defaultBranch=main",
  ];
  let step = 0;
  function git(args, { optional = false } = {}) {
    step += 1;
    try {
      return execFileSync("git", [...gitArgs, ...args], {
        cwd: root,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        maxBuffer: 16 * 1024 * 1024,
        timeout: 60000,
        env: {
          ...process.env,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_AUTHOR_NAME: FIXTURE_IDENTITY.name,
          GIT_AUTHOR_EMAIL: FIXTURE_IDENTITY.email,
          GIT_AUTHOR_DATE: gitDate(step),
          GIT_COMMITTER_NAME: FIXTURE_IDENTITY.name,
          GIT_COMMITTER_EMAIL: FIXTURE_IDENTITY.email,
          GIT_COMMITTER_DATE: gitDate(step),
        },
      }).trim();
    } catch (error) {
      if (optional) return null;
      throw error;
    }
  }
  const commits = {};
  try {
    git(["init", "-q", "--initial-branch=main"]);
    for (const spec of STEPS) {
      for (const [path, content] of Object.entries(spec.files ?? {})) {
        const full = join(root, ...path.split("/"));
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, content, "utf8");
      }
      for (const path of spec.remove ?? []) {
        rmSync(join(root, ...path.split("/")), { force: true });
      }
      git(["add", "-A"]);
      git(["commit", "-qm", spec.message]);
      commits[spec.id] = git(["rev-parse", "HEAD"]);
      log(`built ${spec.id} ${commits[spec.id].slice(0, 12)} (${spec.message})`);
    }
    const show = (sha, path) => git(["show", `${sha}:${path}`], { optional: true });
    const numstat = (base, head) => {
      const out = git(["diff", "--numstat", base, head]);
      const lines = out.split("\n").filter(Boolean);
      let added = 0;
      let removed = 0;
      let renamed = 0;
      for (const line of lines) {
        const [a, r] = line.split("\t");
        added += Number(a) || 0;
        removed += Number(r) || 0;
        if (line.includes(" => ")) renamed += 1;
      }
      return { files: lines.length, linesAdded: added, linesRemoved: removed, renamed };
    };
    const sourceMapAt = (sha) => {
      const map = {};
      for (const path of ["src/price.mjs", "src/pricing.mjs", "src/logger.mjs"]) {
        const content = show(sha, path);
        if (content !== null) map[path] = content;
      }
      return map;
    };
    const records = [];
    for (const spec of RECORD_SPECS) {
      const base = commits[spec.base];
      const head = commits[spec.head];
      const started = performance.now();
      const beforeJobs = parseWorkflowJobs(show(base, ".github/workflows/ci.yml"));
      const afterJobs = parseWorkflowJobs(show(head, ".github/workflows/ci.yml"));
      const structural = diffWorkflowGraphs(beforeJobs, afterJobs);
      const deps = diffDependencies(
        parseDependencies(show(base, "package.json")),
        parseDependencies(show(head, "package.json")),
      );
      const beforeModules = moduleGraph(sourceMapAt(base));
      const afterModules = moduleGraph(sourceMapAt(head));
      const declaredBefore = JSON.parse(show(base, "declared-architecture.json"));
      const declaredAfter = JSON.parse(show(head, "declared-architecture.json"));
      const findingsBefore = declaredFindings(declaredBefore, {
        jobs: beforeJobs,
        jobEdges: workflowEdges(beforeJobs),
        moduleNodes: beforeModules.nodes,
        moduleEdges: beforeModules.edges,
      });
      const findingsAfter = declaredFindings(declaredAfter, {
        jobs: afterJobs,
        jobEdges: workflowEdges(afterJobs),
        moduleNodes: afterModules.nodes,
        moduleEdges: afterModules.edges,
      });
      const elapsedMs = Math.round((performance.now() - started) * 100) / 100;
      records.push({
        id: spec.id,
        category: spec.category,
        base,
        head,
        expectation: spec.expectation,
        knownPositive: spec.knownPositive,
        knownNegative: spec.knownNegative,
        ...(spec.knownNegativeScope ? { knownNegativeScope: spec.knownNegativeScope } : {}),
        codeDiff: numstat(base, head),
        structural,
        dependencies: deps,
        declaredFindingsBefore: findingsBefore,
        declaredFindingsAfter: findingsAfter,
        elapsedMs,
        outputBytes: Buffer.byteLength(
          JSON.stringify({ structural, dependencies: deps, findingsBefore, findingsAfter }),
        ),
      });
    }
    // UI screenshot evidence (#419): no analyzer; the durable evidence is the
    // offline Chromium pipeline of the structural review lab. Recorded as a
    // pointer, never as fabricated imagery.
    records.push({
      id: "ui-screenshot-evidence",
      category: "ui-evidence",
      base: null,
      head: null,
      expectation: "durable screenshots come from the offline lab pipeline, not from this corpus",
      knownPositive: false,
      knownNegative: false,
      pipeline: {
        script: "experiments/structural-review-lab/browser.mjs",
        workflow: ".github/workflows/structural-review-lab.yml",
        retentionDays: 30,
      },
      elapsedMs: 0,
      outputBytes: 0,
    });
    return { commits, records };
  } finally {
    if (!keepDir) rmSync(root, { recursive: true, force: true });
  }
}