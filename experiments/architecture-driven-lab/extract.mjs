import { execFileSync } from 'node:child_process';
const prefix='experiments/architecture-driven-lab/src/';
const git=(...args)=>execFileSync('git',args,{encoding:'utf8',timeout:15000,maxBuffer:1024*1024});
export function extract(revision) {
  if(!/^[a-f0-9]{40}$/.test(revision)) throw Error('Expected exact commit');
  const files=git('ls-tree','-r','--name-only',revision,'--',prefix).trim().split('\n').filter(Boolean);
  if(!files.length || files.length>10 || files.some(f=>!/^experiments\/architecture-driven-lab\/src\/[a-z-]+\.mjs$/.test(f))) throw Error('Unexpected fixture scope');
  const names=files.map(f=>f.slice(prefix.length,-4)).sort();
  const entities=names.map(n=>({id:'module:'+n,kind:'module',label:n}));
  const relationships=[];
  for(const name of names) {
    const source=git('show',revision+':'+prefix+name+'.mjs');
    for(const line of source.split('\n')) {
      // Only a deliberately constrained fixture grammar, not a general JS parser.
      if(/\b(?:import|require)\b|\bexport\s+.*\bfrom\b/.test(line)) {
        const match=line.match(/^import \{ [a-zA-Z, ]+ \} from '\.\/([a-z-]+)\.mjs';$/);
        if(!match || !names.includes(match[1])) throw Error('Unsupported import in '+name);
        const to=match[1];
        relationships.push({id:'import:'+name+':'+to,kind:'imports',from:'module:'+name,to:'module:'+to});
      }
    }
  }
  relationships.sort((a,b)=>a.id.localeCompare(b.id));
  if(new Set(relationships.map(r=>r.id)).size!==relationships.length) throw Error('Duplicate import');
  return {protocolVersion:0,schema:'graph/v0',presence:'present',entities,relationships};
}
