import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { extract, paths, readSource } from './extract.mjs';

const phaseSource = 'export const PHASES = ["discover", "plan", "grill", "issues", "implement", "review"];';
const registry = "export const HARNESSES = {\n  copilot: { id: 'copilot', bin: 'copilot', headless: true },\n  vscode: { id: 'vscode', headless: false },\n};";
test('actual declared factory phases are extracted with stable order and IDs', () => {
  const x = extract('pipeline', phaseSource);
  assert.equal(x.entities.length, 6);
  assert.equal(x.relationships.length, 5);
  assert.equal(x.entities.find(e => e.id === 'phase:review').data.order, 5);
  assert.deepEqual(extract('pipeline', phaseSource), x);
});
test('removing review changes entities and declared ordering', () => {
  const x = extract('pipeline', phaseSource.replace(', "review"', ''));
  assert.equal(x.entities.length, 5);
  assert.ok(!x.relationships.some(e => e.to === 'phase:review'));
});
test('registry reflects declared headless capability, not permissions', () => {
  const x = extract('topology', registry);
  assert.equal(x.entities.length, 2);
  assert.equal(x.entities.find(e => e.id === 'harness:vscode').data.headless, false);
  assert.deepEqual(x, extract('topology', registry));
});
test('unsupported syntax and duplicate phases fail explicitly', () => {
  for (const input of ['const unrelated = 1;', 'export const PHASES = ["a","a"];']) {
    assert.throws(() => extract('pipeline', input));
  }
  assert.throws(() => extract('topology', registry.replace("headless: false", "headless: getCapability()")));
});
test('reads actual checked-in source as text and rejects an escaping symlink', () => {
  const root = mkdtempSync(join(tmpdir(), 'sf-projections-'));
  const other = mkdtempSync(join(tmpdir(), 'sf-outside-'));
  try {
    const file = join(root, paths.pipeline);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, phaseSource);
    assert.equal(readSource(root, 'pipeline'), phaseSource);
    rmSync(file);
    const outside = join(other, 'state.mjs');
    writeFileSync(outside, phaseSource);
    symlinkSync(outside, file);
    assert.throws(() => readSource(root, 'pipeline'), /Unsafe/);
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(other, { recursive: true, force: true }); }
});
test('real repository inputs are supported', () => {
  assert.ok(extract('pipeline', readSource(process.cwd(), 'pipeline')).entities.length > 0);
  assert.ok(extract('topology', readSource(process.cwd(), 'topology')).entities.length > 0);
});
