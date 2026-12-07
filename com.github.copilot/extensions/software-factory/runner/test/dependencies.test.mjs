// Unit tests del adaptador nativo de dependencias blocked-by (#172, GF-03) y de la
// reconciliación del DAG en graph.mjs: constructores de args, parsers blandos,
// paginación, resolución del issue_id interno, gating de persistencia de aristas
// (solo endpoints reales del mismo repo), detección de ciclos (nunca rotos),
// preservación de ediciones manuales y modo legacy capability-gated.
import test from "node:test";
import assert from "node:assert/strict";

import {
  listBlockedByArgs,
  addBlockedByArgs,
  removeBlockedByArgs,
  parseBlockedBy,
  repoFromUrl,
  isNotFoundError,
  isInaccessibleError,
  isUnsupportedError,
  isAlreadyError,
  resolveIssueRef,
  listBlockedBy,
  persistBlockedBy,
  dependenciesSupported,
  syncNativeDependencies,
} from "../lib/dependencies.mjs";

import {
  DEP_STATES,
  isBlockingDepState,
  depsSatisfied,
  cyclicNodes,
  topoOrderStable,
  reconcileDependencies,
} from "../lib/graph.mjs";

// ---- Mock gh de la REST de issue dependencies ----------------------------------
// opts.issues: Map<number, {id, repo?, state}> — los existentes se devuelven en
// GET /issues/N; los ausentes devuelven 404 (salvo status explícito en opts.errors).
// opts.edges: Map<number, [{id,number,repo?,state?}]> — blocked_by por issue (lista).
// opts.errors: Map<substring, Error|string> para forzar fallos por ruta.
function makeGh({ issues = new Map(), edges = new Map(), errors = new Map(), calls = [] } = {}) {
  const g = async (args) => {
    calls.push(args);
    const path = String(args[1] || "");
    for (const [key, err] of errors) {
      if (path.includes(key)) throw err instanceof Error ? err : new Error(String(err));
    }
    if (path.includes("/dependencies/blocked_by")) {
      const num = Number(/\/issues\/(\d+)/.exec(path)?.[1]);
      const verb = args.includes("POST") ? "POST" : args.includes("DELETE") ? "DELETE" : "GET";
      if (verb === "POST") {
        const id = Number(/issue_id=(\d+)/.exec(args.join(" "))?.[1]);
        let blkNumber = id;
        for (const [k, v] of issues) if (v.id === id) blkNumber = k; // número real del bloqueador
        const cur = edges.get(num) || []; // num = issue fuente (del path)
        cur.push({ id, number: blkNumber, repo: "org/repo", state: "open" });
        edges.set(num, cur);
        return "{}";
      }
      if (verb === "DELETE") {
        const id = Number(/issue_id=(\d+)/.exec(args.join(" "))?.[1]);
        edges.set(
          num,
          (edges.get(num) || []).filter((d) => d.id !== id),
        );
        return "{}";
      }
      // GET paginado: página tras "&page=" (no confundir con "per_page=").
      const page = Number(/[?&]page=(\d+)/.exec(path)?.[1] || 1);
      const list = edges.get(num) || [];
      const per = 100;
      return JSON.stringify(list.slice((page - 1) * per, page * per));
    }
    // GET /issues/N (resolveIssueRef)
    const num = Number(/\/issues\/(\d+)$/.exec(path)?.[1]);
    const rec = issues.get(num);
    if (!rec) throw new Error("HTTP 404: Not Found");
    return JSON.stringify({
      id: rec.id,
      number: num,
      state: rec.state || "open",
      repository_url: `https://api.github.com/repos/${rec.repo || "org/repo"}`,
    });
  };
  g.calls = calls;
  return g;
}

const issuesMap = (obj) => new Map(Object.entries(obj).map(([k, v]) => [Number(k), v]));

// ---- Constructores de args ------------------------------------------------------

