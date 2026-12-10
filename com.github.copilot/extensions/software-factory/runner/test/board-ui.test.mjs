// Tests de la UI (ui.mjs): derivación del tablero/grafo en el navegador y
// renderizado seguro (solo textContent, enlaces https, SVG vía createElementNS).
// R3 (#105): ui.mjs ya no duplica la lógica — importa runner/lib/graph.mjs
// (fuente canónica) y la re-exporta; estos tests ejercitan esa misma fuente.
import test from "node:test";
import assert from "node:assert/strict";

import { deriveBoard, graphLayout, renderState, resetExpandedLists } from "../../ui.mjs";

class El {
  constructor(tag) {
    this.tag = tag;
    this.children = [];
    this.className = "";
    this.attrs = {};
    this._text = "";
    this.innerHTMLSet = false;
  }
  get textContent() {
    return this._text + this.children.map((c) => c.textContent).join("");
  }
  set textContent(v) {
    this._text = String(v);
    this.children = [];
  }
  set innerHTML(_v) {
    this.innerHTMLSet = true;
  }
  appendChild(c) {
    this.children.push(c);
  }
  replaceChildren() {
    this.children = [];
    this._text = "";
  }
  setAttribute(k, v) {
    this.attrs[k] = String(v);
    if (k === "class") this.className = String(v);
  }
  addEventListener(k, fn) {
    (this.listeners ||= {})[k] = fn;
  }
}
function fakeDoc() {
  const els = {};
  return {
    els,
    getElementById(id) {
      return (els[id] ||= new El("div"));
    },
    createElement(tag) {
      return new El(tag);
    },
    createElementNS(ns, tag) {
      const e = new El(tag);
      e.ns = ns;
      return e;
    },
  };
}
const walk = (el, out = []) => {
  out.push(el);
  el.children.forEach((c) => walk(c, out));
  return out;
};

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
    { number: 3, title: "C", wave: 1, depends_on: [1], url: "javascript:alert(1)" },
    { number: 4, title: "<img src=x onerror=alert(1)>", wave: 2, depends_on: [3], url: "" },
  ],
};

test("deriveBoard (ui.mjs → graph.mjs) coincide con las columnas del runner", () => {
  const board = deriveBoard(state, null);
  const col = (k) => board.columns.find((c) => c.key === k).cards.map((i) => i.number);
  assert.deepEqual(col("in_review"), [1]);
  assert.deepEqual(col("in_progress"), [2]);
  assert.deepEqual(col("ready"), [3]);
  assert.deepEqual(col("backlog"), [4]);
  assert.deepEqual(col("done"), []);
  assert.deepEqual(
    deriveBoard(state, new Set([3]))
      .columns.find((c) => c.key === "done")
      .cards.map((i) => i.number),
    [3],
  );
});

test("graphLayout: olas de arriba a abajo con coordenadas estables", () => {
  const layout = graphLayout(state);
  assert.equal(layout.waves, 3); // olas 0,1,2
  const byNum = new Map(layout.nodes.map((n) => [n.number, n]));
  assert.equal(byNum.get(1).y, 20); // ola 0 arriba
  assert.equal(byNum.get(2).y, 20 + 46 + 90); // ola 1
  assert.equal(byNum.get(3).x, 220); // dentro de la ola, ordenado por número (2→col0, 3→col1)
  assert.equal(byNum.get(4).y, 20 + 2 * (46 + 90)); // ola 2 abajo
  assert.deepEqual(layout.edges, [
    { from: 1, to: 2 },
    { from: 1, to: 3 },
    { from: 3, to: 4 },
  ]);
  assert.ok(layout.width >= 170 && layout.height >= 3 * 46 + 2 * 90);
});

