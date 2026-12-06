#!/usr/bin/env node
// Gate de auditoría de dependencias (issue #226).
//
// Ejecuta `npm audit` contra el árbol de un paquete y FALLA (exit 1) cuando
// aparecen vulnerabilidades high o critical. Es un gate REAL y fail-fast de CI:
// no usa continue-on-error, así que una vulnerabilidad high/critical rompe el
// build. La política elegida es --audit-level=high (bloquea high y critical;
// info/low/moderate se informan pero no bloquean), coherente con el objetivo de
// la issue y con #208 (dependabot), que es un control complementario de
// actualización, no un gate bloqueante.
//
// Cobertura: la extensión (com.github.copilot/extensions/software-factory) y el
// e2e raíz. Como el repo NO versiona lockfiles (política del repo, ver #113),
// CI debe generar un lockfile desechable antes del audit con
// `npm install --package-lock-only --ignore-scripts --no-audit`. Este script NO
// instala nada: asume que ese paso previo ya generó el lockfile.
//
// Costura de prueba: la lógica de decisión vive en evaluateAudit(), y el CLI
// admite leer un informe de auditoría inyectado via la variable de entorno
// AUDIT_INPUT_FILE. Así los tests demuestran de forma determinista (sin red)
// que un informe con high/critical hace que el paso falle.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Severidades que hacen FALLAR el gate según el nivel elegido.
const FAILING_SEVERITIES = {
  high: ["high", "critical"],
  critical: ["critical"],
};

const SEVERITY_KEYS = ["info", "low", "moderate", "high", "critical", "total"];

// Evalúa un informe `npm audit --json` y decide si el gate pasa o falla.
// Es una función pura: no toca el filesystem ni la red, para poder inyectarle
// fixtures con vulnerabilidades y probar la política sin red.
export function evaluateAudit(report, level = "high") {
  const counts = Object.fromEntries(SEVERITY_KEYS.map((k) => [k, 0]));
  const meta = report && report.metadata && report.metadata.vulnerabilities;
  if (meta && typeof meta === "object") {
    // Fuente canónica: los conteos agregados que publica npm audit.
    for (const k of SEVERITY_KEYS) {
      if (typeof meta[k] === "number") counts[k] = meta[k];
    }
  } else if (report && report.vulnerabilities && typeof report.vulnerabilities === "object") {
    // Fallback: el mapa por paquete cuando no hay metadata.
    for (const v of Object.values(report.vulnerabilities)) {
      const sev = v && v.severity;
      if (sev in counts) counts[sev] += 1;
    }
    counts.total = Object.keys(report.vulnerabilities).length;
  } else if (report && report.error) {
    // npm audit sin lockfile / sin árbol devolvido: reporta error, no un 0 real.
    // Lo tratamos como fallo de configuración para no pasar en silencio (fail-closed).
    return { ok: false, level, counts, offending: 0, configError: true };
  } else {
    // Issue #243: forma reconocible SIN metadata.vulnerabilities, vulnerabilities
    // ni error (p. ej. `{}`, null, no-objeto) es estado UNKNOWN, no un 0 real.
    // Fail-closed: bloqueamos en vez de aprobar en silencio (antes caía aquí
    // con contadores a cero y devolvía ok:true -> fail-open).
    return { ok: false, level, counts, offending: 0, configError: true, unknownShape: true };
  }

  const offenders = FAILING_SEVERITIES[level] || FAILING_SEVERITIES.high;
  const offending = offenders.reduce((n, s) => n + (counts[s] || 0), 0);
  return { ok: offending === 0, level, counts, offending, configError: false };
}