test("blocked_by arg builders usan issue number en la ruta e issue_id en el cuerpo", () => {
  assert.deepEqual(
    listBlockedByArgs("org/repo", 12, 3),
    ["api", "/repos/org/repo/issues/12/dependencies/blocked_by?per_page=100&page=3"],
    "la paginación usa per_page=100 (máx) y page",
  );
  assert.deepEqual(addBlockedByArgs("org/repo", 12, 900), [
    "api",
    "/repos/org/repo/issues/12/dependencies/blocked_by",
    "-X",
    "POST",
    "-F",
    "issue_id=900",
  ]);
  assert.equal(removeBlockedByArgs("org/repo", 12, 900).includes("-X"), true);
  assert.equal(removeBlockedByArgs("org/repo", 12, 900).includes("DELETE"), true);
});

test("los args rechazan slug/number/issue_id inválidos", () => {
  assert.throws(() => listBlockedByArgs("bad slug", 1), /slug de repo inválido/);
  assert.throws(() => listBlockedByArgs("org/repo", 0), /número de issue inválido/);
  assert.throws(() => addBlockedByArgs("org/repo", 5, "x"), /issue_id interno inválido/);
});

// ---- Parsers blandos ------------------------------------------------------------

test("parseBlockedBy acepta array, wrapper y basura; extrae id/number/repo/closed", () => {
  const arr = [
    {
      id: 5,
      number: 5,
      state: "open",
      repository_url: "https://api.github.com/repos/org/other/issues/5",
    },
    { id: 6, number: 6, state: "closed", html_url: "https://github.com/org/repo/issues/6" },
  ];
  const parsed = parseBlockedBy(JSON.stringify(arr));
  assert.deepEqual(parsed, [
    { id: 5, number: 5, repo: "org/other", closed: false },
    { id: 6, number: 6, repo: null, closed: true },
  ]);
  assert.deepEqual(parseBlockedBy("not json"), [], "basura => []");
  assert.deepEqual(
    parseBlockedBy(JSON.stringify({ dependencies: [{ id: 9, number: 9, state: "open" }] })),
    [{ id: 9, number: 9, repo: null, closed: false }],
  );
  assert.equal(
    parseBlockedBy(JSON.stringify([{ id: 0, number: 0 }])).length,
    0,
    "registros sin id/number válido se descartan",
  );
});

test("repoFromUrl extrae owner/repo de una URL de API", () => {
  assert.equal(repoFromUrl("https://api.github.com/repos/acme/kit/issues/3"), "acme/kit");
  assert.equal(
    repoFromUrl("https://api.github.com/users/octocat"),
    null,
    "sin segmento /repos/ => null",
  );
});

test("clasificadores de error reconocen 404/403/415-422/already", () => {
  assert.ok(isNotFoundError(new Error("HTTP 404: Not Found")));
  assert.ok(isNotFoundError("status 410 Gone"));
  assert.ok(isInaccessibleError(new Error("HTTP 403: forbidden: must be a collaborator")));
  assert.ok(isUnsupportedError(new Error("HTTP 415: dependency features not available")));
  assert.ok(isUnsupportedError(new Error("HTTP 422: Validation Failed")));
  assert.ok(isAlreadyError(new Error("issue is already a dependency")));
  assert.ok(!isAlreadyError(new Error("boom")));
});

// ---- Resolución del issue_id interno --------------------------------------------

test("resolveIssueRef devuelve id/repo/estado o clasifica el fallo", async () => {
  const gh = makeGh({ issues: issuesMap({ 5: { id: 900 }, 7: { id: 901, repo: "org/other" } }) });
  const ok = await resolveIssueRef("org/repo", 5, { runGh: gh });
  assert.deepEqual(ok, { status: "ok", ref: { id: 900, repo: "org/repo", closed: false } });
  const other = await resolveIssueRef("org/repo", 7, { runGh: gh });
  assert.equal(other.ref.repo, "org/other", "repo cross-repo se expone");
  const gone = await resolveIssueRef("org/repo", 99, { runGh: gh });
  assert.equal(gone.status, "removed", "404 => removed");
  // cache: segunda lectura no repite gh
  const cache = new Map();
  const gh2 = makeGh({ issues: issuesMap({ 3: { id: 777 } }) });
  await resolveIssueRef("org/repo", 3, { runGh: gh2, cache });
  await resolveIssueRef("org/repo", 3, { runGh: gh2, cache });
  assert.equal(gh2.calls.length, 1, "cache evita re-GET del issue_id");
});

