import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
// fileURLToPath handles Windows drive-letter file:// URLs (decodeURIComponent(pathname) would yield "/C:/...").
import { fileURLToPath } from "node:url";
import { createIssuesFromDraft } from "../lib/gh.mjs";
import { defaultState, paths, saveState } from "../lib/state.mjs";
import { architecturePaths, prepareArchitecture, approveArchitecture, architectureGate, reviewArchitecture, compareTopology, inspectArchitecture, architectureIssueBody, architectureTaskMatches, validateArchitecturePr, verifyBoundIssue } from "../lib/architecture.mjs";
import { planPrompt, grillPrompt } from "../lib/prompts.mjs";
const base="a".repeat(40),head="b".repeat(40);
const graph={protocolVersion:0,schema:"dag/v0",presence:"present",entities:[{id:"job:build",kind:"job"},{id:"job:test",kind:"job"}],relationships:[{id:"link",kind:"precedes",from:"job:build",to:"job:test"}]};
const changed={...graph,entities:[...graph.entities,{id:"job:review",kind:"job"}],relationships:[...graph.relationships,{id:"extra",kind:"precedes",from:"job:test",to:"job:review"}]};
const doc=(revision,g=graph)=>({format:"projections.extraction",version:0,projection:{id:"ci"},extraction:g,digest:"c".repeat(64),provenance:{revision:{kind:"commit",commit:revision,dirty:false},definitionDigest:"sha256:"+"d".repeat(64),definition:{extractor:"github-actions-jobs"},limitations:[],execution:{fidelity:"exact"}}});
const run=async (bin,args)=>bin==="git"?base:args[0]==="--version"?"projections 0.4.0":JSON.stringify(doc(args[1],args[1]===head?changed:graph));
const pr={number:1,state:"open",base:{repo:{full_name:"example/repo"},sha:base},head:{sha:head,repo:{full_name:"example/repo"},ref:"task/issue-2"}};
const issueUrl="https://github.com/example/repo/issues/2";
async function bindFixture(state,keyPath) {
  const gate=await architectureGate(state,{keyPath,includeDraft:true});
  assert.equal(gate.status,"signed");
  state.architecture_binding={repo:state.repo,round:state.round,digest:gate.digest,issue:2};
  const task={id:"bound-implement",phase:"implement",round:state.round,issue:{number:2},architecture_digest:gate.digest,status:"done"};
  state.tasks.push(task);
  state.prs=[{number:1,round:state.round,task_id:task.id,architecture_digest:gate.digest}];
  const issue={number:2,html_url:issueUrl,state:"open",title:"Implement review",body:architectureIssueBody(JSON.parse(gate.draftRaw).issues[0],gate.digest)};
  const gh=async args=>JSON.stringify(args[0]==="pr"?{closingIssuesReferences:[{number:2,url:issueUrl}]}:args[1].includes("/issues/")?issue:pr);
  return {task,issue,gh,gate};
}
async function setup(t) {
  const parent=await mkdtemp(join(tmpdir(),"sf-architecture-"));
  t.after(()=>rm(parent,{recursive:true,force:true}));
  const repoPath=join(parent,"repo");
  await mkdir(repoPath);
  const state={...defaultState(repoPath,{repo:"example/repo"}),architecture_required:true,phase:"grill",status:"running",tasks:[{id:"grill",round:1,phase:"grill",status:"done"}],prs:[{round:1,number:1}]};
  const p=paths(repoPath);
  await mkdir(p.root);
  await writeFile(p.plan,"reviewed plan");
  await writeFile(p.draft,JSON.stringify({issues:[{title:"Implement review"}]}));
  const files=architecturePaths(state);
  await writeFile(files.target,JSON.stringify({projection:"ci",base,target:changed}));
  const {publicKey,privateKey}=generateKeyPairSync("ed25519");
  const keyPath=join(parent,"operator.pub.pem");
  await writeFile(keyPath,publicKey.export({type:"spki",format:"pem"}));
  const approve=async()=>writeFile(files.signature,sign(null,await readFile(files.contract),privateKey));
  return {state,p,files,keyPath,approve};
}
test("topology comparison detects missing, added and rewired edges",()=>{
  assert.equal(compareTopology(graph,graph).status,"topology-match");
  assert.equal(compareTopology(graph,changed).count,2);
  assert.equal(compareTopology(graph,{...graph,relationships:[{...graph.relationships[0],from:"job:test"}]}).count,1);
  assert.throws(()=>compareTopology(graph,{...graph,presence:"absent"}));
});
test("no signature, signed plan, tampering, wrong key and exclusive seal",async t=>{
  const {state,p,files,keyPath,approve}=await setup(t);
  assert.equal((await architectureGate(state,{keyPath})).status,"blocked");
  await prepareArchitecture(state,{run});
  await assert.rejects(()=>prepareArchitecture(state,{run}),/EEXIST/);
  assert.equal((await architectureGate(state,{keyPath})).status,"blocked");
  await approve();
  assert.equal((await architectureGate(state,{keyPath})).status,"signed");
  const other=generateKeyPairSync("ed25519").publicKey;
  await writeFile(keyPath,other.export({type:"spki",format:"pem"}));
  assert.equal((await architectureGate(state,{keyPath})).status,"blocked");
  const internal=join(state.repo_path,"untrusted.pem");
  await writeFile(internal,other.export({type:"spki",format:"pem"}));
  assert.equal((await architectureGate(state,{keyPath:internal})).status,"blocked");
  await writeFile(files.contract,"{}");
  assert.equal((await architectureGate(state,{keyPath})).status,"blocked");
  await writeFile(p.plan,"different plan");
});
test("real CLI transition blocks unsigned and modified draft, permits signed Grill",async t=>{
  const {state,p,keyPath,approve}=await setup(t);
  await saveState(state.repo_path,state);
  const cli=new URL("../sf.mjs",import.meta.url);
  const advance=()=>JSON.parse(execFileSync(process.execPath,[fileURLToPath(cli), "advance",state.repo_path,"--dry","--no-intake"],{encoding:"utf8",env:{...process.env,SF_ARCHITECTURE_PUBLIC_KEY:keyPath}}));
  assert.equal(advance().blocked.reason,"architecture_contract_required");
  await prepareArchitecture(state,{run});
  await approve();
  assert.equal(advance().to,"issues");
  await writeFile(p.draft,JSON.stringify({issues:[{title:"Altered"}]}));
  assert.equal(advance().blocked.reason,"architecture_contract_required");
});
test("review binds exact PR revisions and detects topology deviation",async t=>{
  const {state,p,keyPath,approve}=await setup(t);
  await prepareArchitecture(state,{run});
  await approve();
  const {gh}=await bindFixture(state,keyPath);
  const options={keyPath,run,runGh:gh};
  assert.equal((await reviewArchitecture(state,options)).status,"topology-match");
  const drift=async (bin,args)=>args[0]==="show"&&args[1]===head?JSON.stringify(doc(head,graph)):run(bin,args);
  const r=await reviewArchitecture(state,{...options,run:drift});
  assert.equal(r.status,"deviation");assert.equal(r.count,2);
  let reads=0;
  const stale=await reviewArchitecture(state,{...options,runGh:async args=>args[0]==="api"&&args[1].includes("/pulls/")?JSON.stringify(++reads<=2?pr:{...pr,head:{...pr.head,sha:"e".repeat(40)}}):gh(args)});
  assert.equal(stale.status,"incomplete");
  assert.match(stale.reason,/changed during review/);
  await writeFile(p.plan,"changed");
  assert.equal((await reviewArchitecture(state,options)).status,"incomplete");
});
test("failed Grill and multiple issues cannot be sealed",async t=>{
  const {state,p}=await setup(t);
  state.tasks[0].status="failed";
  await assert.rejects(()=>prepareArchitecture(state,{run}),/Grill/);
  state.tasks[0].status="done";
  await writeFile(p.draft,JSON.stringify({issues:[{title:"One"},{title:"Two"}]}));
  await assert.rejects(()=>prepareArchitecture(state,{run}),/Single executable/);
});

