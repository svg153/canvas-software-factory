import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { defaultState, paths, saveState } from "../lib/state.mjs";
import {
  prepareArchitecture,
  proposeIntentArchitecture,
  architectureGate,
  architecturePaths,
  reviewArchitecture,
  inspectArchitecture,
  architectureIssueBody,
  revisionDistinctions,
} from "../lib/architecture.mjs";
import {
  discoverIntentCandidates,
  buildIntentPlan,
  planDigest,
  PLAN_VERSION,
} from "../lib/projection-intent.mjs";
import { discoverPrompt, grillPrompt, reviewPrompt } from "../lib/prompts.mjs";

// #453: reconcile the approved structural intent (projection-intent.mjs, #451/#416)
// with the signed Ed25519 architecture contract (architecture.mjs, #424/#425/#427).
// Harness mirrors architecture.test.mjs; the operator key stays outside the repo and
// every signature below is a test fixture, never presented as human approval.
const base = "a".repeat(40),
  head = "b".repeat(40),
  merge = "d".repeat(40),
  firstParent = "f".repeat(40);
const graph = {
  protocolVersion: 0,
  schema: "dag/v0",
  presence: "present",
  entities: [
    { id: "job:build", kind: "job" },
    { id: "job:test", kind: "job" },
  ],
  relationships: [{ id: "link", kind: "precedes", from: "job:build", to: "job:test" }],
};
const changed = {
  ...graph,
  entities: [...graph.entities, { id: "job:review", kind: "job" }],
  relationships: [
    ...graph.relationships,
    { id: "extra", kind: "precedes", from: "job:test", to: "job:review" },
  ],
};
const doc = (revision, g = graph) => ({
  format: "projections.extraction",
  version: 0,
  projection: { id: "ci" },
  extraction: g,
  digest: "c".repeat(64),
  provenance: {
    revision: { kind: "commit", commit: revision, dirty: false },
    definitionDigest: "sha256:" + "d".repeat(64),
    definition: { extractor: "github-actions-jobs" },
    limitations: [],
    execution: { fidelity: "exact" },
  },
});
const run = async (bin, args) =>
  bin === "git"
    ? base
    : args[0] === "--version"
      ? "projections 0.4.0"
      : JSON.stringify(doc(args[1], args[1] === head ? changed : graph));
