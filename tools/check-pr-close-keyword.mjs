#!/usr/bin/env node
// Gate de CI (issue #337): verifica que el body de los PR de la fábrica
// (ramas task/issue-*) incluye una closing keyword en INGLÉS
// (Closes|Fixes|Resolves #N). GitHub solo reconoce esa keyword en inglés;
// un body con "Cierra #131" no cierra la issue y rompe la trazabilidad
// issue->PR. La misma regex ya se valida en el runner
// (pr-close-keyword.test.mjs); este tool comprueba el body REAL del PR.
//
// SCOPE ACOTADO: solo aplica a PRs de ramas task/issue-*. Otros PRs (hotfixes,
// PRs de otras sesiones) quedan EXENTOS (exit 0) para no bloquearlos.
//
// MODOS DE USO (CLI):
//   node tools/check-pr-close-keyword.mjs --head <ref> --body-file <ruta>
//   node tools/check-pr-close-keyword.mjs --pr-json <ruta>
//     (--pr-json espera el JSON de `gh pr view <n> --json body,headRefName`)
//
// Fail-closed: argumentos insuficientes o archivo ilegible => exit 1 con
// mensaje claro, nunca un falso positivo.
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

// GitHub solo reconoce estas keywords en inglés (Closes|Fixes|Resolves #N).
const CLOSE_KEYWORD_RE = /(closes|fixes|resolves)\s+#\d+/i;

// Ramas de la fábrica: task/issue-<n>.
const FACTORY_BRANCH_RE = /^task\/issue-/;

export function isFactoryBranch(headRefName) {
  return FACTORY_BRANCH_RE.test(headRefName ?? "");
}

export function hasCloseKeyword(body) {
  return CLOSE_KEYWORD_RE.test(body ?? "");
}

// Devuelve lista de errores (vacía = pasa). La exención por scope se gestiona
// ANTES de llamar a esta función; aquí solo se valida el body.
export function checkPrBody(body, headRefName) {
  const errors = [];
  if (isFactoryBranch(headRefName) && !hasCloseKeyword(body)) {
    errors.push(
      "El PR de una rama task/issue-* debe incluir una closing keyword en inglés en el body: 'Closes #N' (GitHub no reconoce 'Cierra #N' ni 'Closes' sin número).",
    );
  }
  return errors;
}

function parseArgs(argv) {
  const args = { head: undefined, bodyFile: undefined, prJson: undefined };
  for (let i = 0; i < argv.length; i += 1) {
    switch (argv[i]) {
      case "--head":
        args.head = argv[++i];
        break;
      case "--body-file":
        args.bodyFile = argv[++i];
        break;
      case "--pr-json":
        args.prJson = argv[++i];
        break;
      default:
        break;
    }
  }
  return args;
}

async function readInput(args) {
  if (args.prJson) {
    const data = JSON.parse(await readFile(resolve(args.prJson), "utf8"));
    // Fail-closed: un JSON sin headRefName no puede demostrar su scope; sin él
    // no se puede distinguir PR factory (exigible) de PR externo (exento), así
    // que se rechaza como entrada inválida en vez de declararse EXENTO.
    if (typeof data.headRefName !== "string") {
      throw new Error("el JSON de --pr-json debe incluir headRefName (string)");
    }
    return { body: data.body, headRefName: data.headRefName };
  }
  if (args.head && args.bodyFile) {
    return { body: await readFile(resolve(args.bodyFile), "utf8"), headRefName: args.head };
  }
  return null;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = parseArgs(process.argv.slice(2));
  const input = await readInput(args).catch((error) => {
    console.error(`Gate de closing keyword abortado por un error de lectura: ${error.message}`);
    process.exit(1);
  });
  if (!input) {
    console.error(
      "Uso: node tools/check-pr-close-keyword.mjs --head <ref> --body-file <ruta> | --pr-json <ruta>",
    );
    process.exit(1);
  }
  if (!isFactoryBranch(input.headRefName)) {
    console.log(
      `PR fuera del scope de la fábrica (head '${input.headRefName ?? "?"}' no es task/issue-*): EXENTO, no se exige closing keyword.`,
    );
    process.exit(0);
  }
  const errors = checkPrBody(input.body, input.headRefName);
  if (errors.length) {
    console.error("Gate de closing keyword fallido:");
    for (const error of errors) console.error(`  - ${error}`);
    process.exit(1);
  }
  console.log("Gate de closing keyword OK: el body incluye una closing keyword válida (Closes|Fixes|Resolves #N).");
}