// Smoke test de imports (#205): el gate de `node --check` del CI valida sintaxis por
// archivo, pero un merge con imports rotos (named export inexistente) solo falla en el
// linking de ESM. Este test importa dinámicamente todos
// los entry points y verifica los named exports que los consumidores reales usan, de modo
// que `npm test` (paso "Run regression tests" de validate.yml) falla ante merges corruptos.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync, statSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const RUNNER_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const EXT_DIR = dirname(RUNNER_DIR);

function collectMjs(dir, acc = []) {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules") continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) collectMjs(full, acc);
    else if (entry.endsWith(".mjs")) acc.push(full);
  }
  return acc;
}

// app.mjs usa el specifier "/ui.mjs" (resuelto por el servidor standalone con import map),
// no es importable en Node puro: solo se valida con `node --check`.
test("node --check pasa en todos los .mjs (runner + entry points del canvas)", () => {
  const targets = [
    ...collectMjs(RUNNER_DIR),
    join(EXT_DIR, "app.mjs"),
    join(EXT_DIR, "ui.mjs"),
    join(EXT_DIR, "extension.mjs"),
  ];
  assert.ok(targets.length > 20, `se esperaban >20 ficheros .mjs, hay ${targets.length}`);
  for (const file of targets) {
    execFileSync(process.execPath, ["--check", file], { stdio: "pipe" });
  }
});

test("todos los módulos del runner y ui.mjs son importables (linking ESM real)", async () => {
  const modules = [
    ...collectMjs(join(RUNNER_DIR, "lib")),
    join(RUNNER_DIR, "server.mjs"),
    join(RUNNER_DIR, "sf-run.mjs"),
    join(EXT_DIR, "ui.mjs"),
  ];
  for (const file of modules) {
    const ns = await import(pathToFileURL(file).href);
    assert.equal(typeof ns, "object", `${file} no exportó un namespace`);
  }
});

// Named exports consumidos por los importadores reales del repo: si un merge renombra,
// duplica o pierde un export, el link-time falla aquí antes de que el runner se ejecute.
test("named exports clave existen (detecta renombres/duplicados post-merge)", async () => {
  const expected = [
    ["lib/graph.mjs", ["deriveBoard", "graphLayout", "mergeOrder", "claimableIssues", "blockedIssues"]],
    ["lib/state.mjs", ["loadState", "saveState", "logEvent", "hasResult"]],
    ["lib/gh.mjs", ["createIssuesFromDraft", "readRepoInventory", "validateInitInputs"]],
    ["lib/service.mjs", ["createFactoryService", "ActionError", "RUNNER"]],
    ["lib/allowlist.mjs", ["createRepoAllowlist"]],
    ["lib/repo-detect.mjs", ["detectRepo"]],
    ["lib/prompts.mjs", ["bootstrapPrompt"]],
    ["lib/actions.mjs", ["startGuardError"]],
    ["lib/harnesses.mjs", ["validateHarnessConfig"]],
    ["lib/adapters/core.mjs", ["killAllChildren"]],
    ["lib/adapters/index.mjs", ["resolve", "DEFAULT_TIMEOUT_MS"]],
  ];
  for (const [rel, names] of expected) {
    const ns = await import(pathToFileURL(join(RUNNER_DIR, rel)).href);
    for (const name of names) {
      assert.ok(name in ns, `${rel} no exporta '${name}'`);
    }
  }
  const ui = await import(pathToFileURL(join(EXT_DIR, "ui.mjs")).href);
  for (const name of ["createInitPayload", "renderGithub", "renderState", "routeWithRepo", "deriveBoard", "graphLayout"]) {
    assert.ok(name in ui, `ui.mjs no exporta '${name}'`);
  }
});

test("sf.mjs arranca como subprocess y sale 0 sin argumentos (usage)", () => {
  const out = execFileSync(process.execPath, [join(RUNNER_DIR, "sf.mjs")], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 30_000,
  });
  assert.ok(out.length > 0, "sf.mjs sin argumentos no imprimió usage");
});

// Control negativo: demuestra que el mecanismo de este test atrapa las dos clases de rotura
// que motivaron #205. El caso `broken.mjs` falla en el LINKING de ESM (named export
// inexistente), lo que `node --check` no detecta; el caso `dup.mjs` (binding duplicado en
// el mismo archivo) falla más temprano, en el PARSE (SyntaxError), y también lo cubre
// `node --check` del test (a).
test("control negativo: identificadores duplicados e imports rotos hacen fallar el import", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-smoke-205-"));
  try {
    writeFileSync(join(dir, "a.mjs"), "export const alpha = 1;\n");
    writeFileSync(join(dir, "broken.mjs"), 'import { missing } from "./a.mjs";\nexport const b = missing;\n');
    writeFileSync(join(dir, "dup.mjs"), "const dup = 1;\nconst dup = 2;\nexport default dup;\n");
    await assert.rejects(() => import(pathToFileURL(join(dir, "broken.mjs")).href));
    await assert.rejects(() => import(pathToFileURL(join(dir, "dup.mjs")).href));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