test("renderState pinta tablero, grafo SVG y orden sin innerHTML", () => {
  const doc = fakeDoc();
  renderState(state, doc, null);
  const board = doc.els.board;
  assert.equal(board.children.length, 5); // 5 columnas
  assert.match(board.textContent, /Backlog \(1\)/);
  assert.match(board.textContent, /In Review \(1\)/);
  const all = [
    ...walk(board),
    ...walk(doc.els.graph),
    ...walk(doc.els.order),
    ...walk(doc.els.issues),
  ];
  assert.ok(
    all.every((e) => !e.innerHTMLSet),
    "solo textContent",
  );
  // Título malicioso llega como texto literal, no como HTML.
  assert.ok(board.textContent.includes("<img src=x onerror=alert(1)>"));
  // URL javascript: no se enlaza.
  const cardC = board.children[1].children.find((c) => c.textContent.includes("#3"));
  assert.equal(cardC.children[0].tag, "span");
  // Grafo SVG real con namespaces y clases de ola.
  const svg = doc.els.graph.children[0];
  assert.equal(svg.tag, "svg");
  assert.equal(svg.ns, "http://www.w3.org/2000/svg");
  assert.equal(svg.attrs.class, "dag");
  const groups = walk(svg).filter((e) => e.tag === "g");
  assert.equal(groups.length, 4);
  assert.equal(groups[0].attrs.class, "dagNode wave0 critical");
  assert.match(groups[0].textContent, /#1 · ola 0/);
  const paths = walk(svg).filter((e) => e.tag === "path");
  assert.equal(paths.length, 3);
  // Orden de merge: bloques por ola, #1 primero.
  assert.match(doc.els.order.textContent, /Ola 0/);
  assert.match(doc.els.order.textContent, /Ola 2/);
  // Chips de ola/dep en la lista de issues del pipeline.
  assert.match(doc.els.issues.textContent, /W1/);
  assert.match(doc.els.issues.textContent, /←#1/);
});

test("#179: renderState pinta árbol de épicas, resumen accionable y camino crítico", () => {
  const doc = fakeDoc();
  const withTree = {
    phase: "implement",
    round: 1,
    tasks: [{ id: "t1", phase: "implement", status: "awaiting_agent", issue: { number: 2 } }],
    issues: [
      { number: 1, title: "Épica", wave: 0, depends_on: [], delivery: { state: "merged" } },
      { number: 2, title: "Hoja", wave: 1, depends_on: [1], parent_id: 1 },
      { number: 3, title: "Bloqueada", wave: 1, depends_on: [4] },
      { number: 4, title: "Sin entregar", wave: 0, depends_on: [], delivery: { state: "waiting" } },
    ],
  };
  renderState(withTree, doc, null);
  assert.match(doc.els.treeView.textContent, /#1 Épica/);
  assert.match(doc.els.treeView.textContent, /#2 Hoja/);
  assert.match(doc.els.graphNext.textContent, /En curso: #2/);
  assert.match(doc.els.graphNext.textContent, /Hojas entregadas 0\/3/);
  assert.match(doc.els.graphNext.textContent, /#3 \(ola 1\)/);
  const svg = doc.els.graph.children[0];
  const critical = walk(svg).filter((e) => String(e.attrs?.class || "").includes("critical"));
  assert.ok(critical.length >= 1, "hay nodos marcados en el camino crítico");
});

test("#179 escala: el árbol se pagina y no pinta cientos de nodos de golpe", () => {
  const doc = fakeDoc();
  const issues = [];
  for (let i = 1; i <= 300; i += 1) {
    issues.push({
      number: i,
      title: `T${i}`,
      wave: 0,
      depends_on: [],
      parent_id: i > 1 ? 1 : undefined,
    });
  }
  renderState({ phase: "implement", round: 1, tasks: [], issues }, doc, null);
  const tree = doc.els.treeView;
  const nodes = walk(tree).filter((e) => String(e.className || "").startsWith("tree-node"));
  assert.equal(nodes.length, 40, "solo la primera ventana del árbol");
  assert.match(tree.textContent, /Ver más \(260 restantes\)/);
});

test("#179 escala: el resumen de bloqueos indica cuántos quedan ocultos", () => {
  const doc = fakeDoc();
  const issues = [];
  for (let i = 1; i <= 40; i += 1) {
    issues.push({ number: i, title: `T${i}`, wave: 0, depends_on: [1000 + i] });
  }
  for (let i = 1; i <= 40; i += 1) {
    issues.push({
      number: 1000 + i,
      title: `B${i}`,
      wave: 0,
      depends_on: [],
      delivery: { state: "waiting" },
    });
  }
  renderState({ phase: "implement", round: 1, tasks: [], issues }, doc, null);
  const text = doc.els.graphNext.textContent;
  assert.match(text, /#1 \(ola 0\)/);
  assert.match(text, /y 32 más/, "8 visibles y 32 ocultos de 40 bloqueos");
});

test("#175/#ux: blockedReasonOf explica bloqueos por dep_state nativo (no 'sin motivo')", async () => {
  const { blockedReasonOf } = await import("../lib/views.mjs");
  const state = {
    issues: [
      { number: 1, title: "A", depends_on: [], wave: 0 },
      { number: 2, title: "B", depends_on: [1], wave: 1, dep_state: { 1: "cyclic" } },
      { number: 3, title: "C", depends_on: [], wave: 0, delivery: { state: "removed" } },
      { number: 4, title: "D", depends_on: 3, wave: 1 },
    ],
    tasks: [],
  };
  const reason2 = blockedReasonOf(state, state.issues[1]);
  assert.match(reason2, /#1 \(cyclic\)/, "el motivo refleja el estado nativo");
  const reason4 = blockedReasonOf(state, state.issues[3]);
  assert.match(reason4, /#3 \(removed\)/, "depends_on escalar también se explica");
});

test("#ux: el árbol ARIA válido y los nodos del grafo son accesibles por teclado", () => {
  const doc = fakeDoc();
  const state = {
    phase: "implement",
    round: 1,
    tasks: [],
    issues: [
      { number: 1, title: "Épica", wave: 0, depends_on: [] },
      { number: 2, title: "Hoja", wave: 1, depends_on: [1], parent_id: 1 },
    ],
  };
  renderState(state, doc, null);
  const host = doc.els.treeView;
  const trees = walk(host).filter((e) => e.attrs?.role === "tree");
  assert.equal(trees.length, 1, "hay un único role=tree");
  // Nada que no sea treeitem puede estar dentro del árbol.
  const inner = walk(trees[0]).slice(1);
  assert.ok(
    inner.every((e) => e.attrs?.role === "treeitem" || e.tag === "span"),
    "solo treeitems dentro del tree",
  );
  // «Ver más» y la nota de huérfanos viven FUERA del rol tree.
  const treeMembers = walk(trees[0]);
  const moreButtons = walk(host).filter(
    (e) => typeof e.textContent === "string" && /^Ver más/.test(e.textContent),
  );
  for (const btn of moreButtons) {
    assert.equal(treeMembers.includes(btn), false, "«Ver más» no está dentro del tree");
  }
  const firstItem = inner.find((e) => e.attrs?.role === "treeitem");
  assert.equal(firstItem.attrs["aria-setsize"], "2");
  assert.equal(firstItem.attrs["aria-posinset"], "1");

  // Nodos del grafo: enfocables y con Enter/Espacio.
  const svg = doc.els.graph.children[0];
  const groups = walk(svg).filter((e) => e.tag === "g");
  assert.ok(groups.every((g) => g.attrs?.tabindex === "0"));
  assert.ok(groups.every((g) => g.attrs?.role === "button"));
  assert.ok(groups.every((g) => typeof g.listeners?.keydown === "function"));
});

test("renderState con doc sin createElementNS omite el grafo sin reventar", () => {
  const doc = fakeDoc();
  delete doc.createElementNS;
  assert.doesNotThrow(() => renderState(state, doc, null));
  assert.equal(doc.els.graph.children.length, 0);
});

// #292: renderizado progresivo — un repo con cientos de issues no puede pintar
// todo de un golpe; cada superficie tiene un tope visible + «Ver más».
test("#292: listas grandes se renderizan progresivas con «Ver más» que expande", () => {
  resetExpandedLists();
  const many = Array.from({ length: 30 }, (_, k) => ({
    number: 100 + k,
    title: `Issue ${k}`,
    wave: 0,
    depends_on: [],
    url: `https://github.com/o/r/issues/${100 + k}`,
  }));
  const big = { phase: "implement", round: 1, tasks: [], issues: many };
  const doc = fakeDoc();
  renderState(big, doc, null);

  // Pipeline: 15 filas + botón con el contador correcto.
  const rows = doc.els.issues.children.filter((c) => c.className === "issue");
  assert.equal(rows.length, 15);
  const btn = doc.els.issues.children.find((c) => c.className.includes("show-more"));
  assert.ok(btn, "hay botón «Ver más» en la lista del pipeline");
  assert.match(btn.textContent, /Ver más \(15 restantes\)/);

  // Tablero: ninguna columna pinta más de 12 tarjetas.
  for (const col of doc.els.board.children) {
    const cards = col.children.filter((c) => c.className === "card");
    assert.ok(cards.length <= 12, `columna ${col.className} pintó ${cards.length} tarjetas`);
  }

  // Master-detail «Por Issue»: 15 filas + botón.
  const listRows = doc.els.issueList.children.filter((c) =>
    String(c.className).startsWith("issue-row"),
  );
  assert.equal(listRows.length, 15);
  assert.match(doc.els.issueList.textContent, /Ver más \(15 restantes\)/);

  // Orden de merge: 20 pasos del tren + botón.
  const train = walk(doc.els.order).find((e) => e.className === "train");
  const steps = train.children.filter((c) => c.className === "train-step");
  assert.equal(steps.length, 20);
  assert.match(doc.els.order.textContent, /Ver más \(10 restantes\)/);

  // Clic en «Ver más» expande la ventana client-side y re-renderiza sin refetch.
  btn.listeners.click();
  const rows2 = doc.els.issues.children.filter((c) => c.className === "issue");
  assert.equal(rows2.length, 30);
  assert.ok(
    !doc.els.issues.children.some((c) => c.className.includes("show-more")),
    "el botón desaparece al agotar la lista",
  );
  resetExpandedLists();
});

test("#292: listas pequeñas no muestran botón «Ver más»", () => {
  resetExpandedLists();
  const doc = fakeDoc();
  renderState(state, doc, null);
  const all = [
    ...walk(doc.els.issues),
    ...walk(doc.els.board),
    ...walk(doc.els.order),
    ...walk(doc.els.issueList),
  ];
  assert.ok(all.every((e) => !String(e.className).includes("show-more")));
  resetExpandedLists();
});

test("#350: renderState pinta convergencia con presupuesto, ejes y huellas", () => {
  const doc = fakeDoc();
  const withAudit = {
    phase: "discover",
    round: 2,
    max_rounds: 3,
    tasks: [],
    issues: [],
    audit: {
      schema: 1,
      axes: {},
      findings: [
        {
          fp: "security|runner/lib/x.mjs|12|shell",
          axis: "security",
          file: "runner/lib/x.mjs",
          line: 12,
          rule: "shell",
          severity: "P2",
          round: 1,
          status: "new",
          issue: null,
          created_at: "2026-12-10T00:00:00.000Z",
          last_seen_round: 1,
        },
      ],
    },
  };
  renderState(withAudit, doc, null);
  assert.equal(doc.els.convergenceBadge.textContent, "CONVERGIDA");
  assert.match(doc.els.convergence.textContent, /Seguridad 1\/1/);
  assert.match(doc.els.convergence.textContent, /runner\/lib\/x\.mjs:12/);
  assert.ok(
    walk(doc.els.convergence).every((e) => !e.innerHTMLSet),
    "solo textContent",
  );
});

test("#350: sin ledger la convergencia explica que falta evidencia", () => {
  const doc = fakeDoc();
  renderState({ phase: "discover", round: 1, tasks: [], issues: [] }, doc, null);
  assert.equal(doc.els.convergenceBadge.textContent, "EN CURSO");
  assert.match(doc.els.convergence.textContent, /Sin evidencia todavía/);
  assert.match(doc.els.convergence.textContent, /Sin auditorías registradas/);
});
