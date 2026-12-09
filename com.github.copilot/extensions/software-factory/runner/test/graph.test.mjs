// Unit tests del grafo de dependencias (runner/lib/graph.mjs): resolución de refs,
// capa de olas (Kahn con rotura determinista de ciclos), gating claimable/blocked
// y derivación del tablero kanban.
import test from "node:test";
import assert from "node:assert/strict";

import {
  resolveDepRef,
  rebuildGraph,
  latestImplementTask,
  depSatisfied,
  claimableIssues,
  blockedIssues,
  issueColumn,
  deriveBoard,
  colsForWidth,
  graphLayout,
  mergeOrder,
  normTitle,
  unclaimedIssues,
} from "../lib/graph.mjs";

function index(issues) {
  const byDraftId = new Map();
  const numbers = new Map();
  const byTitle = new Map();
  for (const it of issues) {
    numbers.set(Number(it.number), it);
    if (it.draft_id) byDraftId.set(String(it.draft_id), Number(it.number));
    const t = String(it.title ?? "")
      .normalize("NFKC")
      .toLowerCase()
      .replace(/\s+/g, " ")
      .trim();
    if (t && !byTitle.has(t)) byTitle.set(t, Number(it.number));
  }
  return { byDraftId, numbers, byTitle };
}

test("resolveDepRef acepta draft id, número, #n y título exacto", () => {
  const issues = [
    { number: 12, draft_id: "w1-auth", title: "Add  Auth  module" },
    { number: 13, title: "Docs" },
  ];
  const ix = index(issues);
  assert.equal(resolveDepRef("w1-auth", ix), 12);
  assert.equal(resolveDepRef(13, ix), 13);
  assert.equal(resolveDepRef("#12", ix), 12);
  assert.equal(resolveDepRef("12", ix), 12);
  assert.equal(resolveDepRef("add auth module", ix), 12); // normTitle tolera espacios
  assert.equal(resolveDepRef("no existe", ix), null);
  assert.equal(resolveDepRef(999, ix), null);
  assert.equal(resolveDepRef(null, ix), null);
  assert.equal(resolveDepRef("", ix), null);
});

test("rebuildGraph normaliza depends_on a números y calcula olas (diamante)", () => {
  const state = {
    issues: [
      { number: 1, draft_id: "a", title: "A", depends_on: [] },
      { number: 2, draft_id: "b", title: "B", depends_on: ["a"] },
      { number: 3, draft_id: "c", title: "C", depends_on: ["#2"] },
      { number: 4, draft_id: "d", title: "D", depends_on: [2, "c"] },
    ],
    tasks: [],
  };
  const { waves, dropped } = rebuildGraph(state);
  assert.deepEqual(dropped, []);
  assert.equal(waves, 4);
  const [a, b, c, d] = state.issues;
  assert.equal(a.wave, 0);
  assert.deepEqual(b.depends_on, [1]);
  assert.equal(b.wave, 1);
  assert.deepEqual(c.depends_on, [2]);
  assert.equal(c.wave, 2);
  assert.deepEqual(d.depends_on, [2, 3]); // orden ascendente determinista
  assert.equal(d.wave, 3);
});

test("rebuildGraph descarta refs desconocidas y autoreferencias con nota", () => {
  const state = {
    issues: [
      { number: 5, title: "E", depends_on: ["fantasma", 5, "#9"] },
      { number: 6, title: "F", depends_on: [] },
    ],
    tasks: [],
  };
  const { dropped, waves } = rebuildGraph(state);
  assert.equal(waves, 1);
  assert.deepEqual(dropped.map((x) => x.ref).sort(), ["#9", "5", "fantasma"]);
  assert.deepEqual(state.issues[0].depends_on, []);
  assert.equal(state.issues[0].wave, 0);
});

test("rebuildGraph rompe ciclos de forma determinista y los reporta", () => {
  const state = {
    issues: [
      { number: 1, title: "A", depends_on: [2] },
      { number: 2, title: "B", depends_on: [1] },
    ],
    tasks: [],
  };
  const { dropped, waves } = rebuildGraph(state);
  assert.equal(waves, 2);
  assert.equal(dropped.length, 1);
  assert.equal(dropped[0].cycle, true);
  assert.equal(dropped[0].issue, 1);
  assert.equal(dropped[0].ref, "#2");
  assert.equal(state.issues[0].wave, 0); // se rompió la arista 1→2: #1 queda en ola 0
  assert.equal(state.issues[1].wave, 1);
});

