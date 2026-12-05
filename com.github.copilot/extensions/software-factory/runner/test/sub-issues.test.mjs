import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";

import {
  ISSUE_TYPES,
  isContainerType,
  normalizeDraftItems,
  orderForMaterialization,
  issueIdArgs,
  parentOfArgs,
  listSubIssuesArgs,
  addSubIssueArgs,
  parseIssueId,
  parseParentNumber,
  parseSubIssueIds,
  listSubIssueIds,
  linkSubIssue,
} from "../lib/sub-issues.mjs";
import { createIssuesFromDraft } from "../lib/gh.mjs";

// ---- Normalización pura ----------------------------------------------------------

test("normalizeDraftItems asigna id/tipo/order estables y clave sintética", () => {
  const items = [
    { title: "Epic" },
    { id: "p1", title: "Phase", type: "PHASE", parent_id: "e1", order: 5 },
    { id: "e1", title: "Epic A", type: "epic" },
  ];
  const norm = normalizeDraftItems(items);
  assert.equal(norm[0].key, "d1", "sin id -> clave sintética d<index>");
  assert.equal(norm[0].type, "task", "tipo por defecto es task");
  assert.equal(norm[0].parentId, null);
  assert.equal(norm[1].type, "phase", "normaliza mayúsculas a minúsculas");
  assert.equal(norm[1].parentId, "e1");
  assert.equal(norm[1].order, 5);
  assert.equal(norm[2].key, "e1");
  assert.equal(norm[2].type, "epic");
  assert.deepEqual([...new Set(norm.map((n) => n.key))].length, 3);
  assert.ok(ISSUE_TYPES.includes("task"));
});

test("normalizeDraftItems ignora tipos desconocidos tratándolos como task", () => {
  assert.equal(normalizeDraftItems([{ title: "x", type: "milestone" }])[0].type, "task");
});

test("isContainerType: epic/phase sí, task no", () => {
  assert.ok(isContainerType("epic"));
  assert.ok(isContainerType("Phase"));
  assert.ok(!isContainerType("task"));
  assert.ok(!isContainerType(undefined));
});

test("orderForMaterialization coloca a los padres antes que los hijos", () => {
  const norm = normalizeDraftItems([
    { id: "t1", title: "Task", parent_id: "ph1" },
    { id: "ph1", title: "Phase", parent_id: "ep1", type: "phase" },
    { id: "ep1", title: "Epic", type: "epic" },
  ]);
  const { ordered } = orderForMaterialization(norm);
  const keys = ordered.map((n) => n.key);
  assert.ok(keys.indexOf("ep1") < keys.indexOf("ph1"), "epic antes que phase");
  assert.ok(keys.indexOf("ph1") < keys.indexOf("t1"), "phase antes que task");
});

test("orderForMaterialization conserva el orden original en un draft plano", () => {
  const norm = normalizeDraftItems([
    { id: "a", title: "A" },
    { id: "b", title: "B" },
    { id: "c", title: "C" },
  ]);
  const { ordered, problems } = orderForMaterialization(norm);
  assert.deepEqual(
    ordered.map((n) => n.key),
    ["a", "b", "c"],
  );
  assert.deepEqual(problems, []);
});

test("orderForMaterialization tolera padres externos y reporta auto-parent/ciclos", () => {
  const norm = normalizeDraftItems([
    { id: "x", title: "X", parent_id: "999" }, // padre externo (número)
    { id: "y", title: "Y", parent_id: "y" }, // auto-parent
    { id: "c1", title: "C1", parent_id: "c2" }, // ciclo c1<->c2
    { id: "c2", title: "C2", parent_id: "c1" },
  ]);
  const { ordered, problems } = orderForMaterialization(norm);
  assert.equal(ordered.length, 4, "todos se materializan aunque el enlace se descarte");
  const reasons = Object.fromEntries(problems.map((p) => [p.key, p.reason]));
  assert.equal(reasons.y, "auto-parent");
  assert.ok(reasons.c1 === "cycle" || reasons.c2 === "cycle", "un enlace del ciclo se corta");
  assert.ok(!problems.some((p) => p.key === "x"), "padre externo no es un problema");
});

// ---- Constructores de args -------------------------------------------------------

test("issueIdArgs / parentOfArgs / listSubIssuesArgs / addSubIssueArgs construyen rutas REST", () => {
  assert.deepEqual(issueIdArgs("o/r", 12), ["api", "/repos/o/r/issues/12"]);
  assert.deepEqual(parentOfArgs("o/r", 12), ["api", "/repos/o/r/issues/12/parent"]);
  assert.deepEqual(listSubIssuesArgs("o/r", 3, 2), [
    "api",
    "/repos/o/r/issues/3/sub_issues?per_page=100&page=2",
  ]);
  assert.deepEqual(addSubIssueArgs("o/r", 3, 555), [
    "api",
    "/repos/o/r/issues/3/sub_issues",
    "-X",
    "POST",
    "-F",
    "sub_issue_id=555",
  ]);
});

