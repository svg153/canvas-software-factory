// #396: cobertura e2e del flujo de tickets de /events sobre un servidor real
// (`node server.mjs` como proceso hijo, patrón de standalone.test.mjs): emisión,
// consumo SSE, ticket inválido sin fallback al token (#395 retiró ?token=) y
// expiración. Sin credenciales reales de GitHub; el token es el fixture de
// instancia que emite el propio servidor en /token.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const RUNNER_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const TICKET_TTL_MS = 1500;

async function startServer(repo) {
  const child = spawn(
    process.execPath,
    [join(RUNNER_DIR, "server.mjs"), "--repo", repo, "--ticket-ttl-ms", String(TICKET_TTL_MS)],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  const url = await new Promise((resolve, reject) => {
    let buf = "";
    child.stdout.on("data", (d) => {
      buf += d;
      const m = buf.match(/(http:\/\/127\.0\.0\.1:\d+)/);
      if (m) resolve(m[1]);
    });
    child.once("exit", () => reject(new Error("server terminó")));
    child.once("error", reject);
  });
  return { child, url };
}

test("#396: e2e del ciclo de vida de tickets /events en servidor real", async (t) => {
  const repo = await mkdtemp(join(tmpdir(), "sf-ticket-e2e-"));
  await mkdir(join(repo, ".software-factory"), { recursive: true });
  await writeFile(
    join(repo, ".software-factory", "state.json"),
    JSON.stringify({ phase: "discover", round: 1, status: "running" }),
  );
  const { child, url } = await startServer(repo);
  t.after(async () => {
    child.kill();
    await rm(repo, { recursive: true, force: true });
  });

  // Token de instancia (fixture): lo entrega el propio servidor, sin secretos reales.
  const token = (await (await fetch(`${url}/token`)).json()).token;
  assert.ok(token, "/token debe entregar el token de instancia");

  // 1) Emisión sin x-sf-token -> 401.
  const unauth = await fetch(`${url}/events-ticket`, { method: "POST" });
  assert.equal(unauth.status, 401);

  // 2) Emisión con token -> ticket de corta vida.
  const issued = await fetch(`${url}/events-ticket`, {
    method: "POST",
    headers: { "x-sf-token": token },
  });
  assert.equal(issued.status, 200);
  const { ticket, expires_in } = await issued.json();
  assert.equal(typeof ticket, "string");
  assert.ok(ticket.length >= 32);
  assert.equal(expires_in, TICKET_TTL_MS / 1000);

  // 3) Consumo SSE con ticket válido -> 200 y primer evento con el estado del repo.
  const events = await fetch(`${url}/events?ticket=${ticket}`);
  assert.equal(events.status, 200);
  const reader = events.body.getReader();
  const first = await reader.read();
  assert.ok(first.value, "el servidor debe emitir el estado inicial por SSE");
  const payload = JSON.parse(
    new TextDecoder()
      .decode(first.value)
      .replace(/^data:\s*/, "")
      .trim(),
  );
  assert.equal(payload.phase, "discover");
  await reader.cancel();

  // 4) Ticket inválido -> 401; el fallback ?token= retirado en #395 sigue muerto
  //    (un token de instancia válido en query string NO autoriza /events).
  const invalid = await fetch(`${url}/events?ticket=deadbeef`);
  assert.equal(invalid.status, 401);
  const legacyToken = await fetch(`${url}/events?token=${token}`);
  assert.equal(legacyToken.status, 401);

  // 5) Ticket expirado -> 401 (TTL de 1500 ms; margen holgado frente a I/O de CI).
  await new Promise((resolveWait) => setTimeout(resolveWait, TICKET_TTL_MS + 300));
  const expired = await fetch(`${url}/events?ticket=${ticket}`);
  assert.equal(expired.status, 401);
});