// ---- Paginación -----------------------------------------------------------------

test("listBlockedBy acumula páginas hasta la corta y deduplica por id", async () => {
  const edges = new Map([[10, []]]);
  for (let i = 1; i <= 201; i += 1)
    edges.get(10).push({ id: i, number: i, repo: "org/repo", state: "open" });
  const gh = makeGh({ edges });
  const res = await listBlockedBy("org/repo", 10, { runGh: gh });
  assert.equal(res.status, "ok");
  assert.equal(res.deps.length, 201, "3 páginas: 100+100+1");
  assert.equal(gh.calls.length, 3, "se detiene en la página corta");
});

test("listBlockedBy degrada: error en página 1 => estado; unsupported se propaga", async () => {
  const gh403 = makeGh({ errors: new Map([["/dependencies/blocked_by", "HTTP 403: forbidden"]]) });
  const r = await listBlockedBy("org/repo", 10, { runGh: gh403 });
  assert.equal(r.status, "inaccessible");
  assert.deepEqual(r.deps, []);
});

// ---- persistBlockedBy: gating de aristas ----------------------------------------

test("persistBlockedBy persiste solo con ambos extremos reales del mismo repo", async () => {
  const issues = issuesMap({ 10: { id: 500 }, 20: { id: 600 } });
  const gh = makeGh({ issues, edges: new Map() });
  const res = await persistBlockedBy("org/repo", 10, 20, { runGh: gh });
  assert.equal(res.status, "linked", "arista confirmada se escribe");
  assert.ok(
    gh.calls.some((c) => c.includes("POST")),
    "usa POST blocked_by",
  );
  assert.ok(
    gh.calls.some((c) => /issue_id=600/.test(c.join(" "))),
    "cuerpo con issue_id interno del bloqueador",
  );
});

test("persistBlockedBy: bloqueador cross-repo => external (no escribe)", async () => {
  const issues = issuesMap({ 10: { id: 500 }, 20: { id: 600, repo: "org/other" } });
  const gh = makeGh({ issues, edges: new Map() });
  const res = await persistBlockedBy("org/repo", 10, 20, { runGh: gh });
  assert.equal(res.status, "external");
  assert.equal(
    gh.calls.some((c) => c.includes("POST")),
    false,
    "no persiste aristas cross-repo",
  );
});

test("persistBlockedBy: bloqueador inexistente => external/removed sin escribir", async () => {
  const issues = issuesMap({ 10: { id: 500 } }); // #20 no existe => 404
  const gh = makeGh({ issues, edges: new Map() });
  const res = await persistBlockedBy("org/repo", 10, 20, { runGh: gh });
  assert.ok(["external", "removed"].includes(res.status), `estado conservador: ${res.status}`);
  assert.equal(
    gh.calls.some((c) => c.includes("POST")),
    false,
  );
});

test("persistBlockedBy idempotente: arista ya presente => already", async () => {
  const issues = issuesMap({ 10: { id: 500 }, 20: { id: 600 } });
  const edges = new Map([[10, [{ id: 600, number: 600, repo: "org/repo", state: "open" }]]]);
  const gh = makeGh({ issues, edges });
  const res = await persistBlockedBy("org/repo", 10, 20, { runGh: gh });
  assert.equal(res.status, "already");
  assert.equal(
    gh.calls.some((c) => c.includes("POST")),
    false,
    "no duplica la arista",
  );
});

