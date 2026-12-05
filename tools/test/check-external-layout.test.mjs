// Tests del gate de layout/manifest (issue #125): garantizan que
// tools/check-external-layout.mjs es un gate REAL y fail-fast de CI:
//   - sale con exit 0 cuando el layout/manifest es válido (gate verde),
//   - sale con exit != 0 (y checkExternalLayout devuelve errores) cuando el
//     layout desborda las convenciones (manifest, canvas.json versionado,
//     duplicados fuera del namespace, SKILL.md ausente, logo incorrecto).
// Así se demuestra que el paso bloquea el workflow en cuanto el layout no
// cumple, sin debilitar ninguno de los checks existentes.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { checkExternalLayout } from "../check-external-layout.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..");
const script = join(repoRoot, "tools", "check-external-layout.mjs");

// Ejecuta el CLI del gate sobre un directorio y devuelve su código de salida.
function runCli(root) {
  return new Promise((res, rej) => {
    const p = spawn(process.execPath, [script, root], { stdio: "ignore" });
    p.on("error", rej);
    p.on("close", (code) => res(code));
  });
}

// Fixture base válida: copia el plugin.json real (para no depender de un
// esquema en el test) y crea el árbol mínimo que el gate espera. Devuelve el
// directorio raíz del fixture y una función de limpieza.
async function cleanFixture() {
  const root = await mkdtemp(join(tmpdir(), "sf-layout-"));
  await cp(join(repoRoot, "plugin.json"), join(root, "plugin.json"));
  const extDir = join(root, "com.github.copilot", "extensions", "software-factory");
  await mkdir(extDir, { recursive: true });
  await writeFile(join(extDir, "extension.mjs"), "export {};\n");
  const skillDir = join(root, "skills", "software-factory");
  await mkdir(skillDir, { recursive: true });
  await writeFile(join(skillDir, "SKILL.md"), "# skill\n");
  return root;
}

test("checkExternalLayout: layout limpio no produce errores", async () => {
  const root = await cleanFixture();
  try {
    assert.deepEqual(await checkExternalLayout(root), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("checkExternalLayout: el repo real pasa el gate (regresión)", async () => {
  assert.deepEqual(await checkExternalLayout(repoRoot), []);
});

test("checkExternalLayout: canvas.json versionado en el árbol de la extensión falla", async () => {
  const root = await cleanFixture();
  try {
    await writeFile(join(root, "com.github.copilot", "extensions", "software-factory", "canvas.json"), "{}\n");
    const errors = await checkExternalLayout(root);
    assert.ok(errors.some((e) => /canvas\.json/.test(e)), errors.join("\n"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("checkExternalLayout: copia duplicada fuera del namespace falla", async () => {
  const root = await cleanFixture();
  try {
    const dup = join(root, "extensions", "software-factory");
    await mkdir(dup, { recursive: true });
    await writeFile(join(dup, "extension.mjs"), "export {};\n");
    const errors = await checkExternalLayout(root);
    assert.ok(errors.some((e) => /duplicada/.test(e)), errors.join("\n"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("checkExternalLayout: falta SKILL.md en la raíz del paquete", async () => {
  const root = await cleanFixture();
  try {
    await rm(join(root, "skills", "software-factory", "SKILL.md"));
    const errors = await checkExternalLayout(root);
    assert.ok(errors.some((e) => /SKILL\.md/.test(e)), errors.join("\n"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("checkExternalLayout: logo incorrecto en plugin.json falla", async () => {
  const root = await cleanFixture();
  try {
    const manifest = JSON.parse(await readFile(join(root, "plugin.json"), "utf8"));
    manifest.extensions["com.github.copilot"].logo = "assets/wrong.png";
    await writeFile(join(root, "plugin.json"), JSON.stringify(manifest, null, 2));
    const errors = await checkExternalLayout(root);
    assert.ok(errors.some((e) => /logo/.test(e)), errors.join("\n"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("CLI: sale 0 con layout limpio (gate verde)", async () => {
  const root = await cleanFixture();
  try {
    assert.equal(await runCli(root), 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("CLI: sale != 0 con layout inválido (fail-fast)", async () => {
  const root = await cleanFixture();
  try {
    // canvas.json versionado: inválida el layout sin tocar el manifest.
    await writeFile(join(root, "com.github.copilot", "extensions", "software-factory", "canvas.json"), "{}\n");
    const code = await runCli(root);
    assert.equal(code, 1, `se esperaba exit 1, obtenido ${code}`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("CLI: cwd incorrecto sin argumento falla en abierto (fail-closed, no falso positivo)", async () => {
  // Desde un cwd que no es la raíz del repo, sin pasar root, el gate no puede
  // leer plugin.json y debe salir != 0 (nunca pasar en silencio).
  const empty = await mkdtemp(join(tmpdir(), "sf-nolayout-"));
  try {
    const code = await new Promise((res, rej) => {
      const p = spawn(process.execPath, [script], { cwd: empty, stdio: "ignore" });
      p.on("error", rej);
      p.on("close", (c) => res(c));
    });
    assert.equal(code, 1);
  } finally {
    await rm(empty, { recursive: true, force: true });
  }
});