test("constructores de args rechazan slug o números inválidos", () => {
  assert.throws(() => issueIdArgs("bad slug", 1), /slug de repo inválido/);
  assert.throws(() => parentOfArgs("o/r", 0), /número de issue inválido/);
  assert.throws(() => addSubIssueArgs("o/r", 1, "x"), /issue_id interno inválido/);
});

// ---- Parsers blandos -------------------------------------------------------------

test("parseIssueId / parseParentNumber / parseSubIssueIds son blandos", () => {
  assert.equal(parseIssueId('{"id":77}'), 77);
  assert.equal(parseIssueId("basura"), null);
  assert.equal(parseParentNumber('{"number":8}'), 8);
  assert.equal(parseParentNumber("{}"), null);
  assert.deepEqual([...parseSubIssueIds('[{"id":1},{"id":2}]')], [1, 2]);
  assert.deepEqual([...parseSubIssueIds('{"sub_issues":[{"id":9}]}')], [9]);
  assert.deepEqual([...parseSubIssueIds("no-json")], []);
});

test("listSubIssueIds pagina hasta una página corta y no explota ante fallos", async () => {
  const pages = [
    JSON.stringify(Array.from({ length: 100 }, (_, i) => ({ id: i + 1 }))),
    JSON.stringify([{ id: 101 }]),
  ];
  let i = 0;
  const runGh = async () => pages[i++];
  const ids = await listSubIssueIds("o/r", 5, { runGh });
  assert.equal(i, 2, "se detiene tras la página corta");
  assert.ok(ids.has(101) && ids.has(1));
  const failing = await listSubIssueIds("o/r", 5, {
    runGh: async () => {
      throw new Error("nope");
    },
  });
  assert.deepEqual([...failing], []);
});

// ---- linkSubIssue (mock con gh) --------------------------------------------------

const ok = (o) => async (args) => {
  if (args[1].endsWith("/parent")) return JSON.stringify(o.parent ?? {});
  if (args[1].includes("/sub_issues?")) return JSON.stringify(o.list ?? []);
  if (args[1].match(/\/issues\/\d+$/)) return JSON.stringify({ id: o.childId ?? 900 });
  return "";
};

test("linkSubIssue enlaza cuando el hijo no tiene padre", async () => {
  const res = await linkSubIssue("o/r", 20, 10, {
    runGh: ok({ parent: {}, list: [], childId: 555 }),
  });
  assert.equal(res.status, "linked");
});

test("linkSubIssue detecta un enlace ya existente (idempotente)", async () => {
  const res = await linkSubIssue("o/r", 20, 10, {
    runGh: ok({ parent: { number: 10 }, list: [{ id: 555 }], childId: 555 }),
  });
  assert.equal(res.status, "already");
});

test("linkSubIssue bloquea sin reparentar cuando hay padre distinto", async () => {
  const res = await linkSubIssue("o/r", 20, 10, {
    runGh: ok({ parent: { number: 7 }, list: [], childId: 555 }),
  });
  assert.equal(res.status, "blocked-conflict");
});

test("linkSubIssue informa unsupported cuando el destino no admite sub-issues", async () => {
  const runGh = async (args) => {
    if (args[1].endsWith("/parent")) throw new Error("404 Not Found");
    if (args[1].match(/\/issues\/\d+$/)) return '{"id":555}';
    if (args[1].includes("/sub_issues?")) return "[]";
    throw new Error("HTTP 422: sub-issues are not available for this repository");
  };
  const res = await linkSubIssue("o/r", 20, 10, { runGh });
  assert.equal(res.status, "unsupported");
});

test("linkSubIssue nunca lanza ante un error de red", async () => {
  const res = await linkSubIssue("o/r", 20, 10, {
    runGh: async () => {
      throw new Error("ECONNREFUSED");
    },
  });
  assert.equal(res.status, "error");
});

// ---- Integración: createIssuesFromDraft con jerarquía ----------------------------

async function draftState(items) {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-hier-"));
  await mkdir(join(tempDir, ".software-factory"));
  await writeFile(
    join(tempDir, ".software-factory", "issues-draft.json"),
    JSON.stringify({ issues: items }),
  );
  return { state: { repo_path: tempDir, repo: "org/repo", project_id: "", issues: [] }, tempDir };
}