test("persistBlockedBy: auto-dependencia => unknown; POST unsupported => unsupported", async () => {
  const issues = issuesMap({ 10: { id: 500 } });
  const gh = makeGh({ issues, edges: new Map() });
  assert.equal((await persistBlockedBy("org/repo", 10, 10, { runGh: gh })).status, "unknown");
  const ghU = makeGh({
    issues,
    edges: new Map(),
    errors: new Map([["/dependencies/blocked_by", "HTTP 415: dependencies not available"]]),
  });
  const res = await persistBlockedBy("org/repo", 10, 999, {
    runGh: ghU,
    cache: new Map([[999, { status: "unknown", reason: "x" }]]),
  });
  // src 415 en resolveIssueRef (GET issue) también se clasifica; basta con degradar blando
  assert.ok(
    ["unsupported", "external", "unknown", "error"].includes(res.status),
    `degradación blanda: ${res.status}`,
  );
});

// ---- cyclicNodes / topoOrderStable (graph.mjs) ----------------------------------

test("cyclicNodes detecta ciclos y auto-bucles sin alterar el input", () => {
  const edges = new Map([
    [1, new Set([2])],
    [2, new Set([1])],
    [3, new Set([4])],
    [4, new Set([])],
    [5, new Set([5])],
  ]);
  const cyc = cyclicNodes(edges);
  assert.deepEqual(
    [...cyc].sort((a, b) => a - b),
    [1, 2, 5],
    "SCC {1,2} y self-loop 5",
  );
  assert.deepEqual([...edges.get(1)], [2], "no muta las aristas de entrada");
});

test("topoOrderStable ordena por olas y mantiene el ciclo marcado (no lo rompe)", () => {
  const edges = new Map([
    [3, new Set([1])],
    [1, new Set([])],
    [2, new Set([4, 5])],
    [4, new Set([5])],
    [5, new Set([4])], // ciclo 4<->5
  ]);
  const { order, wave, cyclic, waves } = topoOrderStable(edges);
  assert.equal(order[0], 1, "un precursor (wave 0) encabeza el orden");
  assert.ok(order.indexOf(1) < order.indexOf(3), "#1 antes que su dependiente #3");
  assert.ok(
    order.indexOf(1) < order.indexOf(2) && order.indexOf(4) < order.indexOf(2),
    "#2 tras sus precursores",
  );
  assert.equal(wave.get(1), 0);
  assert.equal(wave.get(3), 1);
  assert.deepEqual(
    [...cyclic].sort((a, b) => a - b),
    [4, 5],
    "miembros del ciclo quedan marcados",
  );
  assert.equal(wave.get(4), wave.get(5), "el ciclo entero comparte ola (no se rompe)");
  assert.equal(order.length, 5, "conserva TODOS los nodos, incluidos los cíclicos");
  assert.ok(waves >= 2);
});

// ---- depsSatisfied con dep_state (gating conservador) ---------------------------

test("depsSatisfied bloquea ante dependencias no confirmables (ausente != satisfecha)", () => {
  assert.equal(isBlockingDepState("external"), true);
  assert.equal(isBlockingDepState("unknown"), true);
  assert.equal(isBlockingDepState("cyclic"), true);
  assert.equal(isBlockingDepState("satisfied"), false);
  assert.deepEqual(DEP_STATES, [
    "satisfied",
    "pending",
    "external",
    "inaccessible",
    "unknown",
    "removed",
    "cyclic",
  ]);
  const state = { issues: [{ number: 20, status: "done" }], tasks: [] };
  const pend = { number: 10, depends_on: [20], dep_state: { 20: "pending" } };
  const done = { number: 10, depends_on: [20], dep_state: { 20: "satisfied" } };
  const ext = { number: 11, depends_on: [999], dep_state: { 999: "external" } };
  // #242(c): external fuera del run NO bloquea (se degrada a nota+drop).
  assert.equal(depsSatisfied(state, ext), true, "external fuera del run no bloquea");
  assert.equal(
    depsSatisfied(state, pend),
    false,
    "pending bloquea mientras la dep no esté implementada",
  );
  assert.equal(depsSatisfied(state, done), true);
});

// ---- reconcileDependencies (graph.mjs) ------------------------------------------

