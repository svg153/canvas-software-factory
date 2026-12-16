// A bounded, precomputed evidence view. It presents native results, does not re-run Projections.
import { readFileSync, writeFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { assessDeclaredFlow } from './conformance.mjs';
const cap=60, maxBytes=32*1024*1024;
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const bounded=s=>esc(String(s??'').slice(0,240));
export function readDocument(path){
  if(statSync(path).size>maxBytes)throw Error('Evidence exceeds input limit');
  const bytes=readFileSync(path);
  return {value:JSON.parse(bytes.toString('utf8')),digest:createHash('sha256').update(bytes).digest('hex')};
}
export function summarize(comparison,sarif){
  const before=comparison?.before?.extraction, after=comparison?.after?.extraction;
  if(comparison?.format!=='projections.comparison'||comparison.version!==0||before?.schema!=='graph/v0'||after?.schema!=='graph/v0'||!Array.isArray(comparison.comparison?.changes))throw Error('Expected native graph comparison v0');
  if(comparison.before?.projection?.id!=='agentic-pipeline'||comparison.after?.projection?.id!=='agentic-pipeline')throw Error('Unexpected projection');
  if(sarif?.version!=='2.1.0'||!Array.isArray(sarif.runs)||sarif.runs.length===0||sarif.runs.some(run=>!Array.isArray(run.results)))throw Error('Expected SARIF results');
  const changes=comparison.comparison.changes;
  const counts={added:0,removed:0,modified:0,unchanged:0};
  const seen=new Set();
  for(const item of changes){
    if(typeof item.id!=='string'||seen.has(item.id)||!Object.hasOwn(counts,item.status))throw Error('Invalid comparison item');
    seen.add(item.id);counts[item.status]++;
  }
  const findings=sarif.runs.flatMap(run=>run.results);
  return {counts,total:changes.length,rows:changes.slice(0,cap),omitted:Math.max(0,changes.length-cap),findings:findings.slice(0,cap),findingTotal:findings.length,declaredFlow:assessDeclaredFlow(after),attribution:comparison.attribution?.status??'unknown'};
}
export function renderEvidence(comparison,sarif,sourceDigests){
  const s=summarize(comparison,sarif), flow=s.declaredFlow;
  const rows=s.rows.map(x=>'<tr><td>'+bounded(x.id)+'</td><td>'+bounded(x.status)+'</td></tr>').join('');
  const findings=s.findings.map(x=>'<li>'+bounded(x.ruleId)+' · '+bounded(x.level)+' · '+bounded(x.message?.text)+'</li>').join('');
  return '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>ADAD precomputed evidence</title><style>:root{color-scheme:light dark}body{font:16px system-ui;margin:20px;line-height:1.55}main{max-width:1000px;margin:auto}section{border:1px solid #8888;border-radius:12px;padding:16px;margin:12px 0}table{width:100%;border-collapse:collapse;overflow-wrap:anywhere}td,th{padding:7px;border-bottom:1px solid #8886;text-align:left}code{overflow-wrap:anywhere}h2{font-size:20px}.counts{display:flex;flex-wrap:wrap;gap:14px}.counts span{padding:8px 12px;border:1px solid #8888;border-radius:8px}</style><main><h1>ADAD precomputed evidence</h1><p>Synthetic declared-flow experiment. No runtime proof, approval, or authenticated provenance.</p><section><h2>Native comparison</h2><p>'+s.total+' comparison records; attribution: '+bounded(s.attribution)+'</p><div class="counts">'+Object.entries(s.counts).map(([k,v])=>'<span>'+esc(k)+': '+v+'</span>').join('')+'</div><details open><summary>First '+s.rows.length+' records ('+s.omitted+' omitted; full JSON retained)</summary><table><thead><tr><th>Native ID</th><th>Status</th></tr></thead><tbody>'+rows+'</tbody></table></details></section><section><h2>Native rule report (provided SARIF)</h2><p>'+s.findingTotal+' reported findings. Zero findings is not a proof of runtime conformance.</p><ul>'+findings+'</ul><p>Additional findings omitted: '+Math.max(0,s.findingTotal-cap)+'.</p></section><section><h2>Independent declared-path assessment</h2><p>Review declared: '+esc(flow.reviewDeclared)+' · Every declared delivery path includes review: '+esc(flow.reviewOnEveryDeclaredDeliveryPath)+'</p><p>Delivery reachable: '+esc(flow.deliveryReachable)+'</p>'+(flow.bypassWitness.length?'<p><strong>Bypass witness:</strong> '+flow.bypassWitness.map(bounded).join(' → ')+'</p>':'')+'<p>'+esc(flow.scope)+'</p></section><section><h2>Evidence identity</h2><p>Digests identify supplied bytes; they do not prove source authenticity or bind SARIF independently. Keep the original JSON and CI receipt.</p><p>Comparison SHA-256: <code>'+bounded(sourceDigests.comparison)+'</code></p><p>SARIF SHA-256: <code>'+bounded(sourceDigests.sarif)+'</code></p></section></main></html>';
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const [c,s,o]=process.argv.slice(2);
  if(!c||!s||!o)throw Error('Usage: node precomputed-evidence.mjs comparison.json report.sarif output.html');
  const a=readDocument(c), b=readDocument(s);
  writeFileSync(o,renderEvidence(a.value,b.value,{comparison:a.digest,sarif:b.digest}));
}