const pr = {
  number: 1,
  state: "open",
  base: { repo: { full_name: "example/repo" }, sha: base },
  head: { sha: head, repo: { full_name: "example/repo" }, ref: "task/issue-2" },
};
const issueUrl = "https://github.com/example/repo/issues/2";
async function bindFixture(state, keyPath) {
  const gate = await architectureGate(state, { keyPath, includeDraft: true });
  assert.equal(gate.status, "signed");
  state.architecture_binding = {
    repo: state.repo,
    round: state.round,
    digest: gate.digest,
    issue: 2,
  };
  const task = {
    id: "bound-implement",
    phase: "implement",
    round: state.round,
    issue: { number: 2 },
    architecture_digest: gate.digest,
    status: "done",
  };
  state.tasks.push(task);
  state.prs = [
    { number: 1, round: state.round, task_id: task.id, architecture_digest: gate.digest },
  ];
  const issue = {
    number: 2,
    html_url: issueUrl,
    state: "open",
    title: "Implement review",
    body: architectureIssueBody(JSON.parse(gate.draftRaw).issues[0], gate.digest),
  };
  const gh = async (args) =>
    JSON.stringify(
      args[0] === "pr"
        ? { closingIssuesReferences: [{ number: 2, url: issueUrl }] }
        : args[1].includes("/issues/")
          ? issue
          : pr,
    );
  return { task, issue, gh, gate };
}
async function setup(t) {
  const parent = await mkdtemp(join(tmpdir(), "sf-453-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const repoPath = join(parent, "repo");
  await mkdir(repoPath);
  const state = {
    ...defaultState(repoPath, { repo: "example/repo" }),
    architecture_required: true,
    phase: "grill",
    status: "running",
    tasks: [{ id: "grill", round: 1, phase: "grill", status: "done" }],
    prs: [{ round: 1, number: 1 }],
  };
  const p = paths(repoPath);
  await mkdir(p.root);
  await writeFile(p.plan, "reviewed plan");
  await writeFile(p.draft, JSON.stringify({ issues: [{ title: "Implement review" }] }));
  const files = architecturePaths(state);
  await writeFile(files.target, JSON.stringify({ projection: "ci", base, target: changed }));
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const keyPath = join(parent, "operator.pub.pem");
  await writeFile(keyPath, publicKey.export({ type: "spki", format: "pem" }));
  const approve = async () =>
    writeFile(files.signature, sign(null, await readFile(files.contract), privateKey));
  return { state, p, files, keyPath, approve };
}

test("intent proposal rejects arbitrary digests and binds only the persisted plan", async (t) => {
  const { state, p, files, keyPath, approve } = await setup(t);
  // #453 deadlock fix: a bare digest — even a well-formed one — binds nothing.
  await assert.rejects(
    () => prepareArchitecture(state, { run, intentDigest: "not-a-digest" }),
    /Invalid approved intent digest/,
  );
  await assert.rejects(
    () =>
      prepareArchitecture(state, {
        run,
        intentDigest: planDigest({
          version: PLAN_VERSION,
          objective: "add review job",
          projectionId: "ci",
          base,
          head,
          target: changed,
        }),
      }),
    /persisted intent plan/,
  );
  // Propose first: the plan is persisted and its canonical digest recomputed.
  const proposal = await proposeIntentArchitecture(state, {
    run,
    objective: "add review job",
    head,
  });
  assert.equal(proposal.status, "proposed");
  const persisted = JSON.parse(await readFile(files.intent, "utf8"));
  assert.equal(persisted.planDigest, proposal.planDigest);
  assert.equal(planDigest(persisted.plan), proposal.planDigest);
  // A --intent-plan whose recomputed digest differs from the persisted
  // proposal is rejected instead of silently replacing it.
  const wrong = buildIntentPlan({
    objective: "different objective",
    projectionId: "ci",
    base,
    head,
    target: changed,
  });
  assert.equal(wrong.status, "planned");
  const wrongPath = join(p.root, "wrong-intent.json");
  await writeFile(
    wrongPath,
    JSON.stringify({
      format: "sf-architecture-intent/v1",
      version: PLAN_VERSION,
      planDigest: wrong.planDigest,
      plan: wrong.plan,
    }),
  );
  await assert.rejects(
    () => prepareArchitecture(state, { run, intentPlan: wrongPath }),
    /differs from the persisted proposal/,
  );
  // --intent-digest may only confirm the recomputed persisted digest.
  await assert.rejects(
    () => prepareArchitecture(state, { run, intentDigest: wrong.planDigest }),
    /does not match the persisted intent plan/,
  );
  const sealed = await prepareArchitecture(state, { run, intentDigest: proposal.planDigest });
  const contract = JSON.parse(await readFile(files.contract, "utf8"));
  assert.equal(contract.intentDigest, proposal.planDigest);
  assert.equal(sealed.contract.intentDigest, proposal.planDigest);
  await approve();
  const gate = await architectureGate(state, { keyPath });
  assert.equal(gate.status, "signed");
  const view = await inspectArchitecture(state, { keyPath, run });
  assert.equal(view.intentDigest, proposal.planDigest);
  assert.equal(view.intentDigestMatches, true);
  assert.equal(view.gate, "signed");
});

test("the external gate recomputes the intent digest from the persisted payload", async (t) => {
  const { state, files, keyPath, approve } = await setup(t);
  // Sealing without --intent-digest binds the persisted proposal automatically.
  const proposal = await proposeIntentArchitecture(state, {
    run,
    objective: "add review job",
    head,
  });
  await prepareArchitecture(state, { run });
  const contract = JSON.parse(await readFile(files.contract, "utf8"));
  assert.equal(contract.intentDigest, proposal.planDigest);
  await approve();
  assert.equal((await architectureGate(state, { keyPath })).status, "signed");
  // Tampering with the persisted plan after sealing blocks the gate.
  const stored = JSON.parse(await readFile(files.intent, "utf8"));
  await writeFile(
    files.intent,
    JSON.stringify({ ...stored, plan: { ...stored.plan, objective: "a different intent" } }),
  );
  assert.equal((await architectureGate(state, { keyPath })).status, "blocked");
  const tampered = await inspectArchitecture(state, { keyPath, run });
  assert.equal(tampered.intentDigestMatches, false);
  assert.equal(tampered.status, "inputs-changed");
  // A missing persisted plan also blocks: the digest cannot be trusted.
  await rm(files.intent);
  assert.equal((await architectureGate(state, { keyPath })).status, "blocked");
  // Restore the exact persisted bytes: the gate verifies again.
  await writeFile(files.intent, JSON.stringify(stored, null, 2) + "\n");
  assert.equal((await architectureGate(state, { keyPath })).status, "signed");
});

test("real CLI transition runs through the approval checkpoint with a persisted intent", async (t) => {
  const { state, files, keyPath, approve } = await setup(t);
  await saveState(state.repo_path, state);
  const cli = new URL("../sf.mjs", import.meta.url);
  const advance = () =>
    JSON.parse(
      execFileSync(
        process.execPath,
        [fileURLToPath(cli), "advance", state.repo_path, "--dry", "--no-intake"],
        { encoding: "utf8", env: { ...process.env, SF_ARCHITECTURE_PUBLIC_KEY: keyPath } },
      ),
    );
  assert.equal(advance().blocked.reason, "architecture_contract_required");
  await proposeIntentArchitecture(state, { run, objective: "add review job", head });
  // Sealing from the CLI path persists the proposal binding without any
  // caller-supplied digest; only the owner signature can unblock.
  await prepareArchitecture(state, { run });
  await approve();
  assert.equal(advance().to, "issues");
  // Post-signature intent tampering must re-block the transition.
  const stored = JSON.parse(await readFile(files.intent, "utf8"));
  await writeFile(files.intent, JSON.stringify({ ...stored, planDigest: "e".repeat(64) }));
  assert.equal(advance().blocked.reason, "architecture_contract_required");
});

test("legacy contracts without intent digest still seal, verify and review", async (t) => {
  const { state, files, keyPath, approve } = await setup(t);
  await prepareArchitecture(state, { run });
  const contract = JSON.parse(await readFile(files.contract, "utf8"));
  assert.equal("intentDigest" in contract, false);
  await approve();
  assert.equal((await architectureGate(state, { keyPath })).status, "signed");
  const { gh } = await bindFixture(state, keyPath);
  const r = await reviewArchitecture(state, { keyPath, run, runGh: gh });
  assert.equal(r.status, "topology-match");
  assert.equal(r.revisions.integration.commit, null);
  assert.equal(r.revisions.integration.firstParent, null);
  const view = await inspectArchitecture(state, { keyPath, run });
  assert.equal(view.intentDigest, undefined);
});

test("review distinguishes contract base/head, CI integration commit and its first parent", async (t) => {
  const { state, keyPath, approve } = await setup(t);
  const proposal = await proposeIntentArchitecture(state, {
    run,
    objective: "add review job",
    head,
  });
  await prepareArchitecture(state, { run, intentDigest: proposal.planDigest });
  await approve();
  const { gh } = await bindFixture(state, keyPath);
  const prWithMerge = { ...pr, merge_commit_sha: merge };
  const ghMerge = async (args) =>
    args[0] === "api" && args[1].includes("/pulls/") ? JSON.stringify(prWithMerge) : gh(args);
  const runWithFirstParent = async (bin, args) =>
    bin === "git" && args[0] === "rev-parse" ? firstParent : run(bin, args);
  const r = await reviewArchitecture(state, { keyPath, run: runWithFirstParent, runGh: ghMerge });
  assert.equal(r.status, "topology-match");
  const rev = r.revisions;
  assert.equal(rev.contract.base, base);
  assert.equal(rev.contract.head, head);
  assert.equal(rev.integration.commit, merge);
  assert.equal(rev.integration.firstParent, firstParent);
  assert.equal(rev.definitions.contract, "sha256:" + "d".repeat(64));
  assert.equal(rev.definitions.built, "sha256:" + "d".repeat(64));
  assert.equal(rev.extractions.contractBaseline, "c".repeat(64));
  assert.equal(rev.extractions.built, "c".repeat(64));
  assert.equal(rev.expected.status, "deviation");
  assert.equal(rev.expected.count, 2);
  assert.equal(rev.observed.status, "deviation");
  assert.equal(rev.observed.count, 2);
  assert.match(rev.policy, /advisory/);
});

test("revisionDistinctions rejects malformed revisions, digests and comparisons", () => {
  const good = {
    contractBase: base,
    contractHead: head,
    integrationCommit: null,
    integrationFirstParent: null,
    definitions: {
      contract: "sha256:" + "d".repeat(64),
      baseline: "sha256:" + "d".repeat(64),
      built: "sha256:" + "d".repeat(64),
    },
    extractions: {
      contractBaseline: "c".repeat(64),
      baseline: "c".repeat(64),
      built: "c".repeat(64),
    },
    expected: { status: "deviation", count: 2 },
    observed: { status: "topology-match", count: 0 },
  };
  const ok = revisionDistinctions(good);
  assert.equal(ok.contract.base, base);
  assert.equal(ok.integration.commit, null);
  assert.equal(ok.policy.includes("advisory"), true);
  assert.throws(() => revisionDistinctions({ ...good, contractBase: "short" }));
  assert.throws(() => revisionDistinctions({ ...good, integrationCommit: "xyz" }));
  assert.throws(() => revisionDistinctions({ ...good, integrationFirstParent: merge + "0" }));
  assert.throws(() =>
    revisionDistinctions({ ...good, definitions: { ...good.definitions, built: "plain" } }),
  );
  assert.throws(() =>
    revisionDistinctions({ ...good, extractions: { ...good.extractions, built: "short" } }),
  );
  assert.throws(() => revisionDistinctions({ ...good, expected: null }));
  assert.throws(() =>
    revisionDistinctions({ ...good, observed: { status: "deviation", count: 1.5 } }),
  );
});

test("discoverIntentCandidates derives bounded advisory candidates from state.json history", () => {
  const state = {
    projections: [
      {
        round: 2,
        reviews: [
          { pr: 5, status: "findings", projections: [{ id: "ci", status: "findings" }] },
          {
            pr: 6,
            status: "no-structural-change",
            projections: [{ id: "lint", status: "incomplete" }],
          },
        ],
      },
      {
        round: 1,
        reviews: [
          {
            pr: 1,
            status: "findings",
            projections: [{ id: "ci", status: "no-structural-change" }],
          },
        ],
      },
      { round: 0, reviews: [] },
      null,
    ],
  };
  const r = discoverIntentCandidates(state);
  assert.equal(r.status, "ok");
  assert.equal(r.provenance.source, "state.json:projections");
  assert.equal(r.provenance.rounds, 2);
  assert.equal(r.provenance.advisoryOnly, true);
  assert.deepEqual(
    r.candidates.map((c) => c.id),
    ["ci", "lint"],
  );
  const ci = r.candidates.find((c) => c.id === "ci");
  assert.equal(ci.lastStatus, "findings");
  assert.equal(ci.lastRound, 2);
  assert.deepEqual(ci.sources, ["history"]);
  assert.equal(discoverIntentCandidates({}).status, "empty");
  assert.equal(discoverIntentCandidates({ projections: "bad" }).provenance.rounds, 0);
});

test("phase prompts carry the approved intent through Discover, Grill and Review", () => {
  const state = { ...defaultState("C:\\repo"), architecture_required: true };
  state.projections = [
    {
      round: 1,
      reviews: [{ pr: 1, status: "findings", projections: [{ id: "ci", status: "findings" }] }],
    },
  ];
  const disc = discoverPrompt(state, { round: 1 });
  assert.match(disc, /CANDIDATOS ESTRUCTURALES/);
  assert.match(disc, /- ci \(última vez/);
  assert.equal(
    /CANDIDATOS/.test(discoverPrompt({ ...state, projections: undefined }, { round: 1 })),
    false,
  );
  assert.equal(
    /CANDIDATOS/.test(discoverPrompt({ ...state, architecture_required: false }, { round: 1 })),
    false,
  );
  const grill = grillPrompt(state, { round: 1 });
  assert.match(grill, /--intent-plan/);
  assert.match(grill, /--intent-digest/);
  assert.match(grill, /planDigest/);
  state.phase = "review";
  state.architecture_review = {
    round: 1,
    status: "topology-match",
    revisions: {
      expected: { status: "deviation", count: 2 },
      observed: { status: "topology-match", count: 0 },
      integration: { commit: merge, firstParent: base },
    },
  };
  const review = reviewPrompt(state, { round: 1 });
  assert.match(review, /esperado deviation \(2 diferencias\)/);
  assert.match(review, /observado topology-match \(0 diferencias\)/);
  assert.match(review, new RegExp(merge.slice(0, 8)));
});