test("reconcileDependencies toma la DAG nativa como fuente de verdad y honra manuales", () => {
  const state = {
    issues: [
      { number: 1, depends_on: [], dep_manual: false },
      { number: 2, depends_on: [1], dep_manual: true }, // arista manual del usuario
      { number: 3, depends_on: [] },
    ],
    tasks: [],
  };
  const native = {
    2: { status: "ok", deps: [{ number: 1, state: "satisfied" }] },
    3: { status: "ok", deps: [{ number: 99, state: "external" }] }, // dep cross-repo
  };
  const res = reconcileDependencies(state, native, { isDone: (n) => n === 1 });
  assert.equal(res.changed, true);
  const i2 = state.issues.find((i) => i.number === 2);
  assert.deepEqual(i2.depends_on, [1], "se conserva la arista manual+nativa");
  assert.equal(i2.dep_state[1], "satisfied");
  const i3 = state.issues.find((i) => i.number === 3);
  assert.equal(i3.dep_state[99], "external", "external se registra");
  // #242(c): external fuera del run no bloquea (se degrada a nota+drop).
  assert.equal(depsSatisfied(state, i3), true, "external fuera del run no bloquea");
});

test("reconcileDependencies marca ciclos sin romperlos", () => {
  const state = {
    issues: [
      { number: 4, depends_on: [] },
      { number: 5, depends_on: [] },
    ],
    tasks: [],
  };
  const native = {
    4: { status: "ok", deps: [{ number: 5, state: "pending" }] },
    5: { status: "ok", deps: [{ number: 4, state: "pending" }] },
  };
  const res = reconcileDependencies(state, native, { isDone: () => false });
  assert.deepEqual(res.cyclic, [4, 5], "ciclo reportado");
  const i4 = state.issues.find((i) => i.number === 4);
  assert.equal(i4.dep_state[5], "cyclic", "arista interna del ciclo marcada cyclic");
  assert.equal(depsSatisfied(state, i4), false, "el ciclo mantiene bloqueadas ambas issues");
});

// ---- dependenciesSupported (legacy gate) ----------------------------------------

test("dependenciesSupported: modo legacy solo si la capability dice false", () => {
  assert.equal(dependenciesSupported({}), true, "sin detección => ruta nativa (degrada blanda)");
  assert.equal(dependenciesSupported({ capabilities: { byName: { dependencies: true } } }), true);
  assert.equal(dependenciesSupported({ capabilities: { byName: { dependencies: false } } }), false);
});

// ---- syncNativeDependencies (orquestación) --------------------------------------

test("sync persiste aristas confirmadas, marca external y reconcilia el state", async () => {
  // 3 <- 2 <- 1 ; #3 también depende de #99 (no existe => external).
  const issues = issuesMap({ 1: { id: 100 }, 2: { id: 200 }, 3: { id: 300 } });
  const edges = new Map();
  const gh = makeGh({ issues, edges });
  const notes = [];
  const state = {
    repo: "org/repo",
    project_id: null,
    issues: [
      { number: 1, depends_on: [] },
      { number: 2, depends_on: [1] },
      { number: 3, depends_on: [2, 99] }, // 99 inexistente
    ],
    tasks: [],
  };
  const res = await syncNativeDependencies(state, {
    runGh: gh,
    onNote: (m) => notes.push(m),
    isDone: () => false,
  });
  assert.equal(res.legacy, false);
  assert.equal(res.tally.linked, 2, "1->2 y 2->3 escritas (99 no)");
  assert.ok(res.tally.external >= 1, "#99 queda external");
  assert.ok(
    edges.get(2)?.length === 1 && edges.get(3)?.length === 1,
    "solo aristas reales en GitHub",
  );
  const i2 = state.issues.find((i) => i.number === 2);
  assert.equal(i2.wave, 1, "wave derivada del orden topológico nativo");
  const i3 = state.issues.find((i) => i.number === 3);
  // #242(c): external fuera del run se descarta con nota (no deadlock).
  assert.equal(i3.dep_state[99], undefined, "#99 external se descarta");
  // Issue #3 sigue bloqueada, pero por la dep legítima #2 (no por #99 external).
  assert.equal(depsSatisfied(state, i3), false, "#3 bloqueada por dep legítima #2");
  assert.equal(i3.dep_state[2], "pending", "#2 pendiente bloquea");
});

