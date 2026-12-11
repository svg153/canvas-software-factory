import assert from 'node:assert/strict';
import { execFileSync,spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync,writeFileSync,readFileSync,mkdtempSync,cpSync,rmSync } from 'node:fs';
import { join,resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { extract } from './extract.mjs';
const prefix='experiments/architecture-driven-lab/';
const id='lab-pricing-architecture';
const cli=process.env.PROJECTIONS_CLI||'projections';
const out=resolve(process.env.LAB_OUTPUT||'artifacts/architecture-driven-lab');
const planRev=process.env.PLAN_REV||'';
const head=process.env.BUILT_REV||'';
const run=(bin,args,cwd=process.cwd())=>execFileSync(bin,args,{cwd,encoding:'utf8',timeout:60000,maxBuffer:16*1024*1024});
const git=(...args)=>run('git',args);
const sha=s=>createHash('sha256').update(s).digest('hex');
const write=(name,doc)=>writeFileSync(join(out,name+'.json'),JSON.stringify(doc,null,2)+'\n');
const parse=name=>JSON.parse(readFileSync(join(out,name+'.json'),'utf8'));
const frozen=[prefix+'intent.json',prefix+'acceptance.test.mjs',prefix+'extract.mjs',prefix+'native-extractor.mjs'];
assert.match(planRev,/^[a-f0-9]{40}$/);
assert.match(head,/^[a-f0-9]{40}$/);
assert.equal(git('rev-parse','HEAD').trim(),head,'Review exact checked-out implementation');
assert.equal(run(cli,['--version']).trim(),'projections 0.4.0');
git('merge-base','--is-ancestor',planRev,head);
assert.notEqual(planRev,head);
mkdirSync(out,{recursive:true});
const frozenDigests={};
// A first CI run rejected the original scope syntax. Preserve the pre-implementation
// intent, baseline, acceptance tests, extractor and rule; record this tooling repair
// explicitly rather than moving the plan revision after implementation.
const definitionPath='.github/projections/'+id+'.json';
const verifierPath=prefix+'verify.mjs';
const originalDefinition=git('show',planRev+':'+definitionPath);
const repairedDefinition=git('show',head+':'+definitionPath);
assert.equal(repairedDefinition,originalDefinition.replace('"experiments/architecture-driven-lab/src/**"','"experiments/architecture-driven-lab/src"'));
assert.notEqual(originalDefinition,repairedDefinition);
const rulePath='.github/projections/'+id+'.rules.yaml';
const originalRule=git('show',planRev+':'+rulePath);
const repairedRule=git('show',head+':'+rulePath);
assert.equal(repairedRule,originalRule+'      reach: direct\n');
const toolingCorrections={
  rule:{before:sha(originalRule),after:sha(repairedRule)},
  reason:'Native CLI rejected execution.scope glob and never rule lacking reach. Repaired directory scope and explicit direct reach; intent and acceptance unchanged. Verifier amended after implementation to record corrections.',
  definition:{before:sha(originalDefinition),after:sha(repairedDefinition)},
  verifier:{before:sha(git('show',planRev+':'+verifierPath)),after:sha(git('show',head+':'+verifierPath))}
};
function validateIntent(readPlan,readBuilt){
  for(const file of frozen){
    const baseline=readPlan(file);
    assert.equal(readBuilt(file),baseline,'Frozen plan/check changed: '+file);
    frozenDigests[file]=sha(baseline);
  }
}
validateIntent(file=>git('show',planRev+':'+file),file=>git('show',head+':'+file));
// Explicit negative control: a changed intent or test may not silently become the acceptance criterion.
assert.throws(()=>validateIntent(file=>git('show',planRev+':'+file),file=>git('show',head+':'+file)+(file.endsWith('intent.json')?' ':'')),/Frozen plan\/check changed/);
const intent=JSON.parse(git('show',planRev+':'+prefix+'intent.json'));
assert.equal(intent.status,'proposed-for-demo');
const baseline=extract(planRev),target=intent.target,built=extract(head);
write('baseline',baseline);write('target',target);write('built',built);
const compare=(name,before,after)=>{
  run(cli,['compare','-p',id,'--before-extraction',join(out,before+'.json'),'--after-extraction',join(out,after+'.json'),'--output',join(out,name+'.json')]);
  const d=parse(name);
  assert.equal(d.format,'projections.comparison');
  assert.ok(Array.isArray(d.comparison.changes));
  return d.comparison.changes.filter(x=>x.status!=='unchanged').map(x=>({id:x.id,status:x.status}));
};
const expected=compare('current-vs-planned','baseline','target');
assert.deepEqual(expected.map(x=>x.id).sort(),['import:pricing-policy:tax','import:quote:pricing-policy','import:quote:tax','module:pricing-policy'].sort());
const actual=compare('planned-vs-built','target','built');
assert.equal(actual.length,0,'Unexpected structural changes');
const delivered=compare('current-vs-built','baseline','built');
assert.deepEqual(delivered,expected);
const variants=mkdtempSync(join(tmpdir(),'architecture-lab-'));
try {
  function prepare(name,change){
    const dir=join(variants,name);
    mkdirSync(dir,{recursive:true});
    cpSync(prefix+'src',join(dir,'src'),{recursive:true});
    writeFileSync(join(dir,'acceptance.test.mjs'),git('show',planRev+':'+prefix+'acceptance.test.mjs'));
    change(dir);
    return dir;
  }
  function tests(dir,name,success){
    const p=spawnSync(process.execPath,['--test','acceptance.test.mjs'],{cwd:dir,encoding:'utf8',timeout:15000,maxBuffer:1024*1024});
    writeFileSync(join(out,name+'.tap'),(p.stdout||'')+(p.stderr||''));
    assert.equal(p.status,success?0:1,name+' unexpected acceptance result');
  }
  const base=prepare('baseline',dir=>{
    rmSync(join(dir,'src'),{recursive:true});
    mkdirSync(join(dir,'src'));
    for(const n of ['quote','tax'])writeFileSync(join(dir,'src',n+'.mjs'),git('show',planRev+':'+prefix+'src/'+n+'.mjs'));
  });
  tests(base,'baseline-tests',false);
  tests(prepare('built',()=>{}),'built-tests',true);
  // A working implementation that introduces a prohibited direct dependency.
  const drift=prepare('drift',dir=>{
    const f=join(dir,'src','quote.mjs');
    writeFileSync(f,"import { tax } from './tax.mjs';\n"+readFileSync(f,'utf8').replace('return price(cents,loyal);','return price(cents,loyal) + tax(0);'));
  });
  tests(drift,'drift-tests',true);
  // Same architecture, wrong behavior. The structure must not claim to detect it.
  const logic=prepare('logic',dir=>{
    const f=join(dir,'src','pricing-policy.mjs');
    const before=readFileSync(f,'utf8');
    const changed=before.replace('0.9','0.8');
    assert.notEqual(changed,before);
    writeFileSync(f,changed);
  });
  tests(logic,'logic-tests',false);
  // Extract both actual mutated source trees with the frozen native extractor.
  function variantGraph(dir,name){
    const fake=join(dir,'repo',prefix);
    mkdirSync(fake,{recursive:true});
    cpSync(join(dir,'src'),join(fake,'src'),{recursive:true});
    const p=spawnSync(process.execPath,[prefix+'native-extractor.mjs'],{input:JSON.stringify({repository:{root:join(dir,'repo')}}),encoding:'utf8',timeout:15000});
    assert.equal(p.status,0,p.stderr);
    write(name,JSON.parse(p.stdout));
  }
  variantGraph(drift,'drift');
  variantGraph(logic,'logic');
  const driftChanges=compare('planned-vs-drift','target','drift');
  assert.ok(driftChanges.some(x=>x.id==='import:quote:tax'&&x.status==='added'));
  const logicChanges=compare('planned-vs-logic','target','logic');
  assert.equal(logicChanges.length,0);
  // Rule evaluation is advisory; the experiment asserts expected negative evidence.
  for(const name of ['built','drift','logic']){
    run(cli,['enforce','-p',id,'--from',join(out,name+'.json'),'--output',join(out,name+'-rules.json'),'--sarif',join(out,name+'.sarif')]);
    const results=JSON.parse(readFileSync(join(out,name+'.sarif'),'utf8')).runs.flatMap(r=>r.results??[]);
    assert.equal(results.some(r=>r.ruleId===id+'/quote-never-imports-tax-directly'),name==='drift',name+' rule witness');
  }
  for(const name of ['current-vs-planned','current-vs-built','planned-vs-drift']){
    run(cli,['show','--from',join(out,name+'.json'),'--png',join(out,name+'.png')]);
    run(cli,['show','--from',join(out,name+'.json'),'--html',join(out,name+'.html')]);
  }
  write('receipt',{format:'architecture-demo-receipt/v1',planRev,head,planStatus:intent.status,frozenDigests,toolingCorrections,version:'0.4.0',expected,actual,delivered,driftChanges,logicChanges,tests:{baseline:'expected-fail',built:'pass',drift:'pass',logic:'expected-fail'},rules:{built:'no violation',drift:'violation',logic:'no violation'},stalePlan:'rejected',limitations:['Constrained static import grammar, not runtime proof','Plan is proposed, not independently human-approved','Assistant-authored implementation, not autonomous Canvas execution','Rules advisory, no merge authority']});
  console.log(JSON.stringify(parse('receipt')));
} finally {rmSync(variants,{recursive:true,force:true});}
