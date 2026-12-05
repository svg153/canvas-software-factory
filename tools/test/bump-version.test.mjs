// Tests de tools/bump-version.mjs (issue #271): garantizan que el bump
// actualiza plugin.json + package.json de la extensión de forma coherente,
// inserta el stub de release en el lugar correcto del CHANGELOG (tras el
// bloque [Unreleased] si existe, justo tras "# Changelog" si no) y que un
// argumento inválido falla con exit 2 en vez de corromper los manifests.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..");
const script = join(repoRoot, "tools", "bump-version.mjs");

// Fixture mínimo con manifests y CHANGELOG. Devuelve el root del fixture.
async function makeFixture(changelog) {
  const root = await mkdtemp(join(tmpdir(), "sf-bump-"));
  await writeFile(
    join(root, "plugin.json"),
    JSON.stringify({ version: "0.1.8" }, null, 2) + "\n",
  );
  const extDir = join(root, "com.github.copilot", "extensions", "software-factory");
  await mkdir(extDir, { recursive: true });
  await writeFile(
    join(extDir, "package.json"),
    JSON.stringify({ version: "0.1.8" }, null, 2) + "\n",
  );
  await writeFile(join(root, "CHANGELOG.md"), changelog);
  return root;
}

// Ejecuta el script y devuelve { code, stdout, stderr }.
function runBump(root, args = []) {
  return new Promise((res, rej) => {
    const p = spawn(process.execPath, [script, ...args, root], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stderr += d));
    p.on("error", rej);
    p.on("close", (code) => res({ code, stdout: stdout.trim(), stderr: stderr.trim() }));
  });
}

const CHANGELOG_WITH_ANCHOR = [
  "# Changelog",
  "",
  "## [Unreleased]",
  "",
  "### Added",
  "- algo pendiente",
  "",
  "## v0.1.0",
  "",
  "### Fixed",
  "- initial",
  "",
].join("\n");

const CHANGELOG_NO_ANCHOR = ["# Changelog", "", "## v0.1.0", "", "### Fixed", "- initial", ""].join("\n");

test("patch incrementa la versión en plugin.json y package.json e imprime la nueva", async () => {
  const root = await makeFixture(CHANGELOG_WITH_ANCHOR);
  try {
    const { code, stdout } = await runBump(root, ["patch"]);
    assert.equal(code, 0);
    assert.equal(stdout, "0.1.9");
    const plugin = JSON.parse(await readFile(join(root, "plugin.json"), "utf8"));
    const pkg = JSON.parse(
      await readFile(join(root, "com.github.copilot/extensions/software-factory/package.json"), "utf8"),
    );
    assert.equal(plugin.version, "0.1.9");
    assert.equal(pkg.version, "0.1.9");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("minor resetea el patch a 0", async () => {
  const root = await makeFixture(CHANGELOG_WITH_ANCHOR);
  try {
    const { stdout } = await runBump(root, ["minor"]);
    assert.equal(stdout, "0.2.0");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("major resetea minor y patch a 0", async () => {
  const root = await makeFixture(CHANGELOG_WITH_ANCHOR);
  try {
    const { stdout } = await runBump(root, ["major"]);
    assert.equal(stdout, "1.0.0");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("una versión explícita x.y.z se acepta tal cual", async () => {
  const root = await makeFixture(CHANGELOG_WITH_ANCHOR);
  try {
    const { stdout } = await runBump(root, ["2.3.4"]);
    assert.equal(stdout, "2.3.4");
    const plugin = JSON.parse(await readFile(join(root, "plugin.json"), "utf8"));
    assert.equal(plugin.version, "2.3.4");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("un argumento inválido falla con exit 2 y no modifica los manifests", async () => {
  const root = await makeFixture(CHANGELOG_WITH_ANCHOR);
  try {
    const { code, stderr } = await runBump(root, ["nonsense"]);
    assert.equal(code, 2);
    assert.match(stderr, /Usage:/);
    const plugin = JSON.parse(await readFile(join(root, "plugin.json"), "utf8"));
    assert.equal(plugin.version, "0.1.8");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("el stub va tras el bloque [Unreleased] y antes de la primera versión publicada", async () => {
  const root = await makeFixture(CHANGELOG_WITH_ANCHOR);
  try {
    await runBump(root, ["patch"]);
    const lines = (await readFile(join(root, "CHANGELOG.md"), "utf8")).split("\n");
    const stubIdx = lines.findIndex((l) => l.startsWith("## v0.1.9"));
    const unreleasedIdx = lines.findIndex((l) => l.startsWith("## [Unreleased]"));
    const v010Idx = lines.findIndex((l) => l.startsWith("## v0.1.0"));
    assert.ok(stubIdx > unreleasedIdx, "stub tras [Unreleased]");
    assert.ok(stubIdx < v010Idx, "stub antes de v0.1.0");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("sin ancla [Unreleased] el stub va justo tras '# Changelog'", async () => {
  const root = await makeFixture(CHANGELOG_NO_ANCHOR);
  try {
    await runBump(root, ["patch"]);
    const lines = (await readFile(join(root, "CHANGELOG.md"), "utf8")).split("\n");
    const stubIdx = lines.findIndex((l) => l.startsWith("## v0.1.9"));
    const headerIdx = lines.findIndex((l) => l.startsWith("# Changelog"));
    const v010Idx = lines.findIndex((l) => l.startsWith("## v0.1.0"));
    assert.ok(stubIdx > headerIdx, "stub tras el header");
    assert.ok(stubIdx < v010Idx, "stub antes de v0.1.0");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});