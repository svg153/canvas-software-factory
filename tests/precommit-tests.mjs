// Tests for the pre-commit hook setup (issue #118): husky + lint-staged +
// ESLint + Prettier. Verifies the configuration exists and that ESLint
// actually fails on lint errors (the hook must block bad commits).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => fs.readFileSync(path.join(repoRoot, p), "utf8");

// Sample files live in a unique scratch dir inside the repo (ESLint flat
// config only lints files under the project root) and are removed before and
// after each run, so leftovers from an interrupted test can never break
// `npm run lint` or future commits.
const SCRATCH_PREFIX = ".tmp-precommit-";
for (const entry of fs.readdirSync(repoRoot)) {
  if (entry.startsWith(SCRATCH_PREFIX)) {
    fs.rmSync(path.join(repoRoot, entry), { recursive: true, force: true });
  }
}
const sampleDir = fs.mkdtempSync(path.join(repoRoot, SCRATCH_PREFIX));
after(() => {
  fs.rmSync(sampleDir, { recursive: true, force: true });
});

function runEslint(file) {
  return execFileSync(
    process.execPath,
    [path.join(repoRoot, "node_modules", "eslint", "bin", "eslint.js"), "--no-warn-ignored", file],
    { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
}

test("husky pre-commit hook runs lint-staged and skips gracefully without deps", () => {
  const hook = read(".husky/pre-commit");
  assert.match(hook, /lint-staged/);
  // Guard: no confusing network/npx failure when devDependencies are absent.
  assert.match(hook, /node_modules\/lint-staged/);
  assert.match(hook, /exit 0/);
});

test("package.json wires husky, lint-staged and lint scripts", () => {
  const pkg = JSON.parse(read("package.json"));
  assert.equal(pkg.scripts.prepare, "husky");
  assert.ok(pkg.scripts.lint, "missing lint script");
  assert.ok(pkg["lint-staged"], "missing lint-staged config");
  const jsGlobs = Object.keys(pkg["lint-staged"]).filter((g) => g.includes("mjs"));
  assert.ok(jsGlobs.length > 0, "lint-staged must cover .mjs files");
  for (const dep of ["husky", "lint-staged", "eslint", "prettier"]) {
    assert.ok(pkg.devDependencies[dep], `missing devDependency: ${dep}`);
  }
});

test("eslint flat config parses and prettier config is valid JSON", () => {
  assert.ok(fs.existsSync(path.join(repoRoot, "eslint.config.mjs")));
  execFileSync(process.execPath, ["--check", path.join(repoRoot, "eslint.config.mjs")]);
  JSON.parse(read(".prettierrc.json"));
  assert.ok(fs.existsSync(path.join(repoRoot, ".prettierignore")));
});

test("eslint fails on a file with lint errors", () => {
  const bad = path.join(sampleDir, "bad.mjs");
  fs.writeFileSync(bad, "const unusedValue = 1;\n");
  assert.throws(
    () => runEslint(bad),
    (err) => {
      const out = `${err.stderr ?? ""}${err.stdout ?? ""}${err.message}`;
      return /no-unused-vars/.test(out);
    },
  );
});

test("eslint passes on a clean file", () => {
  const good = path.join(sampleDir, "good.mjs");
  fs.writeFileSync(good, "export function add(a, b) {\n  return a + b;\n}\n");
  const out = runEslint(good);
  assert.ok(!/error/.test(out));
});

test("CONTRIBUTING documents the pre-commit hooks", () => {
  const doc = read("CONTRIBUTING.md");
  assert.match(doc, /husky/i);
  assert.match(doc, /pre-commit/i);
  assert.match(doc, /lint-staged/i);
});