test("rebuildGraph rompe ciclos priorizando deps NO resueltas (#128)", () => {
  // Ciclo real 1↔3. El nodo 1 también depende de #4 (ya done). Romper sobre la
  // dep no resuelta (#3) libera el ciclo sin tocar la arista hacia #4 completada,
  // evitando reordenar su wave. Un orden solo por número (mayor primero) rompería
  // sobre #4, que es lo que esta hardening evita.
  const state = {
    issues: [
      { number: 1, title: "A", depends_on: [3, 4] },
      { number: 3, title: "C", depends_on: [1] },
      { number: 4, title: "D", depends_on: [] },
    ],
    tasks: [{ phase: "implement", issue: { number: 4 }, status: "done" }],
  };
  const { dropped, waves } = rebuildGraph(state);
  assert.equal(dropped.length, 1);
  assert.equal(dropped[0].cycle, true);
  assert.equal(dropped[0].issue, 1);
  assert.equal(dropped[0].ref, "#3"); // rompe sobre la dep NO resuelta
  assert.deepEqual(state.issues.find((i) => i.number === 1).depends_on, [4]); // arista a done preservada
  assert.equal(waves, 3);
  assert.equal(state.issues.find((i) => i.number === 4).wave, 0);
  assert.equal(state.issues.find((i) => i.number === 1).wave, 1);
  assert.equal(state.issues.find((i) => i.number === 3).wave, 2);
});

test("rebuildGraph sin deps resueltas mantiene rotura determinista por número", () => {
  const state = {
    issues: [
      { number: 1, title: "A", depends_on: [2, 3] },
      { number: 2, title: "B", depends_on: [1] },
      { number: 3, title: "C", depends_on: [1] },
    ],
    tasks: [],
  };
  const { dropped } = rebuildGraph(state);
  // Sin tareas done, todas las deps del nodo atascado están sin resolver: se
  // rompe sobre la de número más alto (#3), igual que antes del hardening.
  assert.ok(dropped.some((d) => d.cycle && d.issue === 1 && d.ref === "#3"));
});

test("claimableIssues/blockedIssues gatean por olas según el estado de tareas", () => {
  const base = () => ({
    issues: [
      { number: 1, title: "A", wave: 0, depends_on: [] },
      { number: 2, title: "B", wave: 1, depends_on: [1] },
      { number: 3, title: "C", wave: 2, depends_on: [2] },
    ],
    tasks: [],
  });
  const s0 = base();
  assert.deepEqual(
    claimableIssues(s0).map((i) => i.number),
    [1],
  );
  assert.deepEqual(
    blockedIssues(s0).map((i) => i.number),
    [2, 3],
  );

  s0.tasks.push({ phase: "implement", issue: { number: 1 }, status: "done" });
  assert.deepEqual(
    claimableIssues(s0).map((i) => i.number),
    [2],
  );
  assert.deepEqual(
    blockedIssues(s0).map((i) => i.number),
    [3],
  );

  // dependencia fallida → sigue bloqueada (historial de fallos no satisface)
  const sf = base();
  sf.tasks.push({ phase: "implement", issue: { number: 1 }, status: "failed" });
  assert.deepEqual(
    claimableIssues(sf).map((i) => i.number),
    [1],
  ); // 1 es re-reclamable
  assert.deepEqual(
    blockedIssues(sf).map((i) => i.number),
    [2, 3],
  );

  // tarea viva (awaiting_agent) excluye del claimable pero no bloquea a los demás
  const sa = base();
  sa.tasks.push({ phase: "implement", issue: { number: 1 }, status: "awaiting_agent" });
  assert.deepEqual(
    claimableIssues(sa).map((i) => i.number),
    [],
  );
  assert.deepEqual(
    blockedIssues(sa).map((i) => i.number),
    [2, 3],
  );
});

test("dependencias fuera del run no bloquean (issue ya existente/cerrada)", () => {
  const state = {
    issues: [{ number: 7, title: "G", wave: 0, depends_on: [99] }],
    tasks: [],
  };
  assert.equal(depSatisfied(state, 99), true);
  assert.deepEqual(
    claimableIssues(state).map((i) => i.number),
    [7],
  );
});

