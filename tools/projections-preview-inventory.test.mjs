import test from "node:test";
import assert from "node:assert/strict";
import { planPreviewInventory } from "./projections-preview-inventory.mjs";
const now=Date.parse("2026-12-11T00:00:00Z");
const make=(n)=>({ref:"refs/heads/projections-preview/pr-"+n,object:{sha:"a".repeat(40)}});
test("closed age, protected, open and missing metadata are distinguished",async()=>{
  const data={1:{number:1,state:"closed",closed_at:"2026-11-01T00:00:00Z"},2:{number:2,state:"closed",closed_at:"2026-12-01T00:00:00Z"},3:{number:3,state:"open"},4:{number:4,state:"closed",closed_at:"2026-10-01T00:00:00Z"}};
  const r=await planPreviewInventory([1,2,3,4,5].map(make),{now,protectedPrs:[4],getPr:async n=>{if(!data[n])throw Error("missing");return data[n];}});
  assert.equal(r.dryRun,true);
  assert.deepEqual(r.records.map(x=>x.decision),["candidate","retain","retain","retain","retain"]);
  assert.equal(r.records[0].sha,"a".repeat(40));
  assert.equal(r.records[3].reason,"protected research/article evidence");
});
test("unowned refs, invalid dates and wrong PR metadata never become candidates",async()=>{
  const r=await planPreviewInventory([{ref:"refs/heads/main",object:{sha:"a".repeat(40)}},make(1),make(2),make("03")],{now,getPr:async n=>({number:n===1?10:2,state:"closed",closed_at:"not a date"})});
  assert.ok(r.records.every(x=>x.decision==="retain"));
});
test("bounded inventory reports partial, not complete",async()=>{
  const r=await planPreviewInventory([make(1),make(2)],{now,limit:1,getPr:async n=>({number:n,state:"open"})});
  assert.equal(r.partial,true);assert.equal(r.inspected,1);
});
