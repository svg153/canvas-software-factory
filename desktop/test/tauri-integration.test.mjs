// Tests de integración sidecar <-> Tauri (#120): consistencia estática del contrato
// (puerto, args, entrypoint entre sidecar.mjs / main.rs / tauri.conf.json) y un spawn
// real del entrypoint standalone con puerto efímero.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DEFAULT_SERVER, DEFAULT_PORT, sidecarUrl } from "../sidecar.mjs";

const desktopRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const srcTauri = path.join(desktopRoot, "src-tauri");
const read = (p) => fs.readFileSync(p, "utf8");

test("puerto consistente: devUrl/url de tauri.conf == DEFAULT_PORT == default SF_PORT de main.rs", () => {
  const conf = JSON.parse(read(path.join(srcTauri, "tauri.conf.json")));
  const devPort = Number(new URL(conf.build.devUrl).port);
  const winPort = Number(new URL(conf.app.windows[0].url).port);
  assert.equal(devPort, DEFAULT_PORT, "devUrl debe usar el puerto por defecto del sidecar");
  assert.equal(winPort, DEFAULT_PORT, "la ventana debe cargar el puerto por defecto del sidecar");
  const mainRs = read(path.join(srcTauri, "src", "main.rs"));
  assert.match(
    mainRs,
    new RegExp(`SF_PORT"\\)\\.unwrap_or_else\\(\\|_\\| "${DEFAULT_PORT}"\\.into\\(\\)\\)`),
    "main.rs debe usar el mismo puerto por defecto que DEFAULT_PORT",
  );
});

test("main.rs espeja el contrato de args de buildSidecarArgs", () => {
  const mainRs = read(path.join(srcTauri, "src", "main.rs"));
  // Orden exacto: --repo <repo> --port <port> --allow-repo <repo>
  assert.match(
    mainRs,
    /\.args\(\[&server,\s*"--repo",\s*&repo,\s*"--port",\s*&port,\s*"--allow-repo",\s*&repo\]\)/,
  );
});

test("SF_SERVER por defecto en main.rs resuelve al mismo entrypoint que DEFAULT_SERVER", () => {
  const mainRs = read(path.join(srcTauri, "src", "main.rs"));
  const m = mainRs.match(/SF_SERVER"[\s\S]{0,200}?"(\.\.\/\.\.\/[^"]+server\.mjs)"/);
  assert.ok(m, "no se encontró el default de SF_SERVER en main.rs");
  assert.equal(path.resolve(srcTauri, m[1]), DEFAULT_SERVER);
});

test("integración real: el entrypoint standalone arranca y sirve en el puerto que imprime", { timeout: 20000 }, async () => {
  const tmpRepo = fs.mkdtempSync(path.join(desktopRoot, "test", "tmp-repo-"));
  const child = spawn(process.execPath, [DEFAULT_SERVER, "--repo", tmpRepo, "--port", "0", "--allow-repo", tmpRepo], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    const url = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("sidecar no imprimió URL en 15s")), 15000);
      let buf = "";
      child.stdout.on("data", (d) => {
        buf += d;
        const m = buf.match(/Software Factory panel: (http:\/\/127\.0\.0\.1:\d+\/)/);
        if (m) { clearTimeout(timer); resolve(m[1]); }
      });
      child.on("exit", (code) => { clearTimeout(timer); reject(new Error(`sidecar terminó antes de imprimir URL (code ${code}): ${buf}`)); });
    });
    // El puerto efímero real debe ser alcanzable en 127.0.0.1 (cualquier respuesta HTTP vale:
    // prueba que el servidor listens; el body depende del estado del repo temporal).
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
    assert.ok(res.status < 500, `respuesta inesperada: ${res.status}`);
    assert.notEqual(url, sidecarUrl(DEFAULT_PORT), "puerto 0 debe dar un efímero distinto del default");
  } finally {
    child.kill();
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});