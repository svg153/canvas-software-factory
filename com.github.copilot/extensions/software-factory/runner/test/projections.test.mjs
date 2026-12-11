import test from "node:test";
import assert from "node:assert/strict";
import { parseProjectionIds, normalizeComparison, collectProjectionReview, collectRoundProjections } from "../lib/projections.mjs";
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