test("draft plano: cero llamadas a la API de sub-issues (compat hacia atrás)", async (t) => {
  const { state, tempDir } = await draftState([
    { id: "a", title: "A" },
    { id: "b", title: "B" },
  ]);
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  // #246: #242(b) runs native dependency sync for any draft; this test asserts a plain
  // draft makes zero api calls, so pin dependencies=false (legacy mode) to exclude the
  // sync calls (the sync itself is covered in dependencies.test.mjs).
  state.capabilities = { byName: { dependencies: false } };
  const calls = [];
  const runGh = async (args) => {
    calls.push(args);
    if (args[0] === "issue")
      return `https://github.com/org/repo/issues/${1 + calls.filter((c) => c[0] === "issue").length}`;
    return "";
  };
  const created = await createIssuesFromDraft(state, { runGh });
  assert.equal(
    calls.filter((c) => c[0] === "api").length,
    0,
    "sin parent_id no debe tocar la REST de sub-issues",
  );
  assert.deepEqual(
    created.map((i) => i.title),
    ["A", "B"],
  );
  assert.equal(created.hierarchy.linked, 0);
});

test("jerarquía: crea al padre antes que al hijo y enlaza como sub-issue", async (t) => {
  const { state, tempDir } = await draftState([
    { id: "t1", title: "Task", parent_id: "ph1", type: "task" },
    { id: "ph1", title: "Phase", parent_id: "ep1", type: "phase" },
    { id: "ep1", title: "Epic", type: "epic" },
  ]);
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const order = [];
  let next = 100;
  const runGh = async (args) => {
    if (args[0] === "issue") {
      const title = args[args.indexOf("--title") + 1];
      order.push(title);
      return `https://github.com/org/repo/issues/${++next}`;
    }
    if (args[0] === "api") {
      if (args[1].endsWith("/parent")) throw new Error("404"); // sin padre actual
      if (args[1].includes("/sub_issues?")) return "[]";
      if (args[1].match(/\/issues\/\d+$/)) return JSON.stringify({ id: 1234 });
      return "";
    }
    return "";
  };
  const created = await createIssuesFromDraft(state, { runGh });
  assert.deepEqual(order, ["Epic", "Phase", "Task"], "padres antes que hijos");
  assert.equal(created.hierarchy.linked, 2, "phase bajo epic y task bajo phase");
  // El state persiste type/parent_id para sobrevivir al borrado de caché.
  const ep = state.issues.find((i) => i.title === "Epic");
  const ph = state.issues.find((i) => i.title === "Phase");
  assert.equal(ep.type, "epic");
  assert.equal(ph.parent_id, "ep1");
  assert.equal(ph.type, "phase");
});

test("reimport no duplica: un issue ya creado se omite por título y no se re-enlaza", async (t) => {
  const { state, tempDir } = await draftState([{ id: "t1", title: "Task", parent_id: "#50" }]);
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  // Ya existe en state con su draft_id -> se resuelve el padre por número real.
  state.issues = [
    {
      title: "Existing",
      url: "https://github.com/org/repo/issues/50",
      number: 50,
      draft_id: "p0",
      type: "phase",
    },
  ];
  let apiCalls = 0;
  const runGh = async (args) => {
    if (args[0] === "issue") return "https://github.com/org/repo/issues/60";
    if (args[0] === "api") {
      apiCalls += 1;
      if (args[1].endsWith("/parent")) throw new Error("404");
      if (args[1].includes("/sub_issues?")) return "[]";
      return JSON.stringify({ id: 777 });
    }
    return "";
  };
  const created = await createIssuesFromDraft(state, { runGh });
  assert.equal(created.find((i) => i.title === "Task")?.number, 60);
  assert.ok(apiCalls > 0, "se intenta enlazar contra el padre externo #50");
  assert.equal(created.hierarchy.linked, 1);
});

test("padre en conflicto se anota y no aborta la fase", async (t) => {
  const { state, tempDir } = await draftState([
    { id: "t1", title: "Task", parent_id: "ep1" },
    { id: "ep1", title: "Epic", type: "epic" },
  ]);
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const createdNumbers = {};
  const runGh = async (args) => {
    if (args[0] === "issue") {
      const title = args[args.indexOf("--title") + 1];
      if (!createdNumbers[title])
        createdNumbers[title] = Object.values(createdNumbers).length + 200;
      return `https://github.com/org/repo/issues/${createdNumbers[title]}`;
    }
    if (args[0] === "api") {
      if (args[1].endsWith("/parent")) {
        const num = Number(args[1].match(/issues\/(\d+)/)[1]);
        // el hijo "Task" ya tiene un padre distinto (999) -> conflicto; Epic sin padre
        if (num === createdNumbers.Task) return '{"number":999}';
        throw new Error("404");
      }
      if (args[1].includes("/sub_issues?")) return "[]";
      return JSON.stringify({ id: 4242 });
    }
    return "";
  };
  const created = await createIssuesFromDraft(state, { runGh });
  assert.equal(created.hierarchy.conflicts, 1);
  assert.match(state.notes, /padre en conflicto/);
  assert.equal(
    created.map((i) => i.title).includes("Task"),
    true,
    "la fase continúa pese al conflicto",
  );
});
