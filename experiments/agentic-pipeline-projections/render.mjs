// Independent static prototype, not a native renderer or approval.
import { readFileSync,writeFileSync } from 'node:fs';
import { extract } from './.github/projections/agentic-pipeline/extract.mjs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { assessDeclaredFlow } from './conformance.mjs';
const escape = s => String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function delta(a,b){ const am=new Map(a.map(x=>[x.id,x])), bm=new Map(b.map(x=>[x.id,x])); return [...new Set([...am.keys(),...bm.keys()])].sort().map(id=>({id,status:!bm.has(id)?'Missing':!am.has(id)?'Unexpected':JSON.stringify(am.get(id))!==JSON.stringify(bm.get(id))?'Changed':'Match'})); }
export function render(plan,built){
 const rows=[...delta(plan.entities,built.entities),...delta(plan.relationships,built.relationships)];
 const n=rows.filter(x=>x.status!=='Match').length;
 const assessment=assessDeclaredFlow(built);
 const checks=[['Review phase declared',assessment.reviewDeclared],['Delivery reachable from implementation',assessment.deliveryReachable],['Every declared implementation-to-delivery path includes review',assessment.reviewOnEveryDeclaredDeliveryPath]];
 const checkPanel='<section><h2>Declared-flow checks</h2><p>Independent graph check, not the native rule engine.</p><ul>'+checks.map(([name,value])=>'<li>'+escape(name)+': <strong class="'+(value==='pass'?'Match':value==='warn'?'Missing':'Changed')+'">'+escape(value)+'</strong></li>').join('')+'</ul>'+(assessment.bypassWitness.length?'<p><strong>Bypass witness:</strong> '+assessment.bypassWitness.map(escape).join(' → ')+'</p>':'')+'<p>'+escape(assessment.scope)+'</p></section>';
 const panel=(name,doc)=>'<section><h2>'+name+'</h2><ul>'+doc.entities.map(x=>'<li>'+escape(x.label)+' ('+escape(x.data.role)+')</li>').join('')+'</ul><details><summary>Declared transitions</summary><ul>'+doc.relationships.map(x=>'<li>'+escape(x.from)+' to '+escape(x.to)+'</li>').join('')+'</ul></details></section>';
 return '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Architectural intent conformance prototype</title><style>body{font:16px system-ui;background:#f6f8fa;color:#17212b;margin:24px}main{max-width:950px;margin:auto}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:16px}section{background:white;border:1px solid #d0d7de;border-radius:12px;padding:20px;margin:12px 0}table{width:100%;border-collapse:collapse}td,th{padding:9px;text-align:left;border-bottom:1px solid #d8dee4}.Missing{color:#a12722}.Unexpected,.Changed{color:#854d0e}.Match{color:#17643a}</style><main><h1>Architectural intent conformance</h1><p>Synthetic fixture; declared structure only; no runtime proof or approval</p><p><strong>'+n+' structural differences</strong></p><div class="grid">'+panel('Planned',plan)+panel('Built (simulated)',built)+ '</div>'+checkPanel+'<section><h2>Changes by entity and transition</h2><table><thead><tr><th>Stable ID</th><th>Status</th></tr></thead><tbody>'+rows.map(x=>'<tr><td>'+escape(x.id)+'</td><td class="'+x.status+'">'+x.status+'</td></tr>').join('')+'</tbody></table></section></main></html>';
}
if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)){const [p,b,o]=process.argv.slice(2);if(!p||!b||!o)throw Error('Usage: node render.mjs planned.json built.json output.html');writeFileSync(o,render(extract(JSON.parse(readFileSync(p))),extract(JSON.parse(readFileSync(b)))));}
