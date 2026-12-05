// Tests de paths y constantes del sidecar (#120): contrato DEFAULT_SERVER/DEFAULT_PORT,
// validación de args y precedencia flags > env en parseCliArgs.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_SERVER,
  DEFAULT_PORT,
  buildSidecarArgs,
  getFlag,
  parseCliArgs,
  sidecarUrl,
} from "../sidecar.mjs";

const desktopRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(desktopRoot, "..");

test("DEFAULT_SERVER apunta al runner standalone y existe en disco", () => {
  assert.equal(DEFAULT_SERVER, path.resolve(repoRoot, "com.github.copilot", "extensions", "software-factory", "runner", "server.mjs"));
  assert.ok(fs.existsSync(DEFAULT_SERVER), `falta el entrypoint del sidecar: ${DEFAULT_SERVER}`);
});

test("DEFAULT_PORT es 4317 y sidecarUrl formatea cualquier puerto valido", () => {
  assert.equal(DEFAULT_PORT, 4317);
  assert.equal(sidecarUrl(1), "http://127.0.0.1:1/");
  assert.equal(sidecarUrl(DEFAULT_PORT), "http://127.0.0.1:4317/");
  assert.equal(sidecarUrl(65535), "http://127.0.0.1:65535/");
});

test("buildSidecarArgs: allowRepo por defecto = repo y override independiente", () => {
  const args = buildSidecarArgs({ server: "s.mjs", repo: "C:\\repo-a", port: 4317 });
  assert.deepEqual(args, ["s.mjs", "--repo", "C:\\repo-a", "--port", "4317", "--allow-repo", "C:\\repo-a"]);
  const custom = buildSidecarArgs({ server: "s.mjs", repo: "C:\\repo-a", port: 4317, allowRepo: "C:\\repo-b" });
  assert.deepEqual(custom, ["s.mjs", "--repo", "C:\\repo-a", "--port", "4317", "--allow-repo", "C:\\repo-b"]);
});

test("buildSidecarArgs: repo ausente o puerto invalido fallan con error claro", () => {
  assert.throws(() => buildSidecarArgs({ server: "s.mjs", port: 4317 }), /repo is required/);
  for (const bad of [0, -1, 65536, 4317.5, "4317", NaN, undefined]) {
    assert.throws(() => buildSidecarArgs({ server: "s.mjs", repo: "r", port: bad }), /valid port is required/, `port=${String(bad)}`);
  }
});

test("parseCliArgs: los flags tienen precedencia sobre el entorno", () => {
  assert.deepEqual(
    parseCliArgs(["--repo", "flag-repo", "--port", "5001"], { SF_REPO: "env-repo", SF_PORT: "6001" }),
    { repo: "flag-repo", port: 5001 },
  );
  // flag presente pero sin valor (sigue otro flag): cae al entorno
  assert.deepEqual(
    parseCliArgs(["--port", "--repo", "r"], { SF_REPO: "env-repo", SF_PORT: "6001" }),
    { repo: "r", port: 6001 },
  );
});

test("getFlag: valor que parece ruta se devuelve intacto", () => {
  assert.equal(getFlag(["--repo", "C:\\a b\\repo"], "--repo"), "C:\\a b\\repo");
  assert.equal(getFlag(["--repo"], "--repo"), undefined);
  assert.equal(getFlag([], "--repo"), undefined);
});