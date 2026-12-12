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
const text = (value) => typeof value === "string" && value.length > 0 && value.length <= 256 && ![...value].some(c => c.charCodeAt(0) < 32);
const fail = (message) => { throw new Error(message); };
const sortById = (a,b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

export const architectureEnabled = (state) => state?.architecture_required === true || process.env.SF_ARCHITECTURE_REQUIRED === "1";

export function architecturePaths(state) {
  if (!Number.isSafeInteger(state.round) || state.round < 1) fail("Invalid architecture round");
  const root = paths(state.repo_path).root;
  const stem = join(root, "architecture-r" + state.round);
  return { target: stem + ".target.json", contract: stem + ".contract.json", signature: stem + ".sig" };
}

async function boundedRead(file, max = LIMIT) {
  const info = await lstat(file);
  if (info.isSymbolicLink() || !info.isFile() || info.size < 1 || info.size > max) fail("Invalid architecture input size");
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const current = await handle.stat();
    if (!current.isFile() || current.size < 1 || current.size > max || current.ino !== info.ino || current.dev !== info.dev) fail("Architecture input changed");
    const buffer = Buffer.alloc(max+1);
    let offset = 0;
    while (offset < buffer.length) {
      const {bytesRead} = await handle.read(buffer,offset,buffer.length-offset,null);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (!offset || offset > max) fail("Invalid architecture input size");
    return buffer.subarray(0,offset);
  } finally { await handle.close(); }
}

async function assertStateDirectory(state) {
  const root=await realpath(state.repo_path);
  const directory=paths(state.repo_path).root;
  if (await realpath(directory)!==join(root,".software-factory")) fail("Unsafe state directory");
}

function validateDraft(bytes) {
  const draft = JSON.parse(bytes);
  if (!Array.isArray(draft.issues) || draft.issues.length !== 1 || !["task",undefined].includes(draft.issues[0]?.type) || !text(draft.issues[0]?.title)) fail("Single executable issue required in architecture mode");
}

// Deliberately only graph topology, not attributes, runtime behavior or completeness.
export function topology(graph) {
  if (graph?.protocolVersion !== 0 || !["graph/v0","dag/v0","architecture/v0"].includes(graph.schema) ||
      graph.presence !== "present" || !Array.isArray(graph.entities) || !Array.isArray(graph.relationships) ||
      !graph.entities.length || graph.entities.length > 500 || graph.relationships.length > 1000 ||
      (graph.missingInputs !== undefined && (!Array.isArray(graph.missingInputs) || graph.missingInputs.length))) {
    fail("Unsupported, absent or incomplete topology");
  }
  const ids = new Set();
  const entities = graph.entities.map(e => {
    if (!text(e?.id) || !text(e?.kind) || ids.has(e.id)) fail("Invalid entity identity");
    ids.add(e.id);
    return { id:e.id, kind:e.kind };
  }).sort(sortById);
  const edges = new Set();
  const relationships = graph.relationships.map(r => {
    if (!text(r?.id) || !text(r?.kind) || edges.has(r.id) || !ids.has(r.from) || !ids.has(r.to)) fail("Invalid relationship identity");
    edges.add(r.id);
    return { id:r.id, kind:r.kind, from:r.from, to:r.to };
  }).sort(sortById);
  return { protocolVersion:0, schema:graph.schema, presence:"present", entities, relationships };
}

export function compareTopology(target, actual) {
  const a = topology(target), b = topology(actual);
  if (a.schema !== b.schema) fail("Architecture schema changed");
  const changes = [];
  for (const kind of ["entities","relationships"]) {
    const before = new Map(a[kind].map(e => [e.id,e]));
    const after = new Map(b[kind].map(e => [e.id,e]));
    for (const id of [...new Set([...before.keys(),...after.keys()])].sort()) {
      const l = before.get(id), r = after.get(id);
      if (JSON.stringify(l) !== JSON.stringify(r)) changes.push({collection:kind,id,status:!l?"added":!r?"removed":"modified"});
    }
  }
  return { status:changes.length?"deviation":"topology-match", count:changes.length, changes:changes.slice(0,20) };
}

async function command(binary,args,cwd) {
  return (await exec(binary,args,{cwd,timeout:30000,maxBuffer:4*1024*1024,windowsHide:true})).stdout.trim();
}
async function extractAt(state, id, revision, base, run = command) {
  let binary;
  for (const candidate of ["projections","gh-projections"]) {
    try { if (await run(candidate,["--version"],state.repo_path) === "projections 0.4.0") { binary=candidate; break; } } catch { /* optional */ }
  }
  if (!binary) fail("Pinned Projections 0.4.0 unavailable");
  const raw = await run(binary,["show",revision,"-p",id,"--definition-revision",base,"--json","--no-cache"],state.repo_path);
  const d = JSON.parse(raw);
  const p = d.provenance;
  if (d.format !== "projections.extraction" || d.version !== 0 || d.projection?.id !== id ||
      p?.revision?.kind !== "commit" || p.revision.commit !== revision || p.revision.dirty !== false ||
      !/^sha256:[a-f0-9]{64}$/.test(p.definitionDigest || "") || !DIGEST.test(d.digest || "") ||
      typeof p.definition?.extractor !== "string" ||
      !Array.isArray(p.limitations) || p.limitations.some(l => !KNOWN_LIMITATIONS.has(l)) ||
      p.execution?.fidelity !== "exact") fail("Unbound or limited native extraction");
  return { graph:topology(d.extraction), definitionDigest:p.definitionDigest, extractionDigest:d.digest, limitations:p.limitations };
}

function checkContract(c,state) {
  if (c?.format !== "sf-architecture-contract/v1" || c.repo !== state.repo || c.round !== state.round ||
      !REPO.test(c.repo) || !SHA.test(c.base || "") || !ID.test(c.projection || "") ||
      c.cli !== "0.4.0" || c.scope !== "single-pr-topology" ||
      !DIGEST.test(c.planDigest || "") || !DIGEST.test(c.draftDigest || "") ||
      !DIGEST.test(c.baselineDigest || "") || !/^sha256:[a-f0-9]{64}$/.test(c.definitionDigest || "")) {
    fail("Contract does not bind this repository and round");
  }
  topology(c.target);
  return c;
}

export async function prepareArchitecture(state,{run=command}={}) {
  if (!architectureEnabled(state) || state.phase !== "grill") fail("Enable architecture mode and finish Grill first");
  const grill = (state.tasks || []).filter(t => t.round === state.round && t.phase === "grill");
  if (!grill.length || grill.some(t => t.status !== "done")) fail("Grill must complete successfully before sealing");
  await assertStateDirectory(state);
  const files = architecturePaths(state);
  const p = paths(state.repo_path);
  const request = JSON.parse(await boundedRead(files.target));
  if (!ID.test(request.projection || "") || !SHA.test(request.base || "") || !REPO.test(state.repo || "")) fail("Invalid target projection or base");
  if (await run("git",["rev-parse","HEAD"],state.repo_path) !== request.base) fail("Target base is not current checkout HEAD");
  const baseline = await extractAt(state,request.projection,request.base,request.base,run);
  const target = topology(request.target);
  if (target.schema !== baseline.graph.schema) fail("Target schema differs from baseline");
  const planBytes = await boundedRead(p.plan);
  const draftBytes = await boundedRead(p.draft);
  validateDraft(draftBytes);
  const contract = checkContract({
    format:"sf-architecture-contract/v1", repo:state.repo, round:state.round, base:request.base,
    cli:"0.4.0", scope:"single-pr-topology", projection:request.projection,
    definitionDigest:baseline.definitionDigest, baselineDigest:baseline.extractionDigest,
    planDigest:sha(planBytes), draftDigest:sha(draftBytes), target,
  },state);
  const bytes = Buffer.from(JSON.stringify(contract,null,2)+"\n");
  // Exclusive creation: never silently replace the signing payload.
  await writeFile(files.contract,bytes,{flag:"wx",mode:0o600});
  return { status:"awaiting-signature", path:files.contract, signature:files.signature, digest:sha(bytes), contract };
}

async function trustedKey(state, keyPath) {
  if (!keyPath || !isAbsolute(keyPath)) fail("External absolute public key path required");
  const keyFile = await realpath(keyPath);
  const root = await realpath(state.repo_path);
  const rel = relative(root,keyFile);
  if (!rel || (!rel.startsWith(".."+(process.platform==="win32"?"\\":"/")) && rel !== ".." && !isAbsolute(rel))) fail("Public key must be outside target checkout");
  const key = createPublicKey(await boundedRead(keyFile,16384));
  if (key.asymmetricKeyType !== "ed25519") fail("Expected Ed25519 public key");
  return key;
}

export async function readApprovedArchitecture(state,{keyPath=process.env.SF_ARCHITECTURE_PUBLIC_KEY,checkInputs=false}={}) {
  await assertStateDirectory(state);
  const files = architecturePaths(state);
  const bytes = await boundedRead(files.contract);
  const signature = await boundedRead(files.signature,64);
  const key = await trustedKey(state,keyPath);
  if (signature.length !== 64 || !verify(null,bytes,key,signature)) fail("Architecture signature invalid");
  const contract = checkContract(JSON.parse(bytes),state);
  let draftRaw;
  if (checkInputs) {
    const p = paths(state.repo_path);
    const planBytes=await boundedRead(p.plan), draftBytes=await boundedRead(p.draft);
    if (sha(planBytes) !== contract.planDigest || sha(draftBytes) !== contract.draftDigest) fail("Plan or issue draft changed after signature");
    validateDraft(draftBytes);
    draftRaw=draftBytes.toString("utf8");
  }
  return { contract, digest:sha(bytes), ...(checkInputs?{draftRaw}:{}) };
}

export async function architectureGate(state, options={}) {
  if (!architectureEnabled(state)) return null;
  try {
    const approved = await readApprovedArchitecture(state,{...options,checkInputs:true});
    const grill = (state.tasks || []).filter(t => t.round === state.round && t.phase === "grill");
    if (!grill.length || grill.some(t => t.status !== "done")) fail("Grill incomplete");
    return { status:"signed", digest:approved.digest, ...(options.includeDraft?{draftRaw:approved.draftRaw}:{}) };
  } catch {
    return { status:"blocked", reason:"architecture_contract_required" };
  }
}

export async function reviewArchitecture(state,{keyPath=process.env.SF_ARCHITECTURE_PUBLIC_KEY,run=command,runGh=gh}={}) {
  const result = { round:state.round, advisoryOnly:true, scope:"single-pr-topology", status:"incomplete" };
  try {
    const {contract:c,digest} = await readApprovedArchitecture(state,{keyPath});
    result.contractDigest=digest;
    if (sha(await boundedRead(paths(state.repo_path).plan)) !== c.planDigest) return {...result,reason:"plan changed after approval"};
    result.projection=c.projection;
    result.base=c.base;
    const prs=[...new Set((state.prs || []).filter(p=>p.round===state.round).map(p=>p.number))];
    if (prs.length!==1 || !Number.isSafeInteger(prs[0]) || prs[0]<1) return {...result,reason:"exactly one recorded PR required"};
    const pr=prs[0];
    result.pr=pr;
    const read=async()=>JSON.parse(await runGh(["api","repos/"+c.repo+"/pulls/"+pr]));
    const meta=await read();
    if (meta.base?.repo?.full_name!==c.repo || meta.base.sha!==c.base || !SHA.test(meta.head?.sha || "")) return {...result,reason:"PR base or head not bound to contract"};
    result.head=meta.head.sha;
    const baseline=await extractAt(state,c.projection,c.base,c.base,run);
    if (baseline.definitionDigest!==c.definitionDigest || baseline.extractionDigest!==c.baselineDigest) return {...result,reason:"baseline provenance changed"};
    const built=await extractAt(state,c.projection,result.head,c.base,run);
    if (built.definitionDigest!==c.definitionDigest) return {...result,reason:"definition provenance changed"};
    const latest=await read();
    if (latest.base?.repo?.full_name!==c.repo || latest.base?.sha!==c.base || latest.head?.sha!==result.head) return {...result,reason:"PR changed during review"};
    const confirmed=await readApprovedArchitecture(state,{keyPath});
    if (confirmed.digest!==digest || sha(await boundedRead(paths(state.repo_path).plan))!==c.planDigest) return {...result,reason:"contract or plan changed during review"};
    return {...result,...compareTopology(c.target,built.graph),builtDigest:built.extractionDigest,limitations:built.limitations};
  } catch { return {...result,reason:"signed contract or exact extraction unavailable"}; }
}


export async function inspectArchitecture(state,{keyPath=process.env.SF_ARCHITECTURE_PUBLIC_KEY,run=command}={}) {
  if (!state || !architectureEnabled(state)) return {enabled:false,status:"disabled"};
  const result={enabled:true,round:state.round,phase:state.phase,status:"unavailable",advisoryOnly:true};
  try {
    await assertStateDirectory(state);
    const files=architecturePaths(state);
    const bytes=await boundedRead(files.contract);
    const c=checkContract(JSON.parse(bytes),state);
    result.digest=sha(bytes);
    result.base=c.base;
    result.projection=c.projection;
    const p=paths(state.repo_path);
    // Inspect exact bytes; redact presentation only. The operator must compare
    // the digest with the original payload in the trusted signing context.
    const plan=await boundedRead(p.plan);
    result.planMatches=sha(plan)===c.planDigest;
    result.planPreview=redactSecrets(plan.toString("utf8")).slice(0,12000);
    result.planTruncated=plan.length>12000;
    try {
      const draft=await boundedRead(p.draft);
      result.draftMatches=sha(draft)===c.draftDigest;
      result.draftPreview=redactSecrets(draft.toString("utf8")).slice(0,12000);
      result.draftTruncated=draft.length>12000;
    } catch { result.draftMatches=false; }
    result.status="awaiting-signature";
    try {
      const approved=await readApprovedArchitecture(state,{keyPath});
      if (approved.digest!==result.digest) fail("Contract changed during inspection");
      result.status=result.planMatches && (!["grill","issues"].includes(state.phase)||result.draftMatches) ? "signature-valid" : "inputs-changed";
    } catch { /* Missing or invalid signature is never approval. */ }
    if (!result.planMatches || (["grill","issues"].includes(state.phase)&&!result.draftMatches)) result.status="inputs-changed";
    if (["grill","issues"].includes(state.phase)) {
      const gate=await architectureGate(state,{keyPath});
      result.gate=gate?.status==="signed" && gate.digest===result.digest && result.status==="signature-valid"?"signed":"blocked";
    }
    const clean=(g)=>({
      entities:g.entities.slice(0,50).map(e=>({id:redactSecrets(e.id),kind:redactSecrets(e.kind)})),
      relationships:g.relationships.slice(0,100).map(e=>({id:redactSecrets(e.id),kind:redactSecrets(e.kind),from:redactSecrets(e.from),to:redactSecrets(e.to)})),
      entityCount:g.entities.length,relationshipCount:g.relationships.length
    });
    result.target=clean(topology(c.target));
    try {
      const actual=await extractAt(state,c.projection,c.base,c.base,run);
      if (actual.definitionDigest!==c.definitionDigest||actual.extractionDigest!==c.baselineDigest) fail("Baseline mismatch");
      result.baseline=clean(actual.graph);
      const delta=compareTopology(actual.graph,c.target);
      result.delta={count:delta.count,changes:delta.changes.map(e=>({...e,id:redactSecrets(e.id)}))};
      result.limitations=actual.limitations;
    } catch { result.baselineUnavailable=true; }
    // Recheck after potentially slow extraction; the view is still a snapshot.
    if (sha(await boundedRead(files.contract))!==result.digest || sha(await boundedRead(p.plan))!==sha(plan)) return {enabled:true,round:state.round,phase:state.phase,status:"inputs-changed",gate:"blocked",advisoryOnly:true};
    if (["grill","issues"].includes(state.phase)) {
      const finalGate=await architectureGate(state,{keyPath});
      if (result.gate==="signed" && (finalGate?.status!=="signed" || finalGate.digest!==result.digest)) {result.gate="blocked";result.status="inputs-changed";}
    }
    // Never label a stale review as the result of this contract.
    const r=state.architecture_review;
    if (r?.round===state.round && r.contractDigest===result.digest && result.status==="signature-valid" && ["topology-match","deviation","incomplete"].includes(r.status)) {
      result.review={status:r.status,count:Number.isSafeInteger(r.count)?r.count:null,head:SHA.test(r.head||"")?r.head:null,pr:Number.isSafeInteger(r.pr)&&r.pr>0?r.pr:null};
    }
    return result;
  } catch {return {...result,status:"unavailable"};}
}
