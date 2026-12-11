// Static pilot extractor. Never import or execute the examined repository.
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const runner = 'com.github.copilot/extensions/software-factory/runner/lib/';
export const paths = { pipeline: runner + 'state.mjs', topology: runner + 'harnesses.mjs' };

export function extract(kind, source) {
  const path = paths[kind];
  if (!path) throw new Error('Unsupported projection kind');
  const entities = [];
  const relationships = [];
  const evidence = [{ kind: 'file', source: path }];
  if (kind === 'pipeline') {
    // This observes the declared phase order, not actual transition/gate behavior.
    const match = source.match(/^export const PHASES = (\[[^\r\n]+\]);\s*$/m);
    if (!match) throw new Error('Unrecognized PHASES declaration');
    const phases = JSON.parse(match[1]);
    if (!Array.isArray(phases) || !phases.length || phases.some(p => typeof p !== 'string' || !/^[a-z][a-z-]*$/.test(p)) || new Set(phases).size !== phases.length) {
      throw new Error('Invalid phase declaration');
    }
    phases.forEach((phase, index) => {
      entities.push({ id: 'phase:' + phase, kind: 'phase', label: phase, data: { order: index }, evidence });
      if (index) {
        const previous = phases[index - 1];
        relationships.push({ id: 'order:' + previous + ':' + phase, kind: 'declared-order', from: 'phase:' + previous, to: 'phase:' + phase });
      }
    });
  } else {
    const registry = source.match(/^export const HARNESSES = \{\s*\n([\s\S]*?)^\};/m);
    if (!registry) throw new Error('Unrecognized HARNESSES registry');
    const rows = registry[1].split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith('//'));
    for (const row of rows) {
      const match = row.match(/^([a-z][a-z0-9-]*):\s*\{\s*id:\s*'([^']+)',(.*)\},$/);
      if (!match || match[1] !== match[2]) throw new Error('Unrecognized harness declaration');
      const body = match[3];
      const headless = body.match(/\bheadless:\s*(true|false)\b/);
      const bin = body.match(/\bbin:\s*'([^']+)'/);
      if (!headless || (headless[1] === 'true' && !bin)) throw new Error('Missing harness metadata');
      const id = match[1];
      entities.push({ id: 'harness:' + id, kind: 'harness', label: id, data: { headless: headless[1] === 'true', ...(bin ? { executable: bin[1] } : {}) }, evidence });
    }
    if (!entities.length || new Set(entities.map(e => e.id)).size !== entities.length) throw new Error('Invalid harness registry');
  }
  const byId = (a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  return { protocolVersion: 0, schema: 'graph/v0', presence: 'present', entities: entities.sort(byId), relationships: relationships.sort(byId), metadata: { coverage: kind === 'pipeline' ? 'declared-phase-order-only' : 'declared-harness-registry-only' } };
}

export function readSource(root, kind) {
  if (!paths[kind]) throw new Error('Unsupported projection kind');
  const base = realpathSync(root);
  const target = realpathSync(join(base, paths[kind]));
  const rel = relative(base, target);
  if (!rel || rel.startsWith('..') || isAbsolute(rel) || statSync(target).size > 1024 * 1024 || !statSync(target).isFile()) throw new Error('Unsafe or oversized source');
  return readFileSync(target, 'utf8');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const kind = process.argv[2];
  const request = JSON.parse(readFileSync(0, 'utf8'));
  if (!request.repository?.root || typeof request.repository.root !== 'string') throw new Error('Missing repository.root');
  process.stdout.write(JSON.stringify(extract(kind, readSource(request.repository.root, kind))) + '\n');
}