test("platform-identity approval binds an allowlisted gh login to the exact contract digest",async t=>{
  const {state,files}=await setup(t);
  const prev=process.env.SF_APPROVAL_ALLOWED_LOGINS;
  t.after(()=>{prev===undefined?delete process.env.SF_APPROVAL_ALLOWED_LOGINS:process.env.SF_APPROVAL_ALLOWED_LOGINS=prev;});
  delete process.env.SF_APPROVAL_ALLOWED_LOGINS;
  await prepareArchitecture(state,{run});
  const runGh=login=>async args=>args[0]==="api"&&args[1]==="user"?JSON.stringify({login,id:42}):(()=>{throw Error("unexpected gh call");})();
  // Fail-closed: no allowlist means neither approval nor platform signing.
  await assert.rejects(()=>approveArchitecture(state,{runGh:runGh("svg153")}),/allow-list/);
  assert.equal((await architectureGate(state,{runGh:runGh("svg153")})).status,"blocked");
  process.env.SF_APPROVAL_ALLOWED_LOGINS="someone-else";
  await assert.rejects(()=>approveArchitecture(state,{runGh:runGh("svg153")}),/not allow-listed/);
  process.env.SF_APPROVAL_ALLOWED_LOGINS="Other, SVG153 ";
  const approval=await approveArchitecture(state,{runGh:runGh("svg153")});
  assert.equal(approval.status,"approved");
  assert.equal(approval.digest,(await architectureGate(state,{runGh:runGh("svg153")})).digest);
  await assert.rejects(()=>approveArchitecture(state,{runGh:runGh("svg153")}),/EEXIST/);
  assert.equal((await architectureGate(state,{runGh:runGh("svg153")})).status,"signed");
  assert.equal((await inspectArchitecture(state,{run,runGh:runGh("svg153")})).status,"platform-approved");
  // Liveness: a live gh identity outside the allowlist invalidates the record.
  process.env.SF_APPROVAL_ALLOWED_LOGINS="someone-else";
  assert.equal((await architectureGate(state,{runGh:runGh("svg153")})).status,"blocked");
  // Contract tampering invalidates the bound approval record.
  process.env.SF_APPROVAL_ALLOWED_LOGINS="Other, SVG153 ";
  const bytes=JSON.parse(await readFile(files.contract));
  await writeFile(files.contract,JSON.stringify({...bytes,planDigest:"f".repeat(64)},null,2)+"\n");
  assert.equal((await architectureGate(state,{runGh:runGh("svg153")})).status,"blocked");
});

