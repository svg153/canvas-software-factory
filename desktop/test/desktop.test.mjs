import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildSidecarArgs, getFlag, parseCliArgs, sidecarUrl, startSidecar } from "../sidecar.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");

test("config JSON files parse and have expected shape", () => {
  const conf = JSON.parse(read("src-tauri/tauri.conf.json"));
  assert.equal(conf.app.windows[0].title, "Software Factory");
  assert.match(conf.build.devUrl, /^http:\/\/127\.0\.0\.1:\d+\/$/);
  assert.equal(conf.app.windows[0].url, conf.build.devUrl);
  const pkg = JSON.parse(read("package.json"));
  assert.ok(pkg.scripts.dev && pkg.scripts.build && pkg.devDependencies["@tauri-apps/cli"]);
});

test("Cargo.toml has basic tauri v2 structure", () => {
  const toml = read("src-tauri/Cargo.toml");
  assert.match(toml, /^\[package\]/m);
  assert.match(toml, /^tauri = \{ version = "2"/m);
  assert.match(toml, /^\[build-dependencies\]/m);
});

test("sidecar args and url contract", () => {
  assert.deepEqual(buildSidecarArgs({ server: "s.mjs", repo: "r", port: 4317 }), ["s.mjs", "--repo", "r", "--port", "4317", "--allow-repo", "r"]);
  assert.equal(sidecarUrl(4317), "http://127.0.0.1:4317/");
  assert.throws(() => buildSidecarArgs({ port: 1 }));
});

// --- Tests ampliados para el issue #120 ---

test("tauri.conf.json: ventana configurada correctamente", () => {
  const conf = JSON.parse(read("src-tauri/tauri.conf.json"));
  const win = conf.app.windows[0];
  assert.ok(win.width > 0, "width debe ser positivo");
  assert.ok(win.height > 0, "height debe ser positivo");
  assert.ok(win.title, "title debe estar definido");
  assert.ok(win.label, "label debe estar definido");
  assert.equal(win.url, conf.build.devUrl, "la ventana debe abrir devUrl");
});

test("tauri.conf.json: build y bundle validos", () => {
  const conf = JSON.parse(read("src-tauri/tauri.conf.json"));
  assert.ok(conf.build.devUrl, "devUrl debe estar definido");
  assert.ok(conf.build.frontendDist, "frontendDist debe estar definido");

  // frontendDist resuelve a desktop/dist y debe contener index.html
  const distPath = path.join(root, "src-tauri", conf.build.frontendDist);
  assert.ok(fs.existsSync(path.join(distPath, "index.html")), "index.html debe existir en frontendDist");

  assert.equal(typeof conf.bundle.active, "boolean", "bundle.active debe ser booleano");
  assert.ok(Array.isArray(conf.bundle.icon) && conf.bundle.icon.length > 0, "bundle.icon debe ser un array no vacio");
  for (const icon of conf.bundle.icon) {
    const iconPath = path.join(root, "src-tauri", icon);
    assert.ok(fs.existsSync(iconPath), `el icono debe existir: ${icon}`);
    assert.match(icon, /\.(ico|png|icns)$/, `extension valida: ${icon}`);
  }
});

test("sidecar: parseCliArgs con variables de entorno", () => {
  const args1 = parseCliArgs([], { SF_REPO: "env-repo", SF_PORT: "5000" });
  assert.equal(args1.repo, "env-repo");
  assert.equal(args1.port, 5000);

  // Los args CLI tienen prioridad sobre las variables de entorno
  const args2 = parseCliArgs(["--repo", "cli-repo"], { SF_REPO: "env-repo" });
  assert.equal(args2.repo, "cli-repo");

  // Env parcial: repo del entorno, puerto por defecto
  const args3 = parseCliArgs([], { SF_REPO: "env-repo" });
  assert.equal(args3.repo, "env-repo");
  assert.equal(args3.port, 4317);
});

test("sidecar: parseCliArgs casos limite", () => {
  // Sin args: repo indefinido, puerto por defecto
  const args1 = parseCliArgs([]);
  assert.equal(args1.repo, undefined);
  assert.equal(args1.port, 4317);

  // getFlag devuelve la primera coincidencia: --repo repetido gana la primera
  const args2 = parseCliArgs(["--repo", "r1", "--port", "5000", "--repo", "r2"]);
  assert.equal(args2.repo, "r1");
  assert.equal(args2.port, 5000);

  // Flag sin valor devuelve undefined
  assert.equal(getFlag(["--repo"], "--repo"), undefined);
  assert.equal(getFlag(["--repo", "--port", "1"], "--repo"), undefined);

  // Flags desconocidos se ignoran
  const args4 = parseCliArgs(["--unknown", "value", "--repo", "r"]);
  assert.equal(args4.repo, "r");

  // Puerto invalido lanza
  assert.throws(() => parseCliArgs(["--port", "0"]), /invalid port/);
  assert.throws(() => parseCliArgs(["--port", "70000"]), /invalid port/);
});

test("sidecar: buildSidecarArgs valida repo y puerto", () => {
  const valid = buildSidecarArgs({ server: "server.mjs", repo: "test-repo", port: 4317 });
  assert.ok(Array.isArray(valid));
  assert.equal(valid[0], "server.mjs");
  assert.ok(valid.includes("--repo") && valid.includes("--port") && valid.includes("--allow-repo"));

  // repo es obligatorio
  assert.throws(() => buildSidecarArgs({ server: "s.mjs", port: 4317 }), /repo is required/);

  // puertos invalidos
  assert.throws(() => buildSidecarArgs({ server: "s.mjs", repo: "r", port: 0 }), /valid port/);
  assert.throws(() => buildSidecarArgs({ server: "s.mjs", repo: "r", port: 70000 }), /valid port/);
  assert.throws(() => buildSidecarArgs({ server: "s.mjs", repo: "r", port: "not-a-number" }), /valid port/);
});

test("sidecar: startSidecar falla con servidor inexistente", () => {
  assert.throws(
    () => startSidecar({ server: path.join(root, "nonexistent.mjs"), repo: "r", port: 4317 }),
    /sidecar entrypoint not found/
  );
});

test("sidecar: instancias concurrentes en puertos distintos", async () => {
  const stub1 = path.join(root, "test-stub-1.mjs");
  const stub2 = path.join(root, "test-stub-2.mjs");
  fs.writeFileSync(stub1, 'import http from "node:http";\nconst a = process.argv; const port = Number(a[a.indexOf("--port") + 1]);\nhttp.createServer((q, r) => r.end("stub1-ok")).listen(port, "127.0.0.1");\n');
  fs.writeFileSync(stub2, 'import http from "node:http";\nconst a = process.argv; const port = Number(a[a.indexOf("--port") + 1]);\nhttp.createServer((q, r) => r.end("stub2-ok")).listen(port, "127.0.0.1");\n');

  const freePort = async () => {
    const probe = http.createServer().listen(0, "127.0.0.1");
    await new Promise((r) => probe.once("listening", r));
    const p = probe.address().port;
    await new Promise((r) => probe.close(r));
    return p;
  };
  const port1 = await freePort();
  const port2 = await freePort();

  const sc1 = startSidecar({ server: stub1, repo: "r1", port: port1 });
  const sc2 = startSidecar({ server: stub2, repo: "r2", port: port2 });

  try {
    let body1, body2;
    for (let i = 0; i < 50 && (!body1 || !body2); i++) {
      body1 = await fetch(sidecarUrl(port1)).then((r) => r.text()).catch(() => null);
      body2 = await fetch(sidecarUrl(port2)).then((r) => r.text()).catch(() => null);
      if (!body1 || !body2) await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(body1, "stub1-ok");
    assert.equal(body2, "stub2-ok");
  } finally {
    sc1.stop();
    sc2.stop();
    fs.rmSync(stub1);
    fs.rmSync(stub2);
  }
});

test("desktop: package.json y estructura src-tauri", () => {
  const pkg = JSON.parse(read("package.json"));
  assert.ok(pkg.scripts.dev && pkg.scripts.build, "scripts dev/build deben existir");
  assert.ok(pkg.devDependencies["@tauri-apps/cli"], "@tauri-apps/cli debe estar en devDependencies");

  const srcTauri = path.join(root, "src-tauri");
  assert.ok(fs.existsSync(path.join(srcTauri, "Cargo.toml")), "Cargo.toml debe existir");
  assert.ok(fs.existsSync(path.join(srcTauri, "tauri.conf.json")), "tauri.conf.json debe existir");
  assert.ok(fs.existsSync(path.join(srcTauri, "src", "main.rs")), "src/main.rs debe existir");
});
