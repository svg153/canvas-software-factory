import { readFileSync, realpathSync, statSync } from 'node:fs';
import { join, relative, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const validId = x => typeof x === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(x);
const order = (a,b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
const kinds = new Set(['agent','human','check','delivery']);
export function extract(config) {
  if (!config || !Array.isArray(config.phases) || !Array.isArray(config.edges) || config.phases.length < 1 || config.phases.length > 100 || config.edges.length > 500) throw Error('Invalid pipeline');
  const ids = new Set();
  const entities = config.phases.map(p => {
    if (!p || !validId(p.id) || !kinds.has(p.kind) || ids.has(p.id)) throw Error('Invalid or duplicate phase');
    ids.add(p.id);
    return {id:'phase:'+p.id,kind:'phase',label:p.id,data:{role:p.kind},evidence:[{kind:'file',source:'pipeline.json'}]};
  });
  const seen = new Set();
  const relationships = config.edges.map(e => {
    if (!Array.isArray(e) || e.length !== 2 || !ids.has(e[0]) || !ids.has(e[1]) || e[0]===e[1]) throw Error('Invalid edge');
    const id = 'edge:'+e[0]+':'+e[1];
    if(seen.has(id)) throw Error('Duplicate edge'); seen.add(id);
    return {id,kind:'declared-transition',from:'phase:'+e[0],to:'phase:'+e[1]};
  });
  return {protocolVersion:0,schema:'graph/v0',presence:'present',entities:entities.sort(order),relationships:relationships.sort(order),metadata:{coverage:'declared-pipeline-only'}};
}
export function readPipeline(root) {
  const base=realpathSync(root), file=realpathSync(join(base,'pipeline.json')), rel=relative(base,file), st=statSync(file);
  if(rel!=='pipeline.json' || isAbsolute(rel) || !st.isFile() || st.size>65536) throw Error('Unsafe or oversized pipeline');
  return JSON.parse(readFileSync(file,'utf8'));
}
if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const request=JSON.parse(readFileSync(0,'utf8'));
  if(typeof request.repository?.root!=='string') throw Error('Missing repository.root');
  process.stdout.write(JSON.stringify(extract(readPipeline(request.repository.root)))+'\n');
}
