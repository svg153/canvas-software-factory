// Tests unitarios de la auto-detección de repo del canvas (#121).
// detectRepo es puro: se inyectan authorize/isGitWorkspace/log, sin SDK ni filesystem real.
// Mutation-check: si se quita el gate `!isGitWorkspace(wd)` (adopta cualquier cwd no-git),
// fallan los casos "host de extensiones" y "workingDirectory no git"; si se elimina el
// fallback a workingDirectory, fallan todos los casos de autodetección.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { detectRepo } from "../lib/repo-detect.mjs";

const extDir = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

// Helpers: un allowlist/授权 que autoriza solo un conjunto de rutas, y un detector de git.
function makeAuthorize(allowed) {
  const set = new Set(allowed);
  return (dir) => {
    if (!set.has(dir)) throw new Error("sf_repo_no_permitido");
    return dir;
  };
}
const git = (dirs) => (dir) => dirs.includes(dir);

test("detectRepo: input.repo explícito se autoriza y tiene prioridad", () => {
  const r = detectRepo({
    inputRepo: "/repos/uno",
    workingDirectory: "/repos/dos",
    workspacePath: "/repos/uno",
    authorize: makeAuthorize(["/repos/uno"]),
    isGitWorkspace: git(["/repos/dos"]),
    log: () => {},
  });
  assert.equal(r, "/repos/uno");
});

test("detectRepo: si input.repo no es autorizable, cae a workingDirectory git", () => {
  const r = detectRepo({
    inputRepo: "/ruta/prohibida",
    workingDirectory: "/repos/dos",
    workspacePath: "/repos/dos",
    authorize: makeAuthorize(["/repos/dos"]),
    isGitWorkspace: git(["/repos/dos"]),
    log: () => {},
  });
  assert.equal(r, "/repos/dos");
});

test("detectRepo: workingDirectory git se adopta cuando no hay input.repo", () => {
  const r = detectRepo({
    inputRepo: "",
    workingDirectory: "/repos/dos",
    workspacePath: "/repos/dos",
    authorize: makeAuthorize(["/repos/dos"]),
    isGitWorkspace: git(["/repos/dos"]),
    log: () => {},
  });
  assert.equal(r, "/repos/dos");
});

// FIX #121: antes el else-branch adoptaba el workingDirectory aunque NO fuera git cuando
// no había workspacePath (host de extensiones). Ahora debe devolver "" (UI muestra aviso).
test("detectRepo (#121): host de extensiones con cwd no-git NO se adopta como repo", () => {
  const logs = [];
  const r = detectRepo({
    inputRepo: undefined,
    workingDirectory: "/some/random/dir",
    workspacePath: undefined,
    authorize: makeAuthorize(["/some/random/dir"]), // aunque el allowlist lo dejara pasar...
    isGitWorkspace: git([]), // ...no es workspace git
    log: (m) => logs.push(m),
  });
  assert.equal(r, "");
  assert.equal(logs.length, 0, "sin workspacePath no se avisa: simplemente no se adopta");
});

test("detectRepo: workingDirectory no-git con workspacePath presente avisa y devuelve ''", () => {
  const logs = [];
  const r = detectRepo({
    inputRepo: null,
    workingDirectory: "/other/place",
    workspacePath: "/repos/real",
    authorize: makeAuthorize(["/repos/real"]),
    isGitWorkspace: git([]),
    log: (m, o) => logs.push([m, o]),
  });
  assert.equal(r, "");
  assert.equal(logs.length, 1);
  assert.match(logs[0][0], /workingDirectory fuera de workspace/);
  assert.equal(logs[0][1].level, "warning");
});

test("detectRepo: worktree (.git como archivo) cuenta como workspace git", () => {
  // repoIsGitWorkspace solo hace stat en <dir>/.git; en un worktree existe como archivo.
  const r = detectRepo({
    inputRepo: "",
    workingDirectory: "/wt/feature",
    workspacePath: "/wt/feature",
    authorize: makeAuthorize(["/wt/feature"]),
    isGitWorkspace: git(["/wt/feature"]),
    log: () => {},
  });
  assert.equal(r, "/wt/feature");
});

test("detectRepo: workingDirectory git pero no autorizable devuelve ''", () => {
  const r = detectRepo({
    inputRepo: "",
    workingDirectory: "/repos/bloqueado",
    workspacePath: "/repos/bloqueado",
    authorize: makeAuthorize([]), // nada autorizado
    isGitWorkspace: git(["/repos/bloqueado"]),
    log: () => {},
  });
  assert.equal(r, "");
});

test("detectRepo: sin input.repo ni workingDirectory devuelve ''", () => {
  const r = detectRepo({
    inputRepo: undefined,
    workingDirectory: undefined,
    workspacePath: undefined,
    authorize: () => { throw new Error("nope"); },
    isGitWorkspace: () => true,
    log: () => {},
  });
  assert.equal(r, "");
});

test("detectRepo: se puede llamar sin argumentos (defensivo)", () => {
  assert.equal(detectRepo(), "");
  assert.equal(detectRepo({}), "");
});

test("detectRepo: inputRepo vacío string no intenta autorizar", () => {
  let authorizeCalls = 0;
  detectRepo({
    inputRepo: "",
    workingDirectory: "/repos/x",
    workspacePath: "/repos/x",
    authorize: (d) => { authorizeCalls++; if (d === "/repos/x") return d; throw new Error("x"); },
    isGitWorkspace: git(["/repos/x"]),
    log: () => {},
  });
  // Solo se autoriza el workingDirectory, no el input vacío.
  assert.equal(authorizeCalls, 1);
});

// El cliente fino (extension.mjs) debe delegar la auto-detección en detectRepo y pasar el
// gate isGitWorkspace; si alguien vuelve a la lógica inline del PR #111, esto rompe (#121).
test("extension.mjs delega la auto-detección en detectRepo (#121)", () => {
  const src = readFileSync(join(extDir, "extension.mjs"), "utf8");
  assert.match(src, /import \{ detectRepo \} from "\.\/runner\/lib\/repo-detect\.mjs"/);
  assert.match(src, /const repoDir = detectRepo\(\{[\s\S]*?isGitWorkspace: repoIsGitWorkspace/);
  assert.ok(!/if \(session\.workspacePath && !repoIsGitWorkspace\(wd\)\)/.test(src),
    "no debe re-implantarse el else-branch que adoptaba cwd no-git");
});
