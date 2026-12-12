#!/usr/bin/env node
// Servidor standalone del panel (sin Copilot App ni @github/copilot-sdk).
// Uso: node server.mjs [--repo <ruta>] [--port N] [--allow-repo <ruta>]... [--allow-host <host>]... [--ticket-ttl-ms N]
import { realpathSync } from "node:fs";
import { resolve, relative, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { createFactoryService } from "./lib/service.mjs";

export const STANDALONE_PLAY_HINT =
  "Máquina de estados iniciada (start). Los work orders los consume `sf-run` (o una sesión de Copilot); este panel no lanza agentes.";

export function parseServerArgs(argv) {
  const out = { repo: process.cwd(), port: 0, allow: [], allowHosts: [] };
  // #396: TTL de los tickets de /events configurable para pruebas e2e (default
  // 15 min en createFactoryServer; solo acortar para tests, nunca alargar).
  // Auditoría: un flag sin valor (`--repo` al final) producía resolve(undefined)
  // y un TypeError sin mensaje de uso. Se valida explícitamente.
  const takeValue = (flag, index) => {
    const value = argv[index + 1];
    if (value === undefined || value === "" || value.startsWith("--")) {
      throw new Error(`falta valor para ${flag}`);
    }
    return value;
  };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--repo") out.repo = takeValue("--repo", i++);
    else if (argv[i] === "--port") out.port = Number(takeValue("--port", i++));
    else if (argv[i] === "--allow-repo") out.allow.push(takeValue("--allow-repo", i++));
    else if (argv[i] === "--allow-host") out.allowHosts.push(takeValue("--allow-host", i++));
    else if (argv[i] === "--ticket-ttl-ms")
      out.ticketTtlMs = Number(takeValue("--ticket-ttl-ms", i++));
  }
  if (!Number.isInteger(out.port) || out.port < 0 || out.port > 65535)
    throw new Error("--port inválido");
  if (out.ticketTtlMs !== undefined && (!Number.isInteger(out.ticketTtlMs) || out.ticketTtlMs <= 0))
    throw new Error("--ticket-ttl-ms inválido (entero positivo en ms)");
  out.repo = resolve(out.repo);
  out.allow = [out.repo, ...out.allow.map((p) => resolve(p))];
  return out;
}

function realOrSelf(p) {
  try {
    return realpathSync.native(p);
  } catch {
    return resolve(p);
  }
}

export async function startStandalone(argv) {
  const { repo, port, allow, allowHosts, ticketTtlMs } = parseServerArgs(argv);
  const inside = (root, p) => {
    const rel = relative(root, p);
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  };
  const service = createFactoryService({
    defaultRepo: () => repo,
    playMessage: STANDALONE_PLAY_HINT,
    allowHosts,
    eventTicketTtlMs: ticketTtlMs,
    resolveRepo(requested) {
      // Sin ?repo= se usa el repo por defecto (mismo contrato que createRepoAllowlist:
      // resolve("") -> defaultRepo); con ?repo= se valida contra la allowlist.
      const target = resolve(requested || repo);
      // realpath en ambos lados: evita bypass por symlinks o prefijos léxicos.
      const real = realOrSelf(target);
      if (!allow.some((root) => inside(realOrSelf(root), real)))
        throw new Error("repo fuera de la allowlist (--allow-repo)");
      return real;
    },
  });
  const url = await service.listen(port);
  return { url, repo, close: () => service.server.close() };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { url, repo } = await startStandalone(process.argv.slice(2));
  console.log(`Software Factory panel: ${url}/ (repo ${repo})`);
}
