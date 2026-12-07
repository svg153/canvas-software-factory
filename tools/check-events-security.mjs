#!/usr/bin/env node
// check-events-security.mjs — Verificar que events.log no contenga datos sensibles (#272)
import { readFileSync, existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..");
const eventsLogPath = resolve(repoRoot, ".software-factory", "events.log");

if (!existsSync(eventsLogPath)) {
  console.log("events.log no encontrado. No hay datos sensibles.");
  process.exit(0);
}

const content = readFileSync(eventsLogPath, "utf8");

// Patrones que podrían contener tokens o secretos
const sensitivePatterns = [
  { regex: /Bearer\s+[A-Za-z0-9._-]+/g, name: "Bearer token" },
  { regex: /ghp_[A-Za-z0-9]{36}/g, name: "GitHub personal access token" },
  { regex: /github_pat_[A-Za-z0-9]{22}_[A-Za-z0-9]{59}/g, name: "GitHub fine-grained token" },
  { regex: /sk-[A-Za-z0-9]{48}/g, name: "OpenAI API key" },
  { regex: /token\s*[=:]\s*[A-Za-z0-9._-]+/gi, name: "token assignment" },
  { regex: /password\s*[=:]\s*\S+/gi, name: "password assignment" },
  { regex: /secret\s*[=:]\s*\S+/gi, name: "secret assignment" },
  { regex: /api_key\s*[=:]\s*\S+/gi, name: "API key assignment" },
];

let foundIssues = 0;

for (const { regex, name } of sensitivePatterns) {
  const matches = content.match(regex);
  if (matches && matches.length > 0) {
    console.error(`⚠️  Posible dato sensible detectado: ${name} (${matches.length} ocurrencia(s))`);
    for (const m of matches.slice(0, 3)) {
      console.error(`   → ${m.substring(0, 50)}${m.length > 50 ? "..." : ""}`);
    }
    foundIssues += matches.length;
  }
}

// Verificar que el log no contenga tokens de autenticación de GitHub
if (content.includes("Authorization:") && content.match(/Authorization:\s*[Bb]earer\s+/)) {
  console.error("⚠️  Posible token de autenticación encontrado en logs");
  foundIssues++;
}

if (foundIssues > 0) {
  console.error(`\n❌ Se encontraron ${foundIssues} posibles datos sensibles en events.log`);
  console.error("Acciones recomendadas:");
  console.error("  1. Rotar inmediatamente todos los tokens/credenciales expuestos");
  console.error("  2. Eliminar las líneas sensibles de events.log");
  console.error("  3. Agregar events.log a .gitignore");
  console.error("  4. Configurar log sanitization en el runner script");
  process.exit(1);
} else {
  console.log("✅ events.log no contiene datos sensibles detectados");
  process.exit(0);
}