// Parseo mínimo de argumentos del CLI: --dir <path> y --level <high|critical>.
export function parseArgs(argv) {
  const opts = { dir: ".", level: "high" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dir") {
      if (i + 1 >= argv.length) {
        throw new Error("--dir requiere un valor (argumento faltante)");
      }
      opts.dir = argv[++i];
    } else if (a === "--level") {
      if (i + 1 >= argv.length) {
        throw new Error("--level requiere un valor (argumento faltante)");
      }
      opts.level = argv[++i];
    } else if (a === "--help" || a === "-h") {
      opts.help = true;
    }
  }
  if (!Object.hasOwn(FAILING_SEVERITIES, opts.level)) {
    throw new Error(`nivel de auditoría no soportado: "${opts.level}" (usa high o critical)`);
  }
  return opts;
}

function loadReport(dir) {
  // Modo prueba: informe inyectado desde un fichero (sin red).
  const injected = process.env.AUDIT_INPUT_FILE;
  if (injected) {
    return { raw: fs.readFileSync(path.resolve(injected), "utf8") };
  }
  // En Windows `npm` es npm.cmd y spawnSync no lo resuelve sin shell; en POSIX
  // (CI ubuntu-latest) no se necesita. Para evitar el aviso DEP0190 no se combinan
  // args con shell:true: en win32 se pasa la orden como cadena fija (sin inputs
  // del usuario interpolados; --dir solo afecta a cwd).
  const win = process.platform === "win32";
  const res = win
    ? spawnSync("npm audit --json", {
        cwd: path.resolve(dir),
        encoding: "utf8",
        maxBuffer: 32 * 1024 * 1024,
        shell: true,
      })
    : spawnSync("npm", ["audit", "--json"], {
        cwd: path.resolve(dir),
        encoding: "utf8",
        maxBuffer: 32 * 1024 * 1024,
      });
  if (res.error) {
    return { error: `no se pudo ejecutar npm audit: ${res.error.message}` };
  }
  const raw = (res.stdout || "").trim();
  if (!raw) {
    // Sin salida JSON (p. ej. "nothing to audit" por lockfile ausente o npm audit
    // escribiendo solo a stderr): nunca aprobar en silencio.
    const hint = res.stderr ? res.stderr.trim() : "";
    return {
      error:
        "npm audit no produjo informe JSON. ¿Falta el lockfile? Ejecuta antes " +
        "`npm install --package-lock-only --ignore-scripts --no-audit`." +
        (hint ? `\nnpm: ${hint}` : ""),
    };
  }
  return { raw };
}

export function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    console.error(`[audit-deps] ${err.message}`);
    return 2;
  }
  if (opts.help) {
    console.log("Uso: node tools/audit-deps.mjs [--dir <path>] [--level high|critical]");
    console.log("Ejecuta npm audit en --dir y sale 1 si hay hallazgos al nivel indicado.");
    return 0;
  }

  const loaded = loadReport(opts.dir);
  if (loaded.error) {
    console.error(`[audit-deps] ERROR: ${loaded.error}`);
    return 2;
  }

  let report;
  try {
    report = JSON.parse(loaded.raw);
  } catch (err) {
    console.error(`[audit-deps] ERROR: no se pudo parsear el informe de npm audit: ${err.message}`);
    return 2;
  }

  const result = evaluateAudit(report, opts.level);
  const c = result.counts;
  const summary = `high=${c.high} critical=${c.critical} moderate=${c.moderate} low=${c.low} info=${c.info}`;

  if (result.configError) {
    console.error(
      "[audit-deps] ERROR: informe de auditoría inválido o de forma desconocida " +
        "(npm audit devolvió un error o un informe sin datos evaluables).",
    );
    return 2;
  }
  if (!result.ok) {
    console.error(
      `[audit-deps] FAIL (${opts.dir}): ${result.offending} hallazgo(s) de severidad ` +
        `high/critical superan la politica --audit-level=${opts.level}. (${summary})`,
    );
    return 1;
  }
  console.log(`[audit-deps] PASS (${opts.dir}): sin hallazgos >= "${opts.level}". (${summary})`);
  return 0;
}

// Solo ejecuta el CLI cuando se invoca directamente (no al importarlo en tests).
const invokedDirectly =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  process.exitCode = main();
}