test("BOM-prefixed agent-written target and draft seal without failing, digests stay byte-exact",async t=>{
  const {state,p,files,keyPath,approve}=await setup(t);
  await writeFile(files.target,"\uFEFF"+JSON.stringify({projection:"ci",base,target:changed}));
  await writeFile(p.draft,"\uFEFF"+JSON.stringify({issues:[{title:"Implement review"}]}));
  const sealed=await prepareArchitecture(state,{run});
  assert.equal(sealed.status,"awaiting-signature");
  await approve();
  const gate=await architectureGate(state,{keyPath});
  assert.equal(gate.status,"signed");
  // Digests bind the raw bytes including the BOM, so replay validation matches.
  const raw=await readFile(files.target);
  assert.equal(raw[0],0xef);
  assert.deepEqual(JSON.parse(raw.subarray(3).toString("utf8")).projection,"ci");
});

test("read-only inspection shows exact contract, target delta, signature and changed inputs",async t=>{
  const {state,p,files,keyPath,approve}=await setup(t);
  const options={keyPath,run};
  assert.equal((await inspectArchitecture(state,options)).status,"unavailable");
  const sealed=await prepareArchitecture(state,{run});
  let view=await inspectArchitecture(state,options);
  assert.equal(view.status,"awaiting-signature");
  assert.equal(view.gate,"blocked");
  assert.equal(view.digest,sealed.digest);
  assert.equal(view.delta.count,2);
  assert.equal(view.target.entityCount,3);
  assert.equal(view.baseline.entityCount,2);
  await approve();
  view=await inspectArchitecture(state,options);
  assert.equal(view.status,"signature-valid");
  assert.equal(view.gate,"signed");
  assert.equal(view.planMatches,true);
  assert.equal(JSON.stringify(view).includes(keyPath),false);
  assert.equal(JSON.stringify(view).includes(files.signature),false);
  await writeFile(p.plan,"changed");
  view=await inspectArchitecture(state,options);
  assert.equal(view.status,"inputs-changed");
  assert.equal(view.gate,"blocked");
  assert.equal(view.planMatches,false);
  assert.equal((await inspectArchitecture(null,options)).status,"disabled");
});
test("inspection rejects symlinked contract without reading target",async t=>{
  if(process.platform==="win32") return t.skip("symlink privilege not guaranteed");
  const {state,p,files,keyPath}=await setup(t);
  await symlink(p.plan,files.contract);
  const view=await inspectArchitecture(state,{keyPath,run});
  assert.equal(view.status,"unavailable");
  assert.equal(view.digest,undefined);
});

