// Auditoría ciclo 2: parseServerArgs debe fallar con un mensaje claro (no con
// TypeError de resolve(undefined)) cuando un flag no lleva valor.
import test from "node:test";
import assert from "node:assert/strict";
import { parseServerArgs } from "../server.mjs";

test("parseServerArgs acepta flags con valor", () => {
  const out = parseServerArgs(["--repo", ".", "--port", "0", "--allow-host", "localhost"]);
  assert.equal(out.port, 0);
  assert.deepEqual(out.allowHosts, ["localhost"]);
  assert.ok(out.allow.length >= 1);
});

test("parseServerArgs rechaza flags sin valor con mensaje de uso", () => {
  for (const args of [["--repo"], ["--port"], ["--allow-repo"], ["--allow-host"], ["--repo", ""]]) {
    assert.throws(() => parseServerArgs(args), /falta valor para --/, JSON.stringify(args));
  }
  assert.throws(() => parseServerArgs(["--port", "nope"]), /--port inválido/);
});

// #396: el TTL de tickets de /events es configurable para el e2e (acortarlo
// nunca alargarlo): entero positivo en ms, ausente => default del servidor.
test("parseServerArgs acepta --ticket-ttl-ms y rechaza valores inválidos", () => {
  assert.equal(parseServerArgs(["--port", "0", "--ticket-ttl-ms", "1500"]).ticketTtlMs, 1500);
  assert.equal(parseServerArgs([]).ticketTtlMs, undefined);
  assert.throws(() => parseServerArgs(["--ticket-ttl-ms"]), /falta valor para --/);
  assert.throws(() => parseServerArgs(["--ticket-ttl-ms", "nope"]), /--ticket-ttl-ms inválido/);
  assert.throws(() => parseServerArgs(["--ticket-ttl-ms", "1.5"]), /--ticket-ttl-ms inválido/);
  assert.throws(() => parseServerArgs(["--ticket-ttl-ms", "0"]), /--ticket-ttl-ms inválido/);
  assert.throws(() => parseServerArgs(["--ticket-ttl-ms", "-5"]), /--ticket-ttl-ms inválido/);
});
