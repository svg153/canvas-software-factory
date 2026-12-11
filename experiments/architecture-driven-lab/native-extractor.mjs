import { readFileSync,readdirSync,realpathSync,statSync } from 'node:fs';
import { join,relative,isAbsolute } from 'node:path';
const req=JSON.parse(readFileSync(0,'utf8'));
const base=realpathSync(req.repository.root);
const dir=realpathSync(join(base,'experiments/architecture-driven-lab/src'));
const rel=relative(base,dir);
if(!rel||rel.startsWith('..')||isAbsolute(rel)) throw Error('Unsafe scope');
const names=readdirSync(dir).sort();
if(!names.length||names.length>10||names.some(n=>!/^[a-z-]+\.mjs$/.test(n))) throw Error('Unexpected fixture scope');
const modules=names.map(n=>n.slice(0,-4));
const entities=modules.map(n=>({id:'module:'+n,kind:'module',label:n}));
const relationships=[];
for(const name of modules){
  const file=realpathSync(join(dir,name+'.mjs'));
  if(relative(dir,file)!==name+'.mjs'||!statSync(file).isFile()||statSync(file).size>16384) throw Error('Unsafe file');
  for(const line of readFileSync(file,'utf8').split('\n')){
    if(/\b(?:import|require)\b|\bexport\s+.*\bfrom\b/.test(line)){
      const match=line.match(/^import \{ [a-zA-Z, ]+ \} from '\.\/([a-z-]+)\.mjs';$/);
      if(!match||!modules.includes(match[1])) throw Error('Unsupported import');
      relationships.push({id:'import:'+name+':'+match[1],kind:'imports',from:'module:'+name,to:'module:'+match[1]});
    }
  }
}
relationships.sort((a,b)=>a.id.localeCompare(b.id));
if(new Set(relationships.map(r=>r.id)).size!==relationships.length) throw Error('Duplicate import');
console.log(JSON.stringify({protocolVersion:0,schema:'graph/v0',presence:'present',entities,relationships}));