test("issue creation preview consumes signed draft bytes, not a second file read",async t=>{
  const {state,p,keyPath,approve}=await setup(t);
  await prepareArchitecture(state,{run});
  await approve();
  const gate=await architectureGate(state,{keyPath,includeDraft:true});
  assert.equal(gate.status,"signed");
  assert.equal((await architectureGate(state,{keyPath})).draftRaw,undefined);
  await writeFile(p.draft,JSON.stringify({issues:[{title:"Unapproved replacement"}]}));
  const result=await createIssuesFromDraft(state,{dryRun:true,approvedDraftRaw:gate.draftRaw});
  assert.equal(result.length,1);
  assert.equal(result[0].title,"Implement review");
  assert.equal(state.issues.length,0); // dry-run must not mutate state
  assert.equal((await architectureGate(state,{keyPath})).status,"blocked");
});
test("incomplete extraction, absent input and plan mutation during review cannot match",async t=>{
  const {state,p,keyPath,approve}=await setup(t);
  await prepareArchitecture(state,{run});
  await approve();
  const {gh}=await bindFixture(state,keyPath);
  const options={keyPath,run,runGh:gh};
  const missing=async (bin,args)=>args[0]==="show"&&args[1]===head?JSON.stringify(doc(head,{...graph,presence:"absent"})):run(bin,args);
  const partial=async (bin,args)=>args[0]==="show"&&args[1]===head?JSON.stringify(doc(head,{...changed,missingInputs:["source"]})):run(bin,args);
  const unavailable=async (bin,args)=>{if(args[0]==="show")throw Error("CLI unavailable");return run(bin,args);};
  for(const candidate of [missing,partial,unavailable]) assert.equal((await reviewArchitecture(state,{...options,run:candidate})).status,"incomplete");
  const mutation=async (bin,args)=>{
    if(args[0]==="show"&&args[1]===head) await writeFile(p.plan,"changed during extraction");
    return run(bin,args);
  };
  assert.equal((await reviewArchitecture(state,{...options,run:mutation})).status,"incomplete");
});
test("snapshot cannot show a valid gate when plan changes during extraction",async t=>{
  const {state,p,keyPath,approve}=await setup(t);
  await prepareArchitecture(state,{run});
  await approve();
  const mutation=async (bin,args)=>{
    if(args[0]==="show") await writeFile(p.plan,"changed during extraction");
    return run(bin,args);
  };
  const view=await inspectArchitecture(state,{keyPath,run:mutation});
  assert.equal(view.status,"inputs-changed");
  assert.equal(view.gate,"blocked");
});