test("latestImplementTask devuelve la última tarea implement de la issue", () => {
  const state = {
    issues: [],
    tasks: [
      { phase: "implement", issue: { number: 1 }, status: "failed" },
      { phase: "plan", issue: { number: 1 }, status: "done" },
      { phase: "implement", meta: { issue: { number: 1 } }, status: "done" },
    ],
  };
  assert.equal(latestImplementTask(state, 1)?.status, "done");
  assert.equal(latestImplementTask(state, 2), null);
});

test("deriveBoard: columnas kanban derivadas del estado + closedNumbers", () => {
  const state = {
    issues: [
      { number: 1, title: "A", wave: 0, depends_on: [], url: "https://github.com/o/r/issues/1" },
      { number: 2, title: "B", wave: 1, depends_on: [1] },
      { number: 3, title: "C", wave: 1, depends_on: [1] },
      { number: 4, title: "D", wave: 2, depends_on: [3] },
    ],
    tasks: [
      { phase: "implement", issue: { number: 1 }, status: "done" },
      { phase: "implement", issue: { number: 2 }, status: "awaiting_agent" },
    ],
  };
  const board = deriveBoard(state, null);
  const col = (k) => board.columns.find((c) => c.key === k).cards.map((i) => i.number);
  assert.deepEqual(col("backlog"), [4]); // dep #3 sin terminar
  assert.deepEqual(col("ready"), [3]); // dep #1 done
  assert.deepEqual(col("in_progress"), [2]);
  assert.deepEqual(col("in_review"), [1]); // PR abierto; el merge es humano
  assert.deepEqual(col("done"), []);
  assert.deepEqual(
    deriveBoard(state, new Set([1]))
      .columns.find((c) => c.key === "done")
      .cards.map((i) => i.number),
    [1],
  );
  assert.equal(issueColumn(state, state.issues[0], new Set([1])), "done");
});

test("graphLayout: olas de arriba a abajo, coordenadas estables y edges por depends_on (R3)", () => {
  const state = {
    issues: [
      { number: 1, title: "A", wave: 0, depends_on: [] },
      { number: 2, title: "B", wave: 1, depends_on: [1] },
      { number: 3, title: "C", wave: 1, depends_on: [1] },
      { number: 4, title: "D", wave: 2, depends_on: [3] },
      { number: "x", title: "basura" }, // número no numérico: se ignora
    ],
  };
  const layout = graphLayout(state);
  assert.equal(layout.waves, 3);
  const byNum = new Map(layout.nodes.map((n) => [n.number, n]));
  assert.equal(byNum.get(1).y, 20); // ola 0 arriba (pad)
  assert.equal(byNum.get(2).y, 20 + 46 + 90); // ola 1
  assert.equal(byNum.get(2).x, 20); // dentro de la ola, orden por número (2→col0, 3→col1)
  assert.equal(byNum.get(3).x, 20 + 170 + 30);
  assert.equal(byNum.get(4).y, 20 + 2 * (46 + 90)); // ola 2 abajo
  assert.deepEqual(layout.edges, [
    { from: 1, to: 2 },
    { from: 1, to: 3 },
    { from: 3, to: 4 },
  ]);
  assert.equal(layout.nodeW, 170);
  assert.equal(layout.nodeH, 46);
  assert.ok(layout.width >= 170 && layout.height >= 3 * 46 + 2 * 90);
});

test("graphLayout acota el ancho con muchas issues en una ola (escala)", () => {
  // 500 issues independientes caen en la misma ola: antes el SVG medía ~100.000px.
  const issues = Array.from({ length: 500 }, (_, i) => ({
    number: i + 1,
    title: `T${i + 1}`,
    wave: 0,
    depends_on: [],
  }));
  const layout = graphLayout({ issues });
  assert.equal(layout.nodes.length, 500);
  assert.equal(layout.waves, 1);
  // Ancho acotado: 8 columnas como máximo.
  assert.ok(layout.width < 2000, `ancho excesivo: ${layout.width}`);
  const ys = new Set(layout.nodes.map((n) => n.y));
  assert.ok(ys.size > 1, "los nodos deben envolverse en varias filas");
  // Determinismo: la misma entrada produce el mismo layout.
  assert.deepEqual(graphLayout({ issues }).nodes, layout.nodes);
  // Olas pequeñas NO cambian de comportamiento (compatibilidad).
  const small = graphLayout({
    issues: [
      { number: 1, wave: 0, depends_on: [] },
      { number: 2, wave: 1, depends_on: [1] },
    ],
  });
  assert.equal(small.nodes[0].x, 20);
  assert.equal(small.nodes[1].y, 20 + 46 + 90);
});