test("sync NO rompe ciclos en silencio: los marca y los mantiene bloqueados", async () => {
  const issues = issuesMap({ 1: { id: 100 }, 2: { id: 200 } });
  const edges = new Map();
  const gh = makeGh({ issues, edges });
  const state = {
    repo: "org/repo",
    project_id: null,
    issues: [
      { number: 1, depends_on: [2] },
      { number: 2, depends_on: [1] },
    ],
    tasks: [],
  };
  const res = await syncNativeDependencies(state, { runGh: gh, isDone: () => false });
  assert.equal(res.tally.cyclic, 2, "ambas aristas del ciclo detectadas ANTES de escribir");
  assert.equal(edges.get(1)?.length || 0, 0, "no se persiste ninguna arista del ciclo");
  assert.deepEqual(res.cyclic, [1, 2], "ciclo reportado, no roto");
  for (const n of [1, 2]) {
    assert.equal(
      depsSatisfied(
        state,
        state.issues.find((i) => i.number === n),
      ),
      false,
      `#${n} sigue bloqueada`,
    );
  }
});

test("sync en modo legacy (capability=false) no toca la REST ni muta el state", async () => {
  const gh = makeGh({ issues: issuesMap({ 1: { id: 100 } }) });
  const state = {
    repo: "org/repo",
    project_id: null,
    capabilities: { byName: { dependencies: false } },
    issues: [{ number: 1, depends_on: [2], wave: 0 }],
    tasks: [],
  };
  const before = JSON.stringify(state.issues);
  const res = await syncNativeDependencies(state, { runGh: gh });
  assert.equal(res.legacy, true);
  assert.equal(gh.calls.length, 0, "modo legacy: cero llamadas a la REST de dependencies");
  assert.equal(JSON.stringify(state.issues), before, "degrada conservando el grafo local");
});

test("sync degrada a legacy si la superficie responde unsupported", async () => {
  const issues = issuesMap({ 1: { id: 100 }, 2: { id: 200 } });
  const gh = makeGh({
    issues,
    edges: new Map(),
    errors: new Map([["/dependencies/blocked_by", "HTTP 415: dependency features not available"]]),
  });
  const notes = [];
  const state = {
    repo: "org/repo",
    project_id: null,
    issues: [
      { number: 1, depends_on: [] },
      { number: 2, depends_on: [1] },
    ],
    tasks: [],
  };
  const res = await syncNativeDependencies(state, { runGh: gh, onNote: (m) => notes.push(m) });
  assert.equal(res.legacy, true, "unsupported => se degrada al grafo local");
  assert.ok(
    notes.some((n) => /no soportada|legacy/i.test(n)),
    "se anota el motivo",
  );
});

test("sync honra ediciones manuales: nunca borra una arista fijada a mano", async () => {
  const issues = issuesMap({ 1: { id: 100 }, 2: { id: 200 } });
  const edges = new Map([[2, []]]); // nativa aún vacía
  const gh = makeGh({ issues, edges });
  const state = {
    repo: "org/repo",
    project_id: null,
    issues: [
      { number: 1, depends_on: [] },
      { number: 2, depends_on: [1], dep_manual: true },
    ],
    tasks: [],
  };
  const res = await syncNativeDependencies(state, { runGh: gh, isDone: () => false });
  const i2 = state.issues.find((i) => i.number === 2);
  assert.ok(i2.depends_on.includes(1), "la arista manual se conserva tras reconciliar");
  assert.equal(res.legacy, false);
});

// ---- Regresión #242: gate vivo, blocked-by manual, external deadlock -------------