test("contract-bound issue and PR reject unrelated task, changed body, wrong branch and extra closing references",async t=>{
  const {state,keyPath,approve}=await setup(t);
  await prepareArchitecture(state,{run});
  await approve();
  const {task,issue,gh}=await bindFixture(state,keyPath);
  assert.equal(architectureTaskMatches(state,task),true);
  assert.equal(architectureTaskMatches(state,{...task,issue:{number:99}}),false);
  assert.equal((await validateArchitecturePr(state,task,1,{keyPath,runGh:gh})).number,1);
  await assert.rejects(()=>validateArchitecturePr(state,{...task,issue:{number:99}},1,{keyPath,runGh:gh}),/not bound/);
  const changed=async args=>args[0]==="api"&&args[1].includes("/issues/")?JSON.stringify({...issue,body:"changed"}):gh(args);
  await assert.rejects(()=>verifyBoundIssue(state,{keyPath,runGh:changed}),/signed task/);
  const wrongBranch=async args=>args[0]==="api"&&args[1].includes("/pulls/")?JSON.stringify({...pr,head:{...pr.head,ref:"other"}}):gh(args);
  await assert.rejects(()=>validateArchitecturePr(state,task,1,{keyPath,runGh:wrongBranch}),/task branch/);
  const extra=async args=>args[0]==="pr"?JSON.stringify({closingIssuesReferences:[{number:2,url:issueUrl},{number:3,url:issueUrl.replace(/2$/,"3")}]}):gh(args);
  await assert.rejects(()=>validateArchitecturePr(state,task,1,{keyPath,runGh:extra}),/only the approved issue/);
  await assert.rejects(()=>validateArchitecturePr(state,task,3,{keyPath,runGh:gh}),/one bound PR/);
});
test("fresh issue materialization persists intent and does not retry unknown create outcome",async t=>{
  const {state,keyPath,approve}=await setup(t);
  await prepareArchitecture(state,{run});
  await approve();
  const gate=await architectureGate(state,{keyPath,includeDraft:true});
  const snapshots=[];
  let calls=0;
  const opts={approvedDraftRaw:gate.draftRaw,architectureDigest:gate.digest,persistState:async()=>snapshots.push(structuredClone(state.architecture_binding)),runGh:async args=>{
    assert.equal(args[0],"issue");
    assert.equal(args[1],"create");
    assert.match(args[args.indexOf("--body")+1],/sf-architecture-contract:/);
    calls++;
    throw Error("timeout after remote create");
  }};
  const result=await createIssuesFromDraft(state,opts);
  assert.equal(result.failures.length,1);
  assert.equal(snapshots[0].issue,null);
  await assert.rejects(()=>createIssuesFromDraft(state,opts),/operator reconciliation/);
  assert.equal(calls,1);
});
test("fresh issue materialization records only approved issue and is idempotent on successful replay",async t=>{
  const {state,keyPath,approve}=await setup(t);
  await prepareArchitecture(state,{run});
  await approve();
  const gate=await architectureGate(state,{keyPath,includeDraft:true});
  let calls=0;
  const opts={approvedDraftRaw:gate.draftRaw,architectureDigest:gate.digest,runGh:async args=>{
    assert.equal(args[0],"issue");calls++;return issueUrl;
  }};
  const created=await createIssuesFromDraft(state,opts);
  assert.equal(created[0].number,2);
  assert.equal(state.architecture_binding.issue,2);
  assert.equal((await createIssuesFromDraft(state,opts))[0].reused,true);
  assert.equal(calls,1);
});
test("signed pilot does not adopt an existing issue or add dependencies",async t=>{
  const {state,p}=await setup(t);
  for(const extra of [{number:2},{depends_on:[3]},{parent_id:"root"}]){
    await writeFile(p.draft,JSON.stringify({issues:[{title:"Implement review",...extra}]}));
    await assert.rejects(()=>prepareArchitecture(state,{run}),/fresh independent task/);
  }
});

test("real next dry-run selects approved issue instead of older unrelated backlog",async t=>{
  const {state,keyPath,approve}=await setup(t);
  await prepareArchitecture(state,{run});
  await approve();
  const gate=await architectureGate(state,{keyPath,includeDraft:true});
  state.architecture_binding={repo:state.repo,round:state.round,digest:gate.digest,issue:20};
  state.phase="implement";
  state.prs=[];
  state.issues=[{number:1,title:"Unrelated old work",type:"task"},{number:20,title:"Implement review",type:"task"}];
  await saveState(state.repo_path,state);
  const cli=new URL("../sf.mjs",import.meta.url);
  const output=JSON.parse(execFileSync(process.execPath,[fileURLToPath(cli),"next",state.repo_path,"--dry-run","--no-intake"],{encoding:"utf8",env:{...process.env,SF_ARCHITECTURE_PUBLIC_KEY:keyPath}}));
  assert.equal(output.tasks.length,1);
  assert.match(output.tasks[0].title,/#20\b/);
  assert.doesNotMatch(output.tasks[0].title,/#1\b/);
});

test("architecture work orders carry a projection ID discovery path",()=>{
  // Phase E demo failure: a repo with no repo-local definitions gave the agent no
  // way to find a usable projection ID, so it failed closed and Grill never wrote
  // its report. Plan and Grill work orders must ship the discovery commands.
  const state={...defaultState("C:\\repo"),architecture_required:true};
  for (const prompt of [planPrompt(state,{round:1}),grillPrompt(state,{round:1})]) {
    assert.match(prompt,/projections list --revision <base> --json/);
    assert.match(prompt,/projections extractor list/);
    assert.match(prompt,/projections show <base> -p <id> --definition-revision <base> --json --no-cache/);
    // The CLI rejects a positional base; the note must never teach that form.
    assert.equal(/projections list <base>/.test(prompt),false);
    // Phase E demo failure: the agent prefixed the pinned CLI with an unrelated
    // harness binary and failed closed; the note must pin the binary itself.
    assert.match(prompt,/projections --version/);
    assert.match(prompt,/no lo invoques como subcomando de otro CLI/i);
  }
  const disabled=planPrompt({...state,architecture_required:false},{round:1});
  assert.equal(/projections extractor list/.test(disabled),false);
});
