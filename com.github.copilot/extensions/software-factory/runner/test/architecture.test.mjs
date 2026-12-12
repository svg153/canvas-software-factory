import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { createIssuesFromDraft } from "../lib/gh.mjs";
import { defaultState, paths, saveState } from "../lib/state.mjs";
import { architecturePaths, prepareArchitecture, architectureGate, reviewArchitecture, compareTopology, inspectArchitecture } from "../lib/architecture.mjs";
const base="a".repeat(40),head="b".repeat(40);
const graph={protocolVersion:0,schema:"dag/v0",presence:"present",entities:[{id:"job:build",kind:"job"},{id:"job:test",kind:"job"}],relationships:[{id:"link",kind:"precedes",from:"job:build",to:"job:test"}]};
const changed={...graph,entities:[...graph.entities,{id:"job:review",kind:"job"}],relationships:[...graph.relationships,{id:"extra",kind:"precedes",from:"job:test",to:"job:review"}]};
const doc=(revision,g=graph)=>({format:"projections.extraction",version:0,projection:{id:"ci"},extraction:g,digest:"c".repeat(64),provenance:{revision:{kind:"commit",commit:revision,dirty:false},definitionDigest:"sha256:"+"d".repeat(64),definition:{extractor:"github-actions-jobs"},limitations:[],execution:{fidelity:"exact"}}});
const run=async (bin,args)=>bin==="git"?base:args[0]==="--version"?"projections 0.4.0":JSON.stringify(doc(args[1],args[1]===head?changed:graph));
const pr={base:{repo:{full_name:"example/repo"},sha:base},head:{sha:head}};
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
  const advance=()=>JSON.parse(execFileSync(process.execPath,[decodeURIComponent(cli.pathname), "advance",state.repo_path,"--dry","--no-intake"],{encoding:"utf8",env:{...process.env,SF_ARCHITECTURE_PUBLIC_KEY:keyPath}}));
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
  const options={keyPath,run,runGh:async()=>JSON.stringify(pr)};
  assert.equal((await reviewArchitecture(state,options)).status,"topology-match");
  const drift=async (bin,args)=>args[0]==="show"&&args[1]===head?JSON.stringify(doc(head,graph)):run(bin,args);
  const r=await reviewArchitecture(state,{...options,run:drift});
  assert.equal(r.status,"deviation");assert.equal(r.count,2);
  let reads=0;
  const stale=await reviewArchitecture(state,{...options,runGh:async()=>JSON.stringify(++reads===1?pr:{...pr,head:{sha:"e".repeat(40)}})});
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
  const options={keyPath,run,runGh:async()=>JSON.stringify(pr)};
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
