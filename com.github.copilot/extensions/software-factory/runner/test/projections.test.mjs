import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectProjectionLayout, parseProjectionIds, normalizeComparison, collectProjectionReview, collectRoundProjections, pinnedCliVersionForLayout } from "../lib/projections.mjs";
const base = "a".repeat(40), head = "b".repeat(40);
const repo = "example/test";
const meta = {base:{sha:base,repo:{full_name:repo}},head:{sha:head}};
const snapshot = {extraction:{entities:[{id:"job:build"}],relationships:[]}};
const doc = {format:"projections.comparison",before:snapshot,after:snapshot,comparison:{changes:[{id:"job:new",status:"added"}]}};
test("normalizes findings without storing raw output",()=>{
  const v=normalizeComparison(doc,"ci");
  assert.equal(v.status,"findings"); assert.equal(v.counts.added,1);
  assert.equal(normalizeComparison({...doc,comparison:{changes:[]}},"ci").status,"no-structural-change");
  assert.equal(normalizeComparison({...doc,after:{extraction:{entities:[],relationships:[]}}},"ci").status,"incomplete");
  assert.equal(normalizeComparison({...doc,error:"bad"},"ci").status,"incomplete");
  assert.throws(()=>parseProjectionIds("../evil"));
});
test("exact revisions, no trust, explicit provider version",async()=>{
  const calls=[];
  const run=async (bin,args)=>{calls.push([bin,args]);if(args[0]==="--version") return "projections 0.4.0"; if(bin==="git") return ""; return JSON.stringify(doc);};
  const r=await collectProjectionReview({repoPath:".",repo,pr:1,ids:["ci"],run,runGh:async()=>JSON.stringify(meta)});
  assert.equal(r.status,"findings"); assert.equal(r.head,head);
  assert.deepEqual(calls.at(-1),["projections",["compare",base+".."+head,"-p","ci","--json","--no-cache"]]);
  assert.ok(calls.every(([,args])=>!args.includes("--trust")));
});
test("changed revisions discard stale evidence and absence cannot pass",async()=>{
  let count=0;
  const run=async (bin,args)=>args[0]==="--version"?"projections 0.4.0":bin==="git"?"":JSON.stringify(doc);
  const r=await collectProjectionReview({repoPath:".",repo,pr:1,ids:["ci"],run,runGh:async()=>JSON.stringify(++count===1?meta:{...meta,head:{sha:"c".repeat(40)}})});
  assert.equal(r.status,"incomplete");assert.deepEqual(r.projections,[]);
  const missing=await collectProjectionReview({repoPath:".",repo,pr:1,ids:["ci"],run:async()=>{throw Error("missing");},runGh:async()=>JSON.stringify(meta)});
  assert.equal(missing.status,"incomplete");
});
test("review round bounded, ignores duplicates and old rounds",async()=>{
  const state={repo,repo_path:".",round:2,prs:[{number:1,round:1},{number:2,round:2},{number:2,round:2},{number:3,round:2},{number:4,round:2},{number:5,round:2}]};
  const result=await collectRoundProjections(state,{rawIds:"ci",collect:async({pr})=>({pr})});
  assert.deepEqual(result.reviews.map(r=>r.pr),[2,3,4]);assert.equal(result.advisoryOnly,true);
});
const layoutRepo=(kind)=>{
  const root=mkdtempSync(join(tmpdir(),"proj-layout-"));
  const dir=join(root,".github","projections");
  mkdirSync(dir,{recursive:true});
  if(kind==="flat") writeFileSync(join(dir,"factory-ci.json"),"{}");
  if(kind==="folder"){mkdirSync(join(dir,"factory-ci"));writeFileSync(join(dir,"factory-ci","projection.json"),"{}");}
  return root;
};
test("detects projections layout and pins the matching CLI version (#453)",()=>{
  const folder=layoutRepo("folder");
  try{
    assert.equal(detectProjectionLayout(folder),"folder");
    assert.equal(pinnedCliVersionForLayout("folder"),"0.6.0");
    assert.equal(pinnedCliVersionForLayout("flat"),"0.4.0");
    assert.equal(pinnedCliVersionForLayout("unknown"),"0.4.0");
  }finally{rmSync(folder,{recursive:true,force:true});}
  const flat=layoutRepo("flat");
  try{assert.equal(detectProjectionLayout(flat),"flat");}finally{rmSync(flat,{recursive:true,force:true});}
  const empty=layoutRepo("empty");
  try{assert.equal(detectProjectionLayout(empty),"unknown");}finally{rmSync(empty,{recursive:true,force:true});}
  assert.equal(detectProjectionLayout(join(tmpdir(),"no-such-projections-dir")),"unknown");
});
test("folder layout runs through the 0.6.0 pin and never falls back to 0.4.0 (#453)",async()=>{
  const root=layoutRepo("folder");
  try{
    const calls=[];
    const run=async (bin,args)=>{calls.push([bin,args]);if(args[0]==="--version") return bin==="gh-projections-060"?"projections 0.6.0":"projections 0.4.0"; if(bin==="git") return ""; return JSON.stringify(doc);};
    const r=await collectProjectionReview({repoPath:root,repo,pr:1,ids:["ci"],cliVersion:"0.6.0",run,runGh:async()=>JSON.stringify(meta)});
    assert.equal(r.version,"0.6.0"); assert.notEqual(r.status,"incomplete");
    assert.deepEqual(calls.slice(0,4).map(([bin])=>bin),["projections","gh-projections","gh-projections-050","gh-projections-060"]);
    assert.deepEqual(calls.at(-1),["gh-projections-060",["compare",base+".."+head,"-p","ci","--json","--no-cache"]]);
  }finally{rmSync(root,{recursive:true,force:true});}
});
test("layout-pinned CLI missing stays fail-closed; production default stays 0.4.0 (#453)",async()=>{
  const root=layoutRepo("folder");
  try{
    const run=async (bin,args)=>{if(args[0]==="--version"){if(bin==="gh-projections") return "projections 0.4.0"; throw Error("missing");} return "";};
    const missing=await collectProjectionReview({repoPath:root,repo,pr:1,ids:["ci"],cliVersion:"0.6.0",run,runGh:async()=>JSON.stringify(meta)});
    assert.equal(missing.status,"incomplete");
    assert.equal(missing.reason,"pinned Projections 0.6.0 not installed");
    const legacy=await collectProjectionReview({repoPath:root,repo,pr:1,ids:["ci"],run:async (bin,args)=>args[0]==="--version"?"projections 0.4.0":bin==="git"?"":JSON.stringify(doc),runGh:async()=>JSON.stringify(meta)});
    assert.equal(legacy.version,"0.4.0"); assert.notEqual(legacy.status,"incomplete");
    await assert.rejects(collectProjectionReview({repoPath:root,repo,pr:1,ids:["ci"],cliVersion:"0.7.0",run,runGh:async()=>JSON.stringify(meta)}));
  }finally{rmSync(root,{recursive:true,force:true});}
});
