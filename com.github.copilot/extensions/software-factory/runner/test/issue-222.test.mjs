// #222: los lockfiles versionados deben consumirse en CI con `npm ci` (nunca
// `npm install` donde existe lockfile), dependabot.yml debe declarar el
// ecosistema github-actions, y cada package-lock.json versionado debe ser
// coherente con su package.json (toda dependencia directa resuelta con
// integrity+resolved). Ejecutar con node --test.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const testDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(testDir, "..", "..", "..", "..", "..");

async function trackedFiles() {
  const { stdout } = await execFileAsync("git", ["ls-files"], { cwd: repoRoot });
  return stdout.split("\n").filter(Boolean);
}

// Devuelve los directorios (relativos, con separadores posix) que versionan un
// lockfile npm. Usar git ls-files evita falsos positivos con lockfiles locales
// sin commitear (p. ej. el package-lock.json raíz, ignorado por política).
async function lockfileDirs() {
  const files = await trackedFiles();
  return new Set(
    files
      .filter((f) => f.endsWith("/package-lock.json") || f === "package-lock.json")
      .map((f) => posix.dirname(f)),
  );
}

// Pasos "run: npm ci|install" con su working-directory (ausente => raíz).
function installSteps(src) {
  const steps = [];
  // Trocea por "- " al inicio de línea de paso (indentación de 6 espacios bajo steps:).
  const blocks = src.split(/\n(?=\s{6}-\s)/);
  for (const b of blocks) {
    const run = /\brun:\s*["']?(npm (?:ci|install)\b[^"'\n]*)/.exec(b);
    if (!run) continue;
    const wd = /\bworking-directory:\s*["']?([^\s"'#]+)/.exec(b);
    steps.push({ cmd: run[1], dir: wd ? posix.normalize(wd[1]) : "." });
  }
  return steps;
}

test("dependabot.yml declara el ecosistema github-actions con schedule mensual", async () => {
  const src = await readFile(join(repoRoot, ".github", "dependabot.yml"), "utf8");
  const blocks = src.split(/\n(?=\s*-\s+package-ecosystem:)/).slice(1);
  const gh = blocks.find((b) => /package-ecosystem:\s*["']?github-actions/.test(b));
  assert.ok(gh, "falta una entrada package-ecosystem: github-actions en dependabot.yml");
  assert.match(gh, /interval:\s*["']?monthly/, "el ecosistema github-actions debe ser mensual");
  assert.match(gh, /directory:\s*["']?\//, "github-actions debe apuntar a un directorio");
});

test("CI usa npm ci en cada directorio con lockfile versionado y nunca npm install sobre uno", async () => {
  const locks = await lockfileDirs();
  assert.ok(
    [...locks].some((d) => d.includes("software-factory")),
    "se esperaba un lockfile versionado en el directorio de la extensión",
  );
  for (const wf of [".github/workflows/validate.yml", ".github/workflows/release.yml"]) {
    const src = await readFile(join(repoRoot, wf), "utf8");
    for (const step of installSteps(src)) {
      const hasLock = locks.has(step.dir);
      if (/\bnpm install\b/.test(step.cmd)) {
        assert.ok(!hasLock, `${wf}: "npm install" en ${step.dir} que SÍ versiona lockfile; usar npm ci`);
      }
      if (/\bnpm ci\b/.test(step.cmd)) {
        assert.ok(hasLock, `${wf}: "npm ci" en ${step.dir} sin lockfile versionado; npm ci fallaría`);
      }
    }
  }
  // La extensión con lockfile versionado debe instalarse vía npm ci en alguna parte de CI.
  const extDir = [...locks].find((d) => d.includes("software-factory"));
  const validate = await readFile(join(repoRoot, ".github/workflows/validate.yml"), "utf8");
  const release = await readFile(join(repoRoot, ".github/workflows/release.yml"), "utf8");
  const ci = [...installSteps(validate), ...installSteps(release)];
  assert.ok(
    ci.some((s) => /\bnpm ci\b/.test(s.cmd) && s.dir === extDir),
    `ningún job ejecuta "npm ci" en ${extDir}`,
  );
});

test("cada package-lock.json versionado es coherente con su package.json", async () => {
  const files = await trackedFiles();
  const locks = files.filter((f) => f.endsWith("package-lock.json"));
  assert.ok(locks.length > 0, "no hay lockfiles versionados");
  for (const lockRel of locks) {
    const pkgRel = posix.join(posix.dirname(lockRel), "package.json");
    if (!existsSync(join(repoRoot, pkgRel))) continue;
    const lock = JSON.parse(await readFile(join(repoRoot, lockRel), "utf8"));
    const pkg = JSON.parse(await readFile(join(repoRoot, pkgRel), "utf8"));
    assert.equal(lock.lockfileVersion >= 2, true, `${lockRel}: lockfileVersion < 2`);
    const pkgs = lock.packages || {};
    const root = pkgs[""] || {};
    assert.equal(root.name, pkg.name, `${lockRel}: name del lock != package.json`);
    const declared = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
    // Los workspaces npm se registren en packages con prefijo "node_modules/".
    for (const [name, range] of Object.entries(declared)) {
      const nodeModulesPath = `node_modules/${name}`;
      const entry =
        pkgs[nodeModulesPath] ||
        Object.entries(pkgs).find(([k]) => k.endsWith(nodeModulesPath))?.[1];
      assert.ok(entry, `${lockRel}: dependencia ${name} no resuelta en el lockfile`);
      assert.ok(entry.integrity, `${lockRel}: ${name} sin integrity (pin no verificable)`);
      if (range !== "*") {
        assert.ok(entry.version, `${lockRel}: ${name} sin versión fija`);
      }
    }
  }
});
