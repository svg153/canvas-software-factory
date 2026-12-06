// #193: tests unitarios del dispatch intake vía applyAction (acción "run_intake"
// del canvas) y de la coherencia dependabot ↔ lockfiles. Ejecutar con node --test.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { promisify } from "node:util";

import { createFactoryService } from "../lib/service.mjs";
import { loadState } from "../lib/state.mjs";

const execFileAsync = promisify(execFile);
const testDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(testDir, "..", "..", "..", "..", "..");
const runnerPath = join(testDir, "..", "sf.mjs");
const fakeGhPreload = join(testDir, "..", "test-support", "fake-gh-preload.mjs");

function fakeGhEnv(tempDir) {
  return {
    ...process.env,
    NODE_OPTIONS: `--import=${pathToFileURL(fakeGhPreload).href}`,
    SF_TEST_FAKE_GH_LOG: join(tempDir, "gh-calls.log"),
    SF_TEST_FAKE_GH_COUNTER: join(tempDir, "gh-counter"),
  };
}

async function ghCalls(logPath) {
  if (!existsSync(logPath)) return [];
  return (await readFile(logPath, "utf8")).split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

// Inyecta el gh simulado en el entorno del proceso: applyAction lanza un proceso
// hijo que hereda process.env, así el preload intercepta `gh` dentro del runner
// sin necesidad de un binario real ni de red. Restaura el entorno al terminar.
function withFakeGhEnv(tempDir, fn) {
  const keys = ["NODE_OPTIONS", "SF_TEST_FAKE_GH_LOG", "SF_TEST_FAKE_GH_COUNTER", "SF_TEST_FAKE_GH_MODE"];
  const saved = {};
  for (const k of keys) saved[k] = process.env[k];
  const env = fakeGhEnv(tempDir);
  for (const k of keys) {
    if (env[k] === undefined) delete process.env[k];
    else process.env[k] = env[k];
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const k of keys) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    });
}

test("applyAction(repo, 'intake') ejecuta la ingesta sin browser y persiste state.inventory", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-apply-intake-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const repo = join(tempDir, "repo");
  await mkdir(repo);

  // Init con fake gh para tener un state.json con owner/repo.
  await execFileAsync(process.execPath, [runnerPath, "init", repo, "--repo", "org/repo"], { env: fakeGhEnv(tempDir) });

  const svc = createFactoryService({});
  const res = await withFakeGhEnv(tempDir, () => svc.applyAction(repo, "intake"));

  // Mismo contrato que la CLI: JSON de stdout parseado con ok:true e inventario.
  assert.equal(res.ok, true);
  assert.equal(res.inventory.issues, 0);
  assert.equal(res.inventory.prs, 0);

  const state = await loadState(repo);
  assert.ok(state.inventory, "applyAction también persiste state.inventory");
  assert.deepEqual(state.inventory.issues, []);

  const calls = await ghCalls(join(tempDir, "gh-calls.log"));
  assert.ok(calls.some((c) => c[0] === "issue" && c[1] === "list"), "el dispatch consulta issues abiertas");
  assert.ok(calls.some((c) => c[0] === "pr" && c[1] === "list"), "el dispatch consulta PRs abiertas");
});

test("applyAction('intake') en un repo sin state.json rechaza (el fallo del runner se propaga)", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-apply-intake-nostate-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const bare = join(tempDir, "bare");
  await mkdir(bare);

  const svc = createFactoryService({});
  // El runner sale con exit 1 ("Sin state.json…") → execFile rechaza con e.code = 1
  // (exit code numérico) y e.stderr con el mensaje. La aserción exige AMBOS: si la rama
  // "intake" desapareciera de applyAction, el error sería un ActionError de código
  // "sf_unknown_action" (string) y este test fallaría en vez de pasar por regex laxa.
  await assert.rejects(svc.applyAction(bare, "intake"), (e) => e.code === 1 && /Sin state\.json/i.test(String(e.stderr ?? e.message)));
});

test("entradas npm de .github/dependabot.yml tienen lockfile o allowlist explícita", async () => {
  const cfgPath = join(repoRoot, ".github", "dependabot.yml");
  if (!existsSync(cfgPath)) {
    // Aún no hay config en main (#150 pendiente): no hay nada que coherence-checkear.
    // Cuando se añada, este test valida automáticamente npm directories ↔ lockfiles.
    return;
  }
  const src = await readFile(cfgPath, "utf8");
  // Huecos conocidos de lockfile (allowlist explícita): entradas con package.json
  // pero sin package-lock.json. Si un directorio gana su lockfile hay que quitarlo
  // de la allowlist; si aparece un directorio nuevo sin lockfile, el test falla.
  const knownMissing = new Set([
    "com.github.copilot/extensions/software-factory",
    "desktop",
  ]);
  // Lockfiles reconocidos para ecosystem npm (dependabot los acepta todos).
  const npmLockfiles = ["package-lock.json", "yarn.lock", "pnpm-lock.yaml", "npm-shrinkwrap.json"];
  // Parseo YAML simple: cada bloque empieza con "- package-ecosystem:".
  const blocks = src.split(/\n(?=\s*-\s+package-ecosystem:)/).slice(1);
  for (const block of blocks) {
    const eco = /^\s*package-ecosystem:\s*["']?([\w-]+)/m.exec(block);
    // directory: "" o ausente de comillas también vale; vacío ⇒ raíz del repo (dependabot default).
    const dir = /^\s*directory:\s*["']?([^"'\s#]*)["']?/m.exec(block);
    if (!eco || eco[1] !== "npm" || !dir) continue;
    const norm = dir[1].replace(/^\/+/, "").replace(/\/+$/, "");
    const parts = norm === "" ? [] : norm.split("/");
    const hasLock = npmLockfiles.some((f) => existsSync(join(repoRoot, ...parts, f)));
    if (hasLock) {
      assert.ok(!knownMissing.has(norm), `${norm} ya tiene lockfile: quitarlo de la allowlist knownMissing`);
    } else {
      assert.ok(knownMissing.has(norm), `entrada npm de dependabot ${norm} sin package-lock.json; añadir lockfile o actualizar la allowlist`);
      assert.ok(existsSync(join(repoRoot, ...parts, "package.json")), `el directorio ${norm} de la allowlist debe existir con package.json`);
    }
  }
});
