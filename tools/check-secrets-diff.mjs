#!/usr/bin/env node
// Secret scanning gate (issue #338): escanea el diff de un PR (líneas
// añadidas) con los mismos SECRET_PATTERNS que usa el runner para redactar
// (redactSecrets en runner/lib/state.mjs — fuente única de patrones). Si una
// línea añadida cambia al redactarla, contiene un patrón de credencial
// conocido y el gate FALLA (exit 1). Es bloqueante en CI: sin continue-on-error.
//
// MODOS DE USO (CLI):
//   node tools/check-secrets-diff.mjs --diff-file <ruta>
//     (espera salida de `git diff --unified=0 <base>...HEAD`)
//
// EXENCIONES: `tools/test/**` — la infraestructura de tests del repo
// contiene secretos FAKES a propósito (fixtures de este mismo gate y de
// redacción). Mismo criterio que los allowlists de gitleaks/trufflehog.
//
// Fail-closed: --diff-file ausente o archivo ilegible => exit 2 con mensaje
// claro, nunca aprobar en silencio.

import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { redactSecrets } from "../com.github.copilot/extensions/software-factory/runner/lib/state.mjs";

// Rutas exentas del escaneo (prefijos, con slash inicial estilo git).
const ALLOWLIST_PREFIXES = ["tools/test/"];

export function isAllowedFile(filePath) {
  const p = (filePath ?? "").replace(/^\//, "");
  return ALLOWLIST_PREFIXES.some((pre) => p.startsWith(pre));
}

// Parsea un diff unificado (salida de git diff) y devuelve las líneas
// AÑADIDAS con su archivo y número de línea: [{ file, line, text }].
// Solo líneas "+" (nunca los headers "+++"); los "-" no avanzan el
// contador de líneas del lado nuevo.
export function addedLinesFromDiff(diffText) {
  const out = [];
  let file = null;
  let newLine = 0;
  for (const raw of String(diffText ?? "").split(/\r?\n/)) {
    if (raw.startsWith("+++ ")) {
      const p = raw.slice(4).split("\t")[0].trim();
      file = p === "/dev/null" ? null : p.replace(/^b\//, "");
      continue;
    }
    if (raw.startsWith("@@")) {
      const m = raw.match(/@@ -\d+(?:,\d+)? \+(\d+)/);
      newLine = m ? parseInt(m[1], 10) : 0;
      continue;
    }
    if (raw.startsWith("+")) {
      out.push({ file, line: newLine, text: raw.slice(1) });
      newLine += 1;
      continue;
    }
    if (raw.startsWith("-")) continue;
    newLine += 1; // línea de contexto
  }
  return out.filter((l) => l.file !== null);
}

// Evalúa el diff y decide si el gate pasa. Función pura (sin filesystem ni
// red) para que el self-test le inyecte fixtures deterministas.
// Detección: una línea añadida es un hallazgo si redactSecrets la modifica.
export function evaluateDiff(diffText) {
  const findings = [];
  for (const { file, line, text } of addedLinesFromDiff(diffText)) {
    if (isAllowedFile(file)) continue;
    if (redactSecrets(text) !== text) {
      findings.push({ file, line });
    }
  }
  return { ok: findings.length === 0, findings };
}

export function parseArgs(argv) {
  const opts = { diffFile: undefined };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--diff-file") {
      if (i + 1 >= argv.length) {
        throw new Error("--diff-file requiere un valor (argumento faltante)");
      }
      opts.diffFile = argv[++i];
    } else if (argv[i] === "--help" || argv[i] === "-h") {
      opts.help = true;
    }
  }
  return opts;
}

export async function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    console.error(`[check-secrets-diff] ${err.message}`);
    return 2;
  }
  if (opts.help) {
    console.log("Uso: node tools/check-secrets-diff.mjs --diff-file <ruta>");
    console.log("Escanea las líneas añadidas del diff y sale 1 si detecta credenciales.");
    return 0;
  }
  if (!opts.diffFile) {
    console.error("[check-secrets-diff] ERROR: falta --diff-file <ruta> (fail-closed).");
    return 2;
  }
  let text;
  try {
    text = await readFile(path.resolve(opts.diffFile), "utf8");
  } catch (err) {
    console.error(`[check-secrets-diff] ERROR: no se pudo leer el diff: ${err.message}`);
    return 2;
  }
  const result = evaluateDiff(text);
  if (!result.ok) {
    console.error(
      `[check-secrets-diff] FAIL: ${result.findings.length} posible(s) credencial(es) en líneas añadidas del diff:`,
    );
    for (const f of result.findings.slice(0, 10)) {
      console.error(`  - ${f.file}:${f.line}`);
    }
    if (result.findings.length > 10) {
      console.error(`  ... y ${result.findings.length - 10} más`);
    }
    console.error("Acciones:");
    console.error("  1. Retira el secreto del diff antes de mergear.");
    console.error("  2. Si la credencial fue real y ya se expuso, rótala inmediatamente.");
    console.error(
      "  3. Secretos fakes legítimos de tests: muévelos a tools/test/** (ruta exenta).",
    );
    return 1;
  }
  console.log("[check-secrets-diff] PASS: sin patrones de credenciales en el diff del PR.");
  return 0;
}

// Solo ejecuta el CLI cuando se invoca directamente (no al importarlo en tests).
const invokedDirectly =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  main().then((code) => {
    process.exitCode = code;
  });
}
