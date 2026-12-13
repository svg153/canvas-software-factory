// R3 (#105): endpoints de derivación server-side /board, /graph y /order.
// Mismo estado, misma lógica que la UI (graph.mjs es fuente canónica): las
// respuestas JSON deben coincidir exactamente con deriveBoard/graphLayout/
// mergeOrder aplicados al estado. Además: token obligatorio y graph.mjs servido.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

import { createFactoryServer } from "../lib/http.mjs";
import { createRepoAllowlist } from "../lib/allowlist.mjs";
import { deriveBoard, graphLayout, mergeOrder } from "../lib/graph.mjs";
import { routeWithRepo } from "../../ui.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../../");
const extensionDir = join(repoRoot, "com.github.copilot", "extensions", "software-factory");

const state = {
  phase: "implement",
  round: 1,
  tasks: [
    { id: "t1", phase: "implement", title: "Implementar A", status: "done", issue: { number: 1 } },
    {
      id: "t2",
      phase: "implement",
      title: "Implementar B",
      status: "awaiting_agent",
      issue: { number: 2 },
    },
  ],
  issues: [
    { number: 1, title: "A", wave: 0, depends_on: [], url: "https://github.com/o/r/issues/1" },
    { number: 2, title: "B", wave: 1, depends_on: [1], url: "https://github.com/o/r/issues/2" },
    { number: 3, title: "C", wave: 1, depends_on: [1], url: "https://github.com/o/r/issues/3" },
    { number: 4, title: "D", wave: 2, depends_on: [3], url: "https://github.com/o/r/issues/4" },
  ],
};

async function actionTokenFrom(server) {
  const token = (await (await fetch(`http://127.0.0.1:${server.address().port}/token`)).json())
    .token;
  assert.ok(token, "/token debe entregar el token");
  return token;
}

test("/board, /graph y /order exigen token y derivan del estado (R3/#105)", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "sf-board-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const sessionDir = join(base, "session");
  await mkdir(sessionDir, { recursive: true });
  const allowlist = createRepoAllowlist({ defaultRepo: () => sessionDir, env: {} });
  const watches = [];
  const server = createFactoryServer({
    extensionDir,
    defaultRepo: () => sessionDir,
    resolveRepo: (requested) => allowlist.resolve(requested),
    readState: async () => state,
    ensureWatch: (repo) => watches.push(repo),
    applyAction: async () => ({}),
    subscribe: () => {},
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r, j) => server.close((e) => (e ? j(e) : r()))));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const tk = await actionTokenFrom(server);

  // Sin token: 401 en las tres rutas.
  for (const p of ["/board", "/graph", "/order"]) {
    const res = await fetch(`${baseUrl}${routeWithRepo(p, sessionDir)}`);
    assert.equal(res.status, 401, `${p} sin token debe dar 401`);
  }

  // Con token: JSON idéntico a la derivación canónica sobre el mismo estado.
  const board = await (
    await fetch(`${baseUrl}${routeWithRepo("/board", sessionDir)}`, {
      headers: { "x-sf-token": tk },
    })
  ).json();
  assert.deepEqual(board, deriveBoard(state, undefined));
  const graph = await (
    await fetch(`${baseUrl}${routeWithRepo("/graph", sessionDir)}`, {
      headers: { "x-sf-token": tk },
    })
  ).json();
  assert.deepEqual(graph, graphLayout(state));
  const order = await (
    await fetch(`${baseUrl}${routeWithRepo("/order", sessionDir)}`, {
      headers: { "x-sf-token": tk },
    })
  ).json();
  assert.deepEqual(order, mergeOrder(state));
  assert.deepEqual(
    order.map((b) => b.wave),
    [0, 1, 2],
  );

  // /board?closed=N mueve la issue N a done.
  const closedBoard = await (
    await fetch(`${baseUrl}${routeWithRepo("/board", sessionDir)}&closed=3`, {
      headers: { "x-sf-token": tk },
    })
  ).json();
  const doneCol = closedBoard.columns.find((c) => c.key === "done");
  assert.deepEqual(
    doneCol.cards.map((i) => i.number),
    [3],
  );

  // ensureWatch se ejercita en las rutas de estado.
  assert.ok(watches.length >= 4, "ensureWatch debe llamarse en /board, /graph y /order");

  // graph.mjs servido como módulo JS (lo importa ui.mjs en el navegador).
  const modRes = await fetch(`${baseUrl}/runner/lib/graph.mjs`);
  assert.equal(modRes.status, 200);
  assert.match(modRes.headers.get("content-type"), /text\/javascript/);
  const src = await modRes.text();
  assert.match(src, /export function graphLayout/);
  assert.match(src, /export function mergeOrder/);
  // #179: views.mjs (árbol/camino crítico) servido para el import del navegador.
  const viewsRes = await fetch(`${baseUrl}/runner/lib/views.mjs`);
  assert.equal(viewsRes.status, 200);
  assert.match(viewsRes.headers.get("content-type"), /text\/javascript/);
  assert.match(await viewsRes.text(), /export function issueTree/);
  // #443: projection-evidence.mjs servido para el import de ui.mjs. Sin esta
  // ruta el grafo de módulos del navegador aborta (404) y la UI no inicializa.
  const evidenceRes = await fetch(`${baseUrl}/runner/lib/projection-evidence.mjs`);
  assert.equal(evidenceRes.status, 200);
  assert.match(evidenceRes.headers.get("content-type"), /text\/javascript/);
  assert.match(await evidenceRes.text(), /export function parseEvidenceArtifact/);
});