test("colsForWidth: el grafo cabe en el ancho disponible sin scroll horizontal", () => {
  // ancho = pad*2 + cols*(nodeW+gapX) - gapX  →  cols que caben
  const fits = (avail, cols) => 40 + cols * 200 - 30 <= avail;
  for (const avail of [904, 1418, 1600, 9000]) {
    const cols = colsForWidth(avail);
    assert.ok(fits(avail, cols), `${cols} columnas no caben en ${avail}px`);
    if (cols < 8) assert.ok(!fits(avail, cols + 1), `desperdicia ancho en ${avail}px`);
  }
  assert.equal(colsForWidth(1418), 7);
  assert.equal(colsForWidth(904), 4);
  assert.equal(colsForWidth(100), 1);
  assert.equal(colsForWidth(9000), 8, "nunca supera el máximo por defecto");
  assert.equal(colsForWidth(Number.NaN), 1);
  // Integración: el layout con esas columnas cabe de verdad.
  const issues = Array.from({ length: 500 }, (_, i) => ({
    number: i + 1,
    wave: 0,
    depends_on: [],
  }));
  const layout = graphLayout({ issues }, { maxCols: colsForWidth(1418) });
  assert.ok(layout.width <= 1418, `ancho ${layout.width} excede el contenedor`);
});

test("mergeOrder: bloques por ola ascendente y número ascendente dentro (R3)", () => {
  const state = {
    issues: [
      { number: 3, title: "C", wave: 1, depends_on: [1], url: "https://github.com/o/r/issues/3" },
      { number: 2, title: "B", wave: 1, depends_on: [1], url: "https://github.com/o/r/issues/2" },
      { number: 1, title: "A", wave: 0, depends_on: [], url: "https://github.com/o/r/issues/1" },
      { number: 4, title: "D", wave: 2, depends_on: [3] }, // sin url
      { number: "x", title: "basura" }, // se ignora
    ],
    tasks: [],
  };
  const order = mergeOrder(state);
  assert.deepEqual(
    order.map((b) => b.wave),
    [0, 1, 2],
  );
  assert.deepEqual(
    order[0].issues.map((i) => i.number),
    [1],
  );
  assert.deepEqual(
    order[1].issues.map((i) => i.number),
    [2, 3],
  );
  assert.deepEqual(
    order[2].issues.map((i) => i.number),
    [4],
  );
  assert.equal(order[1].issues[0].url, "https://github.com/o/r/issues/2");
  assert.deepEqual(order[1].issues[1].depends_on, [1]);
  assert.deepEqual(order[2].issues[0].depends_on, [3]);
  // waves sin definir cuentan como ola 0
  assert.deepEqual(
    mergeOrder({ issues: [{ number: 5, title: "S" }] }).map((b) => b.wave),
    [0],
  );
  // estados vacíos / undefined no revientan
  assert.deepEqual(mergeOrder({}), []);
  assert.deepEqual(mergeOrder(undefined), []);
});

test("normTitle y unclaimedIssues viven ahora en graph.mjs (R3, re-exportadas por state.mjs)", () => {
  assert.equal(normTitle("  Add   Auth  MODULE "), "add auth module");
  assert.equal(normTitle(null), "");
  const state = {
    issues: [
      { number: 1, title: "A" },
      { number: 2, title: "B" },
      { number: 3, title: "C" },
      { number: 4, title: "D" },
    ],
    tasks: [
      { phase: "implement", issue: { number: 1 }, status: "done" },
      { phase: "implement", issue: { number: 2 }, status: "failed" },
      { phase: "implement", issue: { number: 3 }, status: "awaiting_agent" },
      { phase: "review", issue: { number: 4 }, status: "done" }, // otra fase: no cuenta
    ],
  };
  assert.deepEqual(
    unclaimedIssues(state).map((i) => i.number),
    [2, 4],
  );
});
