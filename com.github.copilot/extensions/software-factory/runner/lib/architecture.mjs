// Optional, signed structural intent for one PR per round. The signer and trusted
// controller environment are external to the agent. This is not a same-UID sandbox.
import { createHash, createPublicKey, verify } from "node:crypto";
import { open, realpath, lstat, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { isAbsolute, relative, join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { paths, redactSecrets } from "./state.mjs";
import { gh } from "./gh.mjs";
import { PLAN_VERSION, buildIntentPlan, planDigest } from "./projection-intent.mjs";

const exec = promisify(execFile);
const SHA = /^[a-f0-9]{40}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const ID = /^[a-z0-9][a-z0-9-]{0,79}$/;
const REPO = /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.][A-Za-z0-9_.-]*$/;
const LIMIT = 1024 * 1024;
// Exact v0.4.0 descriptions observed in native Git-object extraction. They
// are general scope caveats, not proof of missing inputs. Any other notice
// remains fail-closed until separately evaluated.
const KNOWN_LIMITATIONS = new Set([
  "Local execution is not a sandbox; network and reproducibility declarations are descriptive, not enforcement.",
  "External toolchains are not installed or pinned automatically.",
  "Read from immutable Git objects without checkout filters; nothing was materialized.",
]);
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const text = (value) =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= 256 &&
  ![...value].some((c) => c.charCodeAt(0) < 32);
// Fail-closed allowlist of platform logins allowed to approve via gh identity
// (ADR 0008, option B). Never defaults to any identity.
const approvalLogins = () => {
  const set = new Set(
    String(process.env.SF_APPROVAL_ALLOWED_LOGINS || "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
  if (!set.size) fail("Approval allow-list required (SF_APPROVAL_ALLOWED_LOGINS)");
  return set;
};
const fail = (message) => {
  throw new Error(message);
};
const sortById = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export const architectureEnabled = (state) =>
  state?.architecture_required === true || process.env.SF_ARCHITECTURE_REQUIRED === "1";

export function architecturePaths(state) {
  if (!Number.isSafeInteger(state.round) || state.round < 1) fail("Invalid architecture round");
  const root = paths(state.repo_path).root;
  const stem = join(root, "architecture-r" + state.round);
  return {
    target: stem + ".target.json",
    contract: stem + ".contract.json",
    signature: stem + ".sig",
    intent: stem + ".intent.json",
    approval: stem + ".approval.json",
  };
}

// #453 deadlock fix: validate a persisted intent wrapper and recompute its
// canonical digest from the plan content itself. Format checks alone are not
// approval: only the recomputed digest may bind the signed contract.
function validateIntentWrapper(w) {
  if (
    w?.format !== "sf-architecture-intent/v1" ||
    w?.version !== PLAN_VERSION ||
    !w.plan ||
    typeof w.plan !== "object" ||
    !DIGEST.test(w.planDigest || "")
  )
    fail("Invalid persisted intent plan");
  const recomputed = planDigest(w.plan);
  if (recomputed !== w.planDigest) fail("Persisted intent plan digest mismatch");
  return recomputed;
}

// #453 deadlock fix: propose the structural intent BEFORE sealing. The plan is
// built from the Grill target artifact, persisted next to the contract, and its
// canonical digest is reported for the owner to review. The external approval
// gate later recomputes that digest from the persisted payload, so a bare flag
// can never bind an arbitrary digest. Still exactly one approval mechanism:
// the Ed25519-signed contract; this module never derives or signs approval.
export async function proposeIntentArchitecture(
  state,
  { run = command, objective, head = null, invariantScope = [], knownUnknowns = [] } = {},
) {
  if (!architectureEnabled(state) || !["discover", "plan", "grill"].includes(state.phase))
    fail("Enable architecture mode before proposing intent");
  if (typeof objective !== "string" || !objective.length)
    fail("Intent proposal requires an objective");
  await assertStateDirectory(state);
  const files = architecturePaths(state);
  const request = parseJsonBytes(await boundedRead(files.target));
  if (
    !ID.test(request.projection || "") ||
    !SHA.test(request.base || "") ||
    !REPO.test(state.repo || "")
  )
    fail("Invalid target projection or base");
  const revision =
    typeof head === "string" && head.length
      ? head.trim()
      : (await run("git", ["rev-parse", "HEAD"], state.repo_path)).trim();
  if (!SHA.test(revision)) fail("Invalid head revision");
  const built = buildIntentPlan({
    objective,
    projectionId: request.projection,
    base: request.base,
    head: revision,
    target: request.target,
    invariantScope,
    knownUnknowns,
  });
  if (built.status !== "planned") fail("Intent plan rejected: " + (built.reasons || []).join("; "));
  const wrapper = {
    format: "sf-architecture-intent/v1",
    version: PLAN_VERSION,
    planDigest: built.planDigest,
    plan: built.plan,
    blindSpots: built.blindSpots,
    policy: built.policy,
  };
  if (planDigest(wrapper.plan) !== wrapper.planDigest) fail("Intent plan digest mismatch");
  // Exclusive creation: a proposal is never silently replaced; re-proposing in
  // the same round is an explicit operator decision outside this flow.
  await writeFile(files.intent, Buffer.from(JSON.stringify(wrapper, null, 2) + "\n"), {
    flag: "wx",
    mode: 0o600,
  });
  return {
    status: "proposed",
    path: files.intent,
    planDigest: wrapper.planDigest,
    objective: built.plan.objective,
    head: revision,
    blindSpots: built.blindSpots,
    policy: built.policy,
    next: "Seal with `sf.mjs architecture prepare --intent-plan <path>` (or --intent-digest <planDigest>), then obtain exactly one independent owner signature; the gate recomputes the intent digest from this persisted plan.",
  };
}

async function boundedRead(file, max = LIMIT) {
  const info = await lstat(file);
  if (info.isSymbolicLink() || !info.isFile() || info.size < 1 || info.size > max)
    fail("Invalid architecture input size");
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const current = await handle.stat();
    if (
      !current.isFile() ||
      current.size < 1 ||
      current.size > max ||
      current.ino !== info.ino ||
      current.dev !== info.dev
    )
      fail("Architecture input changed");
    const buffer = Buffer.alloc(max + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, null);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (!offset || offset > max) fail("Invalid architecture input size");
    return buffer.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

async function assertStateDirectory(state) {
  const root = await realpath(state.repo_path);
  const directory = paths(state.repo_path).root;
  if ((await realpath(directory)) !== join(root, ".software-factory"))
    fail("Unsafe state directory");
}

// Agent-written JSON may carry a UTF-8 BOM (Windows editors); tolerate it at the
// parse boundary only. Digests stay bound to the exact raw bytes from boundedRead.
function parseJsonBytes(bytes) {
  const raw = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  const body = raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf ? raw.subarray(3) : raw;
  return JSON.parse(body.toString("utf8"));
}

function validateDraft(bytes) {
  const draft = parseJsonBytes(bytes);
  const item = draft.issues?.[0];
  if (
    !Array.isArray(draft.issues) ||
    draft.issues.length !== 1 ||
    !["task", undefined].includes(item?.type) ||
    !text(item?.title)
  )
    fail("Single executable issue required in architecture mode");
  // Pilot is fresh work only; no adoption, hierarchy, dependencies or audit-ledger
  // substitution. Only signed title/body are materialized by the existing helper.
  if (
    Object.keys(item).some((k) => !["id", "title", "body", "labels", "type"].includes(k)) ||
    (item.body !== undefined &&
      (typeof item.body !== "string" || item.body.includes("sf-architecture-contract:"))) ||
    (item.labels !== undefined &&
      (!Array.isArray(item.labels) || item.labels.some((l) => !text(l))))
  )
    fail("Architecture draft must describe one fresh independent task");
  return item;
}

// Deliberately only graph topology, not attributes, runtime behavior or completeness.
export function topology(graph) {
  if (
    graph?.protocolVersion !== 0 ||
    !["graph/v0", "dag/v0", "architecture/v0"].includes(graph.schema) ||
    graph.presence !== "present" ||
    !Array.isArray(graph.entities) ||
    !Array.isArray(graph.relationships) ||
    !graph.entities.length ||
    graph.entities.length > 500 ||
    graph.relationships.length > 1000 ||
    (graph.missingInputs !== undefined &&
      (!Array.isArray(graph.missingInputs) || graph.missingInputs.length))
  ) {
    fail("Unsupported, absent or incomplete topology");
  }
  const ids = new Set();
  const entities = graph.entities
    .map((e) => {
      if (!text(e?.id) || !text(e?.kind) || ids.has(e.id)) fail("Invalid entity identity");
      ids.add(e.id);
      return { id: e.id, kind: e.kind };
    })
    .sort(sortById);
  const edges = new Set();
  const relationships = graph.relationships
    .map((r) => {
      if (!text(r?.id) || !text(r?.kind) || edges.has(r.id) || !ids.has(r.from) || !ids.has(r.to))
        fail("Invalid relationship identity");
      edges.add(r.id);
      return { id: r.id, kind: r.kind, from: r.from, to: r.to };
    })
    .sort(sortById);
  return { protocolVersion: 0, schema: graph.schema, presence: "present", entities, relationships };
}

export function compareTopology(target, actual) {
  const a = topology(target),
    b = topology(actual);
  if (a.schema !== b.schema) fail("Architecture schema changed");
  const changes = [];
  for (const kind of ["entities", "relationships"]) {
    const before = new Map(a[kind].map((e) => [e.id, e]));
    const after = new Map(b[kind].map((e) => [e.id, e]));
    for (const id of [...new Set([...before.keys(), ...after.keys()])].sort()) {
      const l = before.get(id),
        r = after.get(id);
      if (JSON.stringify(l) !== JSON.stringify(r))
        changes.push({ collection: kind, id, status: !l ? "added" : !r ? "removed" : "modified" });
    }
  }
  return {
    status: changes.length ? "deviation" : "topology-match",
    count: changes.length,
    changes: changes.slice(0, 20),
  };
}

async function command(binary, args, cwd) {
  return (
    await exec(binary, args, { cwd, timeout: 30000, maxBuffer: 4 * 1024 * 1024, windowsHide: true })
  ).stdout.trim();
}
async function extractAt(state, id, revision, base, run = command) {
  let binary;
  for (const candidate of ["projections", "gh-projections"]) {
    try {
      if ((await run(candidate, ["--version"], state.repo_path)) === "projections 0.4.0") {
        binary = candidate;
        break;
      }
    } catch {
      /* optional */
    }
  }
  if (!binary) fail("Pinned Projections 0.4.0 unavailable");
  const raw = await run(
    binary,
    ["show", revision, "-p", id, "--definition-revision", base, "--json", "--no-cache"],
    state.repo_path,
  );
  const d = JSON.parse(raw);
  const p = d.provenance;
  if (
    d.format !== "projections.extraction" ||
    d.version !== 0 ||
    d.projection?.id !== id ||
    p?.revision?.kind !== "commit" ||
    p.revision.commit !== revision ||
    p.revision.dirty !== false ||
    !/^sha256:[a-f0-9]{64}$/.test(p.definitionDigest || "") ||
    !DIGEST.test(d.digest || "") ||
    typeof p.definition?.extractor !== "string" ||
    !Array.isArray(p.limitations) ||
    p.limitations.some((l) => !KNOWN_LIMITATIONS.has(l)) ||
    p.execution?.fidelity !== "exact"
  )
    fail("Unbound or limited native extraction");
  return {
    graph: topology(d.extraction),
    definitionDigest: p.definitionDigest,
    extractionDigest: d.digest,
    limitations: p.limitations,
  };
}

function checkContract(c, state) {
  if (
    c?.format !== "sf-architecture-contract/v1" ||
    c.repo !== state.repo ||
    c.round !== state.round ||
    !REPO.test(c.repo) ||
    !SHA.test(c.base || "") ||
    !ID.test(c.projection || "") ||
    c.cli !== "0.4.0" ||
    c.scope !== "single-pr-topology" ||
    !DIGEST.test(c.planDigest || "") ||
    !DIGEST.test(c.draftDigest || "") ||
    !DIGEST.test(c.baselineDigest || "") ||
    !/^sha256:[a-f0-9]{64}$/.test(c.definitionDigest || "") ||
    // #453: optional approved-intent digest (sf-structural-intent-plan/v1,
    // computed by projection-intent planDigest). Absent in contracts sealed
    // before #453, which keep verifying unchanged; present only as 64-hex.
    (c.intentDigest !== undefined && !DIGEST.test(c.intentDigest))
  ) {
    fail("Contract does not bind this repository and round");
  }
  topology(c.target);
  return c;
}

export async function prepareArchitecture(
  state,
  { run = command, intentDigest = null, intentPlan = null } = {},
) {
  if (!architectureEnabled(state) || state.phase !== "grill")
    fail("Enable architecture mode and finish Grill first");
  const grill = (state.tasks || []).filter((t) => t.round === state.round && t.phase === "grill");
  if (!grill.length || grill.some((t) => t.status !== "done"))
    fail("Grill must complete successfully before sealing");
  // #453 deadlock fix: an arbitrary digest is never bound. The sealed intent
  // digest must come from a persisted intent plan (proposed earlier with
  // `architecture intent`, or supplied with --intent-plan, recomputed here and
  // persisted exclusively); --intent-digest may only confirm that digest.
  if (intentDigest !== null && intentDigest !== undefined && !DIGEST.test(intentDigest))
    fail("Invalid approved intent digest");
  await assertStateDirectory(state);
  const files = architecturePaths(state);
  let existingIntent = null;
  try {
    existingIntent = await boundedRead(files.intent);
  } catch {
    existingIntent = null;
  }
  let boundIntentDigest = null;
  if (intentPlan !== null && intentPlan !== undefined) {
    const suppliedBytes = await boundedRead(intentPlan);
    const suppliedDigest = validateIntentWrapper(JSON.parse(suppliedBytes.toString("utf8")));
    if (existingIntent) {
      if (validateIntentWrapper(JSON.parse(existingIntent.toString("utf8"))) !== suppliedDigest)
        fail("Intent plan differs from the persisted proposal");
    } else {
      // Exclusive creation: never silently replace a persisted proposal.
      await writeFile(files.intent, suppliedBytes, { flag: "wx", mode: 0o600 });
    }
    boundIntentDigest = suppliedDigest;
  } else if (existingIntent) {
    boundIntentDigest = validateIntentWrapper(JSON.parse(existingIntent.toString("utf8")));
  }
  if (intentDigest !== null && intentDigest !== undefined) {
    if (!boundIntentDigest)
      fail("Intent digest requires a persisted intent plan; run `architecture intent` first");
    if (boundIntentDigest !== intentDigest)
      fail("Supplied intent digest does not match the persisted intent plan");
  }
  const p = paths(state.repo_path);
  const request = parseJsonBytes(await boundedRead(files.target));
  if (
    !ID.test(request.projection || "") ||
    !SHA.test(request.base || "") ||
    !REPO.test(state.repo || "")
  )
    fail("Invalid target projection or base");
  if ((await run("git", ["rev-parse", "HEAD"], state.repo_path)) !== request.base)
    fail("Target base is not current checkout HEAD");
  const baseline = await extractAt(state, request.projection, request.base, request.base, run);
  const target = topology(request.target);
  if (target.schema !== baseline.graph.schema) fail("Target schema differs from baseline");
  const planBytes = await boundedRead(p.plan);
  const draftBytes = await boundedRead(p.draft);
  validateDraft(draftBytes);
  const contract = checkContract(
    {
      format: "sf-architecture-contract/v1",
      repo: state.repo,
      round: state.round,
      base: request.base,
      cli: "0.4.0",
      scope: "single-pr-topology",
      projection: request.projection,
      definitionDigest: baseline.definitionDigest,
      baselineDigest: baseline.extractionDigest,
      planDigest: sha(planBytes),
      draftDigest: sha(draftBytes),
      target,
      ...(boundIntentDigest !== null ? { intentDigest: boundIntentDigest } : {}),
    },
    state,
  );
  const bytes = Buffer.from(JSON.stringify(contract, null, 2) + "\n");
  // Exclusive creation: never silently replace the signing payload.
  await writeFile(files.contract, bytes, { flag: "wx", mode: 0o600 });
  return {
    status: "awaiting-signature",
    path: files.contract,
    signature: files.signature,
    digest: sha(bytes),
    contract,
  };
}

// ADR 0008, option B: platform-identity approval. Records the authenticated gh
// login (fail-closed allowlist) bound to the exact sealed contract digest. The
// record is created exclusively and re-verified against the live gh identity
// at every read.
export async function approveArchitecture(state,{runGh=gh}={}) {
  if (!architectureEnabled(state) || state.phase !== "grill") fail("Enable architecture mode and finish Grill first");
  const grill = (state.tasks || []).filter(t => t.round === state.round && t.phase === "grill");
  if (!grill.length || grill.some(t => t.status !== "done")) fail("Grill must complete successfully before approval");
  await assertStateDirectory(state);
  const files = architecturePaths(state);
  const bytes = await boundedRead(files.contract);
  const contract = checkContract(JSON.parse(bytes),state);
  const digest = sha(bytes);
  const p = paths(state.repo_path);
  const planBytes = await boundedRead(p.plan);
  const draftBytes = await boundedRead(p.draft);
  if (sha(planBytes) !== contract.planDigest || sha(draftBytes) !== contract.draftDigest) fail("Plan or issue draft changed after Grill");
  validateDraft(draftBytes);
  const allow = approvalLogins();
  const user = JSON.parse(await runGh(["api","user"]));
  const login = String(user?.login || "");
  if (!allow.has(login.toLowerCase())) fail("Approver identity is not allow-listed");
  if (!Number.isSafeInteger(user?.id) || user.id <= 0) fail("Invalid approver identity");
  const record = { format:"sf-architecture-approval/v1", method:"platform-identity", repo:state.repo, round:state.round,
    contractDigest:digest, approver:{login,id:user.id}, approvedAt:new Date().toISOString() };
  await writeFile(files.approval,Buffer.from(JSON.stringify(record,null,2)+"\n"),{flag:"wx",mode:0o600});
  return { status:"approved", method:"platform-identity", repo:state.repo, round:state.round, digest,
    approver:{login,id:user.id}, file:files.approval };
}

async function trustedKey(state, keyPath) {
  if (!keyPath || !isAbsolute(keyPath)) fail("External absolute public key path required");
  const keyFile = await realpath(keyPath);
  const root = await realpath(state.repo_path);
  const rel = relative(root, keyFile);
  if (
    !rel ||
    (!rel.startsWith(".." + (process.platform === "win32" ? "\\" : "/")) &&
      rel !== ".." &&
      !isAbsolute(rel))
  )
    fail("Public key must be outside target checkout");
  const key = createPublicKey(await boundedRead(keyFile, 16384));
  if (key.asymmetricKeyType !== "ed25519") fail("Expected Ed25519 public key");
  return key;
}

async function readPlatformApproval(state, files, digest, runGh) {
  const record = JSON.parse(await boundedRead(files.approval, 16384));
  if (
    record?.format !== "sf-architecture-approval/v1" ||
    record.method !== "platform-identity" ||
    record.repo !== state.repo ||
    record.round !== state.round ||
    record.contractDigest !== digest ||
    !text(record.approver?.login) ||
    !Number.isSafeInteger(record.approver?.id) ||
    record.approver.id <= 0 ||
    !text(record.approvedAt) ||
    Number.isNaN(Date.parse(record.approvedAt))
  )
    fail("Architecture approval record invalid");
  // Liveness: the approving platform identity must still be allowlisted now.
  const user = JSON.parse(await runGh(["api", "user"]));
  if (!approvalLogins().has(String(user?.login || "").toLowerCase()))
    fail("Approver identity is not allow-listed");
  return "platform-identity";
}

export async function readApprovedArchitecture(
  state,
  { keyPath = process.env.SF_ARCHITECTURE_PUBLIC_KEY, checkInputs = false, runGh = gh } = {},
) {
  await assertStateDirectory(state);
  const files = architecturePaths(state);
  const bytes = await boundedRead(files.contract);
  const contract = checkContract(JSON.parse(bytes), state);
  const digest = sha(bytes);
  let method;
  try {
    const signature = await boundedRead(files.signature, 64);
    const key = await trustedKey(state, keyPath);
    if (signature.length !== 64 || !verify(null, bytes, key, signature))
      fail("Architecture signature invalid");
    method = "keypair";
  } catch {
    // ADR 0008, option B: platform-identity approval bound to this exact digest.
    method = await readPlatformApproval(state, files, digest, runGh);
  }
  if (contract.intentDigest !== undefined) {
    // #453: the external approval checkpoint recomputes the intent digest from
    // the persisted plan payload; a missing or tampered plan blocks the gate.
    const stored = await boundedRead(files.intent);
    if (validateIntentWrapper(JSON.parse(stored.toString("utf8"))) !== contract.intentDigest)
      fail("Persisted intent plan does not match the sealed contract");
  }
  let draftRaw;
  if (checkInputs) {
    const p = paths(state.repo_path);
    const planBytes = await boundedRead(p.plan),
      draftBytes = await boundedRead(p.draft);
    if (sha(planBytes) !== contract.planDigest || sha(draftBytes) !== contract.draftDigest)
      fail("Plan or issue draft changed after signature");
    validateDraft(draftBytes);
    draftRaw = draftBytes.toString("utf8");
  }
  return { contract, digest, method, ...(checkInputs ? { draftRaw } : {}) };
}

export async function architectureGate(state, options = {}) {
  if (!architectureEnabled(state)) return null;
  try {
    const approved = await readApprovedArchitecture(state, { ...options, checkInputs: true });
    const grill = (state.tasks || []).filter((t) => t.round === state.round && t.phase === "grill");
    if (!grill.length || grill.some((t) => t.status !== "done")) fail("Grill incomplete");
    return {
      status: "signed",
      digest: approved.digest,
      ...(options.includeDraft ? { draftRaw: approved.draftRaw } : {}),
    };
  } catch {
    return { status: "blocked", reason: "architecture_contract_required" };
  }
}

// Scheduling/registration witness, not a cryptographic signature on state.json.
// The trusted controller must own state and its credentials.
export function architectureBinding(state) {
  const b = state.architecture_binding;
  return b?.round === state.round &&
    b.repo === state.repo &&
    DIGEST.test(b.digest || "") &&
    Number.isSafeInteger(b.issue) &&
    b.issue > 0
    ? b
    : null;
}
export function architectureIssueBody(item, digest) {
  return (item.body || "") + "\n\n<!-- sf-architecture-contract:" + digest + " -->";
}
export function architectureTaskMatches(state, task) {
  const b = architectureBinding(state);
  return (
    !!b &&
    task?.phase === "implement" &&
    task.round === state.round &&
    Number(task.issue?.number ?? task.meta?.issue?.number) === b.issue &&
    task.architecture_digest === b.digest &&
    !task.source_task &&
    !task.pr
  );
}
export async function verifyBoundIssue(
  state,
  { keyPath = process.env.SF_ARCHITECTURE_PUBLIC_KEY, runGh = gh, requireOpen = true } = {},
) {
  const b = architectureBinding(state);
  const a = await readApprovedArchitecture(state, { keyPath, runGh, checkInputs: true });
  if (!b || b.digest !== a.digest) fail("Missing contract-bound issue");
  const item = validateDraft(a.draftRaw);
  const issue = JSON.parse(await runGh(["api", "repos/" + state.repo + "/issues/" + b.issue]));
  if (
    issue.number !== b.issue ||
    issue.pull_request ||
    issue.html_url !== "https://github.com/" + state.repo + "/issues/" + b.issue ||
    (requireOpen && issue.state !== "open") ||
    issue.title !== item.title ||
    issue.body !== architectureIssueBody(item, a.digest)
  )
    fail("Issue does not match signed task");
  return { binding: b, approved: a };
}
export async function validateArchitecturePr(
  state,
  task,
  number,
  { keyPath = process.env.SF_ARCHITECTURE_PUBLIC_KEY, runGh = gh } = {},
) {
  if (!architectureTaskMatches(state, task) || !Number.isSafeInteger(number) || number < 1)
    fail("PR task is not bound to this contract");
  const { binding: b, approved: a } = await verifyBoundIssue(state, { keyPath, runGh });
  const prior = (state.prs || []).filter((p) => p.round === state.round);
  if (
    prior.some(
      (p) => p.number !== number || p.task_id !== task.id || p.architecture_digest !== b.digest,
    )
  )
    fail("Only one bound PR is allowed");
  const pr = JSON.parse(await runGh(["api", "repos/" + state.repo + "/pulls/" + number]));
  if (
    pr.number !== number ||
    pr.state !== "open" ||
    pr.base?.repo?.full_name !== state.repo ||
    pr.base.sha !== a.contract.base ||
    pr.head?.repo?.full_name !== state.repo ||
    pr.head.ref !== "task/issue-" + b.issue ||
    !SHA.test(pr.head.sha || "")
  )
    fail("PR does not match signed base or task branch");
  // Require exact one closing reference via the existing GitHub CLI field.
  const refs = JSON.parse(
    await runGh([
      "pr",
      "view",
      String(number),
      "--repo",
      state.repo,
      "--json",
      "closingIssuesReferences",
    ]),
  ).closingIssuesReferences;
  if (
    !Array.isArray(refs) ||
    refs.length !== 1 ||
    refs[0].number !== b.issue ||
    refs[0].url !== "https://github.com/" + state.repo + "/issues/" + b.issue
  )
    fail("PR must close only the approved issue");
  return { number, head: pr.head.sha, digest: b.digest };
}

// #453: explicit distinctions between the revisions the signed contract binds and
// the revisions the review actually observed. Pure: no I/O, no trust, no network.
// Each field names its exact revision so no consumer confuses the signed base/HEAD
// with the CI-tested integration commit or its first parent. The CI test verdict
// for the integration commit is external evidence (GitHub Actions on the PR merge
// ref); it is referenced, never fabricated here (advisoryOnly).
export function revisionDistinctions({
  contractBase,
  contractHead,
  integrationCommit = null,
  integrationFirstParent = null,
  definitions = {},
  extractions = {},
  expected = null,
  observed = null,
} = {}) {
  if (!SHA.test(contractBase || "") || !SHA.test(contractHead || ""))
    fail("Distinctions require exact 40-hex contract base and head");
  if (integrationCommit !== null && !SHA.test(integrationCommit))
    fail("Integration commit must be null or an exact 40-hex SHA");
  if (integrationFirstParent !== null && !SHA.test(integrationFirstParent))
    fail("Integration first parent must be null or an exact 40-hex SHA");
  for (const [where, value] of [
    ["definitions.contract", definitions.contract],
    ["definitions.baseline", definitions.baseline],
    ["definitions.built", definitions.built],
  ]) {
    if (!/^sha256:[a-f0-9]{64}$/.test(value || "")) fail("Invalid " + where);
  }
  for (const [where, value] of [
    ["extractions.contractBaseline", extractions.contractBaseline],
    ["extractions.baseline", extractions.baseline],
    ["extractions.built", extractions.built],
  ]) {
    if (!DIGEST.test(value || "")) fail("Invalid " + where);
  }
  for (const [where, delta] of [
    ["expected", expected],
    ["observed", observed],
  ]) {
    if (!delta || typeof delta.status !== "string" || !Number.isSafeInteger(delta.count))
      fail("Invalid " + where + " comparison");
  }
  return {
    contract: { base: contractBase, head: contractHead },
    integration: { commit: integrationCommit, firstParent: integrationFirstParent },
    definitions: {
      contract: definitions.contract,
      baseline: definitions.baseline,
      built: definitions.built,
    },
    extractions: {
      contractBaseline: extractions.contractBaseline,
      baseline: extractions.baseline,
      built: extractions.built,
    },
    expected: { status: expected.status, count: expected.count },
    observed: { status: observed.status, count: observed.count },
    policy:
      "advisory: the contract base/HEAD and the CI-tested integration commit (with its first parent) are distinct revisions; CI verdicts and human approval remain external evidence.",
  };
}

export async function reviewArchitecture(
  state,
  { keyPath = process.env.SF_ARCHITECTURE_PUBLIC_KEY, run = command, runGh = gh } = {},
) {
  const result = {
    round: state.round,
    advisoryOnly: true,
    scope: "single-pr-topology",
    status: "incomplete",
  };
  try {
    const { contract: c, digest } = await readApprovedArchitecture(state, { keyPath, runGh });
    result.contractDigest = digest;
    if (sha(await boundedRead(paths(state.repo_path).plan)) !== c.planDigest)
      return { ...result, reason: "plan changed after approval" };
    result.projection = c.projection;
    result.base = c.base;
    const b = architectureBinding(state);
    if (!b || b.digest !== digest) return { ...result, reason: "missing contract-bound issue" };
    const { binding } = await verifyBoundIssue(state, { keyPath, runGh });
    const records = (state.prs || []).filter((p) => p.round === state.round);
    const task = records.length === 1 && state.tasks.find((t) => t.id === records[0].task_id);
    if (
      !task ||
      !architectureTaskMatches(state, task) ||
      records[0].architecture_digest !== binding.digest
    )
      return { ...result, reason: "PR not bound to approved task" };
    const prs = [...new Set(records.map((p) => p.number))];
    if (prs.length !== 1 || !Number.isSafeInteger(prs[0]) || prs[0] < 1)
      return { ...result, reason: "exactly one recorded PR required" };
    const pr = prs[0];
    const registered = await validateArchitecturePr(state, task, pr, { keyPath, runGh });
    result.pr = pr;
    result.issue = b.issue;
    const read = async () => JSON.parse(await runGh(["api", "repos/" + c.repo + "/pulls/" + pr]));
    const meta = await read();
    if (
      meta.base?.repo?.full_name !== c.repo ||
      meta.base.sha !== c.base ||
      !SHA.test(meta.head?.sha || "")
    )
      return { ...result, reason: "PR base or head not bound to contract" };
    result.head = meta.head.sha;
    if (result.head !== registered.head)
      return { ...result, reason: "PR changed before extraction" };
    const baseline = await extractAt(state, c.projection, c.base, c.base, run);
    if (
      baseline.definitionDigest !== c.definitionDigest ||
      baseline.extractionDigest !== c.baselineDigest
    )
      return { ...result, reason: "baseline provenance changed" };
    const built = await extractAt(state, c.projection, result.head, c.base, run);
    if (built.definitionDigest !== c.definitionDigest)
      return { ...result, reason: "definition provenance changed" };
    const latest = await read();
    if (
      latest.base?.repo?.full_name !== c.repo ||
      latest.base?.sha !== c.base ||
      latest.head?.sha !== result.head
    )
      return { ...result, reason: "PR changed during review" };
    const final = await validateArchitecturePr(state, task, pr, { keyPath, runGh });
    if (final.head !== result.head) return { ...result, reason: "PR changed during review" };
    const confirmed = await readApprovedArchitecture(state, { keyPath, runGh, checkInputs: true });
    if (
      confirmed.digest !== digest ||
      sha(await boundedRead(paths(state.repo_path).plan)) !== c.planDigest
    )
      return { ...result, reason: "contract or plan changed during review" };
    // #453: distinguish exact revisions. The signed contract binds base/head;
    // GitHub's merge_commit_sha is the exact commit CI tested on the PR merge
    // ref; its first parent is the base-side tip. Integration evidence stays
    // advisory: the CI verdict and human approval are external, never asserted here.
    const integrationCommit = SHA.test(String(meta.merge_commit_sha || ""))
      ? meta.merge_commit_sha
      : null;
    let integrationFirstParent = null;
    if (integrationCommit) {
      try {
        const firstParent = await run(
          "git",
          ["rev-parse", integrationCommit + "^1"],
          state.repo_path,
        );
        if (SHA.test(firstParent.trim())) integrationFirstParent = firstParent.trim();
      } catch {
        integrationFirstParent = null;
      }
    }
    return {
      ...result,
      ...compareTopology(c.target, built.graph),
      builtDigest: built.extractionDigest,
      limitations: built.limitations,
      revisions: revisionDistinctions({
        contractBase: c.base,
        contractHead: result.head,
        integrationCommit,
        integrationFirstParent,
        definitions: {
          contract: c.definitionDigest,
          baseline: baseline.definitionDigest,
          built: built.definitionDigest,
        },
        extractions: {
          contractBaseline: c.baselineDigest,
          baseline: baseline.extractionDigest,
          built: built.extractionDigest,
        },
        expected: compareTopology(baseline.graph, c.target),
        observed: compareTopology(baseline.graph, built.graph),
      }),
    };
  } catch {
    return { ...result, reason: "signed contract or exact extraction unavailable" };
  }
}

export async function inspectArchitecture(
  state,
  { keyPath = process.env.SF_ARCHITECTURE_PUBLIC_KEY, run = command, runGh = gh } = {},
) {
  if (!state || !architectureEnabled(state)) return { enabled: false, status: "disabled" };
  const result = {
    enabled: true,
    round: state.round,
    phase: state.phase,
    status: "unavailable",
    advisoryOnly: true,
  };
  try {
    await assertStateDirectory(state);
    const files = architecturePaths(state);
    const bytes = await boundedRead(files.contract);
    const c = checkContract(JSON.parse(bytes), state);
    result.digest = sha(bytes);
    result.base = c.base;
    result.projection = c.projection;
    if (c.intentDigest !== undefined) {
      result.intentDigest = c.intentDigest;
      try {
        result.intentDigestMatches =
          validateIntentWrapper(JSON.parse((await boundedRead(files.intent)).toString("utf8"))) ===
          c.intentDigest;
      } catch {
        result.intentDigestMatches = false;
      }
    }
    const p = paths(state.repo_path);
    // Inspect exact bytes; redact presentation only. The operator must compare
    // the digest with the original payload in the trusted signing context.
    const plan = await boundedRead(p.plan);
    result.planMatches = sha(plan) === c.planDigest;
    result.planPreview = redactSecrets(plan.toString("utf8")).slice(0, 12000);
    result.planTruncated = plan.length > 12000;
    try {
      const draft = await boundedRead(p.draft);
      result.draftMatches = sha(draft) === c.draftDigest;
      result.draftPreview = redactSecrets(draft.toString("utf8")).slice(0, 12000);
      result.draftTruncated = draft.length > 12000;
    } catch {
      result.draftMatches = false;
    }
    result.status = "awaiting-signature";
    try {
      const approved = await readApprovedArchitecture(state, { keyPath, runGh });
      if (approved.digest !== result.digest) fail("Contract changed during inspection");
      result.approvalMethod = approved.method;
      result.status =
        result.planMatches && (!["grill", "issues"].includes(state.phase) || result.draftMatches)
          ? approved.method === "keypair"
            ? "signature-valid"
            : "platform-approved"
          : "inputs-changed";
    } catch {
      /* Missing or invalid approval is never approval. */
    }
    if (
      !result.planMatches ||
      result.intentDigestMatches === false ||
      (["grill", "issues"].includes(state.phase) && !result.draftMatches)
    )
      result.status = "inputs-changed";
    if (["grill", "issues"].includes(state.phase)) {
      const gate = await architectureGate(state, { keyPath, runGh });
      result.gate =
        gate?.status === "signed" &&
        gate.digest === result.digest &&
        ["signature-valid", "platform-approved"].includes(result.status)
          ? "signed"
          : "blocked";
    }
    const clean = (g) => ({
      entities: g.entities
        .slice(0, 50)
        .map((e) => ({ id: redactSecrets(e.id), kind: redactSecrets(e.kind) })),
      relationships: g.relationships
        .slice(0, 100)
        .map((e) => ({
          id: redactSecrets(e.id),
          kind: redactSecrets(e.kind),
          from: redactSecrets(e.from),
          to: redactSecrets(e.to),
        })),
      entityCount: g.entities.length,
      relationshipCount: g.relationships.length,
    });
    result.target = clean(topology(c.target));
    try {
      const actual = await extractAt(state, c.projection, c.base, c.base, run);
      if (
        actual.definitionDigest !== c.definitionDigest ||
        actual.extractionDigest !== c.baselineDigest
      )
        fail("Baseline mismatch");
      result.baseline = clean(actual.graph);
      const delta = compareTopology(actual.graph, c.target);
      result.delta = {
        count: delta.count,
        changes: delta.changes.map((e) => ({ ...e, id: redactSecrets(e.id) })),
      };
      result.limitations = actual.limitations;
    } catch {
      result.baselineUnavailable = true;
    }
    // Recheck after potentially slow extraction; the view is still a snapshot.
    if (["grill", "issues"].includes(state.phase)) {
      const finalGate = await architectureGate(state, { keyPath, runGh });
      if (
        result.gate === "signed" &&
        (finalGate?.status !== "signed" || finalGate.digest !== result.digest)
      ) {
        result.gate = "blocked";
        result.status = "inputs-changed";
      }
    }
    // Never label a stale review as the result of this contract.
    const r = state.architecture_review;
    if (
      r?.round === state.round &&
      r.contractDigest === result.digest &&
      result.status === "signature-valid" &&
      ["topology-match", "deviation", "incomplete"].includes(r.status)
    ) {
      result.review = {
        status: r.status,
        count: Number.isSafeInteger(r.count) ? r.count : null,
        head: SHA.test(r.head || "") ? r.head : null,
        pr: Number.isSafeInteger(r.pr) && r.pr > 0 ? r.pr : null,
      };
    }
    return result;
  } catch {
    return { ...result, status: "unavailable" };
  }
}