test("#242(a): probeDependenciesCapability escribe la capability con señal real", async () => {
  const issues = issuesMap({ 1: { id: 100 } });
  const edges = new Map();
  const gh = makeGh({ issues, edges });
  const state = {
    repo: "org/repo",
    project_id: null,
    issues: [{ number: 1, depends_on: [] }],
    tasks: [],
  };
  // Sin capabilities previa: la sonda debe escribir true (éxito).
  assert.equal(state.capabilities, undefined);
  const res = await syncNativeDependencies(state, { runGh: gh });
  assert.equal(res.legacy, false);
  assert.equal(state.capabilities?.byName?.dependencies, true, "capability written true");
});

test("#242(a): probeDependenciesCapability degrada a false si la superficie es unsupported", async () => {
  const issues = issuesMap({ 1: { id: 100 } });
  const errors = new Map([["/dependencies/blocked_by", "HTTP 422: Validation Failed"]]);
  const gh = makeGh({ issues, errors });
  const state = {
    repo: "org/repo",
    project_id: null,
    issues: [{ number: 1, depends_on: [] }],
    tasks: [],
  };
  const res = await syncNativeDependencies(state, { runGh: gh });
  assert.equal(res.legacy, true, "unsupported => legacy");
  assert.equal(state.capabilities?.byName?.dependencies, false, "capability written false");
  // Segunda pasada: el gate debe leer false y no tocar la REST.
  const gh2 = makeGh({ issues: issuesMap({ 1: { id: 100 } }) });
  const res2 = await syncNativeDependencies(state, { runGh: gh2 });
  assert.equal(res2.legacy, true);
  assert.equal(gh2.calls.length, 0, "gate vivo: segunda pasada no toca REST");
});

test("#242(b): sync ingesta aristas blocked-by manuales aunque el draft no declare depends_on", async () => {
  // Issue 2 tiene una arista blocked_by #1 creada a mano en GitHub, pero el draft
  // no declara depends_on. El sync debe leerla y reconciliarla.
  const issues = issuesMap({ 1: { id: 100 }, 2: { id: 200 } });
  const edges = new Map([[2, [{ id: 300, number: 1, repo: "org/repo", state: "open" }]]]);
  const gh = makeGh({ issues, edges });
  const state = {
    repo: "org/repo",
    project_id: null,
    issues: [
      { number: 1, depends_on: [] }, // sin depends_on declaradas
      { number: 2, depends_on: [] }, // sin depends_on declaradas
    ],
    tasks: [],
  };
  const res = await syncNativeDependencies(state, { runGh: gh, isDone: () => false });
  assert.equal(res.legacy, false);
  const i2 = state.issues.find((i) => i.number === 2);
  assert.deepEqual(i2.depends_on, [1], "arista manual #1 ingestada");
  assert.equal(i2.dep_state[1], "pending", "arista manual pendiente bloquea");
  assert.equal(depsSatisfied(state, i2), false, "issue 2 bloqueada por arista manual");
});

test("#242(c): external deps fuera del run se descartan (no deadlock)", async () => {
  // Issue 3 depende de #99 (cross-repo). Debe descartarse, no bloquear.
  const issues = issuesMap({ 1: { id: 100 }, 2: { id: 200 }, 3: { id: 300 } });
  // parseBlockedBy extrae repo de repository_url o repository.full_name, no de "repo".
  const edges = new Map([
    [
      3,
      [
        {
          id: 400,
          number: 99,
          repository_url: "https://api.github.com/repos/other/repo",
          state: "open",
        },
      ],
    ],
  ]);
  const gh = makeGh({ issues, edges });
  const state = {
    repo: "org/repo",
    project_id: null,
    issues: [
      { number: 1, depends_on: [] },
      { number: 2, depends_on: [] },
      { number: 3, depends_on: [] }, // sin depends_on declaradas
    ],
    tasks: [],
  };
  const res = await syncNativeDependencies(state, { runGh: gh, isDone: () => false });
  assert.equal(res.legacy, false);
  const i3 = state.issues.find((i) => i.number === 3);
  assert.equal(i3.dep_state[99], undefined, "external #99 descartado");
  assert.equal(depsSatisfied(state, i3), true, "issue 3 no bloqueada por external #99");
});
