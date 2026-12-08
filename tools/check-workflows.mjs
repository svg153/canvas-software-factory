#!/usr/bin/env node
// Gate de CI (fail-fast, obligatorio): parsea TODOS los workflows de GitHub
// Actions en .github/workflows/*.yml con un parser YAML real (js-yaml) antes
// de que el resto del workflow dependa de él. Origen: #262 — el paso de
// lockfiles de validate.yml quedó indentado con 12 espacios (PR #247), el YAML
// quedó mal formado y GitHub OMITió el workflow entero en silencio (0 checks en
// statusCheckRollup). Este gate convierte ese fallo silencioso en un paso rojo:
//   - sale 0 si todos los workflows parsean,
//   - sale != 0 si algún archivo no parsea (indentación, duplicados, etc.),
//   - sale != 0 si no hay ningún workflow que comprobar (fail-closed: nunca
//     pasa en silencio, misma convención que tools/check-external-layout.mjs).
// Se ejecuta como paso OBLIGATORIO del job "test" de
// .github/workflows/validate.yml, SIN continue-on-error. Depende de js-yaml
// (devDependency de la raíz), por lo que el paso se ejecuta después de
// "Install E2E dependencies".
import { readFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import yaml from "js-yaml";

// Devuelve la lista de errores de parseo de .github/workflows/*.yml bajo root.
// Cadena vacía = todos los workflows parsean correctamente.
export async function checkWorkflowsYaml(root) {
  const dir = join(root, ".github", "workflows");
  let entries;
  try {
    entries = await readdir(dir);
  } catch (error) {
    if (error.code === "ENOENT") {
      return ["no existe .github/workflows/: nada que comprobar (fail-closed)"];
    }
    throw error;
  }
  // GitHub Actions acepta .yml y .yaml; ignorar .yaml sería una omisión silenciosa.
  const files = entries.filter((name) => /\.ya?ml$/i.test(name)).sort();
  if (!files.length) {
    return ["no hay ningún .github/workflows/*.yml|*.yaml que comprobar (fail-closed)"];
  }
  const errors = [];
  for (const name of files) {
    const text = await readFile(join(dir, name), "utf8");
    try {
      yaml.load(text);
    } catch (error) {
      errors.push(`${name}: ${error.message.split("\n").join(" ")}`);
    }
  }
  return errors;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const repoRoot = process.argv[2] ?? process.cwd();
  let errors;
  try {
    errors = await checkWorkflowsYaml(repoRoot);
  } catch (error) {
    console.error(`Comprobación de workflows abortada por un error de lectura: ${error.message}`);
    process.exit(1);
  }
  if (errors.length) {
    console.error("Comprobación de workflows YAML fallida:");
    for (const error of errors) console.error(`  - ${error}`);
    process.exit(1);
  }
  console.log(
    "Comprobación de workflows YAML OK: todos los .github/workflows/*.yml parsean con js-yaml.",
  );
}
