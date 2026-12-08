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
