// Regresiones de UI/app: ui.mjs con un DOM mínimo, app.mjs con fetch/EventSource
// simulados y extension.mjs/index.html por validación textual (sin SDK).
// Mutation-check documentado: sustituir textContent por innerHTML en ui.mjs, quitar
// la comprobación https: de issueHref, o cambiar la clave "repo" de createInitPayload
// debe hacer fallar estos tests.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  createInitPayload,
  deriveBoard,
  graphLayout,
  colsForWidth,
  renderGithub,
  renderState,
  roundLabel,
  routeWithRepo,
} from "../../ui.mjs";
import { PHASES as CANONICAL_PHASES } from "../../runner/lib/state.mjs";
import * as CANONICAL_GRAPH from "../lib/graph.mjs";

const extDir = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (name) => readFileSync(join(extDir, name), "utf8");

class El {
  constructor(tag) {
    this.tag = tag;
    this.children = [];
    this.className = "";
    this._text = "";
    this.innerHTMLSet = false;
    const cls = new Set();
    this.classList = {
      add: (c) => cls.add(c),
      remove: (c) => cls.delete(c),
      toggle: (c, on) => (on ? cls.add(c) : cls.delete(c)),
      contains: (c) => cls.has(c),
    };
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
  };
}
const walk = (el, out = []) => {
  out.push(el);
  el.children.forEach((c) => walk(c, out));
  return out;
};

test("createInitPayload usa claves del contrato init (repo = owner/repo de GitHub)", () => {
  assert.deepEqual(
    createInitPayload({ repo: "o/r", project: "5", projectOwner: "me", rounds: 2 }),
    { repo: "o/r", project: "5", project_owner: "me", rounds: 2 },
  );
});

test("#88: createInitPayload añade force solo cuando está marcado", () => {
  assert.deepEqual(
    createInitPayload({ repo: "o/r", project: "5", projectOwner: "me", rounds: 2, force: true }),
    { repo: "o/r", project: "5", project_owner: "me", rounds: 2, force: true },
  );
  assert.deepEqual(
    createInitPayload({ repo: "o/r", project: "5", projectOwner: "me", rounds: 2, force: false }),
    { repo: "o/r", project: "5", project_owner: "me", rounds: 2 },
  );
  assert.equal(
    "force" in createInitPayload({ repo: "o/r", project: "", projectOwner: "", rounds: 3 }),
    false,
  );
});

test("routeWithRepo codifica el repo y omite query vacía", () => {
  assert.equal(routeWithRepo("/state", ""), "/state");
  assert.equal(
    routeWithRepo("/state", "C:\\a b&c"),
    `/state?repo=${encodeURIComponent("C:\\a b&c")}`,
  );
});

test("renderState: estado nulo muestra estados degradados", () => {
  const doc = fakeDoc();
  renderState(null, doc);
  assert.equal(doc.els.status.textContent, "sin estado");
  assert.equal(doc.els.round.textContent, "");
  assert.equal(doc.els.pipeline.children.length, 6);
  assert.match(doc.els.tasks.textContent, /sin tareas/);
  assert.equal(doc.els.issues.textContent, "Ninguna todavía.");
});

test("renderState: contenido no confiable como texto y solo enlaces https", () => {
  const doc = fakeDoc();
  const evil = "<img src=x onerror=alert(1)>";
  renderState(
    {
      status: "running",
      phase: "implement",
      round: 1,
      max_rounds: 3,
      tasks: [{ id: "t1", phase: "implement", status: "bogus", title: evil }],
      issues: [
        { number: 1, title: evil, url: "https://github.com/o/r/issues/1" },
        { number: 2, title: "js", url: "javascript:alert(1)" },
        { number: 3, title: "http", url: "http://x.test/" },
        { number: 4, title: "bad", url: "no es url" },
      ],
    },
    doc,
  );
  const all = [...walk(doc.els.tasks), ...walk(doc.els.issues), ...walk(doc.els.pipeline)];
  assert.ok(all.every((e) => !e.innerHTMLSet));
  assert.ok(doc.els.tasks.textContent.includes(evil));
  assert.equal(doc.els.round.textContent, "round 1 / 3");
  const dot = walk(doc.els.tasks).find((e) => e.className.startsWith("dot"));
  assert.equal(dot.className, "dot pending");
  const rows = doc.els.issues.children;
  assert.equal(rows[0].children[0].tag, "a");
  assert.equal(rows[0].children[0].href, "https://github.com/o/r/issues/1");
  assert.equal(rows[0].children[0].rel, "noopener noreferrer");
  for (const row of rows.slice(1)) {
    assert.equal(row.children[0].tag, "span");
    assert.equal(row.children[0].href, undefined);
  }
  assert.ok(doc.els.issues.textContent.includes(evil));
});

test("renderState: marca fase activa y fases completadas", () => {
  const doc = fakeDoc();
  renderState(
    { status: "running", phase: "grill", tasks: [{ phase: "plan", status: "done" }] },
    doc,
  );
  const cls = doc.els.pipeline.children.map((c) => c.className);
  assert.deepEqual(
    cls.map((c) => c.includes("donep")),
    [true, true, false, false, false, false],
  );
  assert.ok(cls[2].includes("active"));
  assert.equal(doc.els.pipeline.children[1].children[1].textContent, "1/1 tareas");
});

async function runApp({
  search = "",
  token = "tok",
  state = { status: "running", phase: "plan" },
  fetchImpl,
} = {}) {
  const els = {};
  const docHandlers = {};
  const mk = (id) =>
    (els[id] ||= Object.assign(new El("div"), {
      value: "",
      onclick: null,
      scrollTop: 0,
      scrollHeight: 7,
    }));
  for (const id of [
    "status",
    "round",
    "pipeline",
    "tasks",
    "issues",
    "log",
    "play",
    "pause",
    "initBtn",
    "ghrepo",
    "project",
    "projectOwner",
    "rounds",
  ])
    mk(id);
  const calls = [];
  const sources = [];
  class FakeES {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      sources.push(this);
    }
  }
  const g = {
    document: {
      getElementById: (id) => mk(id),
      createElement: (t) => new El(t),
      querySelector: () => (token === null ? null : { content: token }),
      addEventListener: (type, fn) => {
        docHandlers[type] = fn;
      },
    },
    location: { search },
    EventSource: FakeES,
    fetch: async (url, opts) => {
      calls.push({ url, opts });
      if (fetchImpl) return fetchImpl(url, opts);
      return {
        ok: true,
        json: async () =>
          url === "/token"
            ? { token }
            : url === "/events-ticket"
              ? { ticket: "tic", expires_in: 900 }
              : url.startsWith("/action")
                ? { status: "ok" }
                : state,
      };
    },
  };
  for (const k of Object.keys(g))
    Object.defineProperty(globalThis, k, { value: g[k], configurable: true, writable: true });
  const uiUrl = pathToFileURL(join(extDir, "ui.mjs")).href;
  const src = read("app.mjs").replace('"/ui.mjs"', JSON.stringify(uiUrl)) + `\n//${Math.random()}`;
  await import(`data:text/javascript,${encodeURIComponent(src)}`);
  return { els, calls, sources, docHandlers };
}

test("app.mjs: carga /state, renderiza y se suscribe a /events con repo", async () => {
  const { els, calls, sources } = await runApp({ search: "?repo=C%3A%5Cx" });
  // Tras la fusión el panel pide primero /token y envía x-sf-token en /state.
  assert.equal(calls[0].url, "/token");
  assert.equal(calls[1].url, "/state?repo=C%3A%5Cx");
  assert.equal(els.status.textContent, "running");
  // #381: el canvas autentica /events con un ticket emitido por POST /events-ticket;
  // el token de instancia ya no viaja en la query string.
  const ticketCall = calls.find((c) => c.url === "/events-ticket");
  assert.ok(ticketCall, "debe pedir un ticket en POST /events-ticket");
  assert.equal(ticketCall.opts.method, "POST");
  assert.equal(ticketCall.opts.headers["x-sf-token"], "tok");
  assert.equal(sources[0].url, "/events?repo=C%3A%5Cx&ticket=tic");
  assert.doesNotMatch(sources[0].url, /token=/);
  sources[0].onmessage({ data: JSON.stringify({ status: "paused", phase: "plan" }) });
  assert.equal(els.status.textContent, "paused");
  sources[0].onerror();
  assert.match(els.log.textContent, /conexión SSE perdida/);
});

test("app.mjs: #381 ticket caído programa reconexión y CLOSED pide ticket nuevo", async () => {
  let ticketAttempts = 0;
  const timers = [];
  const realSetTimeout = globalThis.setTimeout;
  // Captura los timers de reconexión (3000 ms reales) sin esperar reloj.
  globalThis.setTimeout = (fn, ms) => {
    timers.push({ fn, ms });
    return timers.length;
  };
  try {
    const { els, sources } = await runApp({
      search: "?repo=C%3A%5Cx",
      fetchImpl: async (url) => {
        if (url === "/events-ticket") {
          ticketAttempts++;
          if (ticketAttempts === 1) return { ok: false, status: 500 };
          return {
            ok: true,
            json: async () => ({ ticket: `t${ticketAttempts}`, expires_in: 900 }),
          };
        }
        if (url.startsWith("/action")) return { ok: true, json: async () => ({ status: "ok" }) };
        if (url === "/token") return { ok: true, json: async () => ({ token: "tok" }) };
        return { ok: true, json: async () => ({ status: "running", phase: "plan" }) };
      },
    });
    // Primer arranque: el ticket falla → sin EventSource y reconexión programada.
    assert.equal(ticketAttempts, 1);
    assert.equal(sources.length, 0);
    const reconnects = timers.filter((t) => t.ms === 3000);
    assert.equal(reconnects.length, 1);
    assert.match(els.log.textContent, /no se pudo emitir el ticket/);
    // El timer relanza loadRepo: segundo ticket emitido y EventSource creado.
    await reconnects[0].fn();
    assert.equal(ticketAttempts, 2);
    assert.equal(sources.length, 1);
    assert.equal(sources[0].url, "/events?repo=C%3A%5Cx&ticket=t2");
    assert.equal(sources[0].readyState, 0);
    // readyState != 2: EventSource reintenta solo; no se duplica la reconexión.
    sources[0].onerror();
    assert.equal(timers.filter((t) => t.ms === 3000).length, 1);
    // CLOSED (2) tras ticket expirado: onerror programa reconexión con ticket nuevo.
    sources[0].readyState = 2;
    sources[0].onerror();
    const reconnects2 = timers.filter((t) => t.ms === 3000);
    assert.equal(reconnects2.length, 2);
    await reconnects2[1].fn();
    assert.equal(ticketAttempts, 3);
    assert.equal(sources.length, 2);
    assert.equal(sources[1].url, "/events?repo=C%3A%5Cx&ticket=t3");
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
});

// #392: el runner regenera el actionToken en cada arranque; el token del canvas
// queda obsoleto y las rutas autenticadas responden 401. Server simulado que
// devuelve 401 la primera vez y token nuevo tras re-fetch de /token.
test("app.mjs: #392 401 en /state → re-fetch /token → reintento con token nuevo (recuperación sin recarga)", async () => {
  let tokenRequests = 0;
  const stateTokens = [];
  const { els, calls, sources } = await runApp({
    search: "?repo=C%3A%5Cx",
    fetchImpl: async (url, opts) => {
      if (url === "/token") {
        tokenRequests++;
        return { ok: true, json: async () => ({ token: `tok${tokenRequests}` }) };
      }
      if (url.startsWith("/state")) {
        stateTokens.push(opts.headers["x-sf-token"]);
        if (stateTokens.length === 1)
          return {
            ok: false,
            status: 401,
            json: async () => ({ error: "sf_csrf_token_invalido" }),
          };
        return { ok: true, json: async () => ({ status: "running", phase: "plan" }) };
      }
      if (url === "/events-ticket")
        return { ok: true, json: async () => ({ ticket: "tic", expires_in: 900 }) };
      return { ok: true, json: async () => ({ status: "ok" }) };
    },
  });
  // Boot pide tok1; /state con tok1 obtiene 401; authFetch pide tok2 y reintenta una vez.
  assert.equal(tokenRequests, 2);
  assert.deepEqual(stateTokens, ["tok1", "tok2"]);
  assert.equal(els.status.textContent, "running");
  assert.match(els.log.textContent, /token obsoleto/);
  // Recuperación completa: ticket emitido con el token nuevo y EventSource recreado.
  const ticketCall = calls.find((c) => c.url === "/events-ticket");
  assert.equal(ticketCall.opts.headers["x-sf-token"], "tok2");
  assert.equal(sources.length, 1);
  assert.equal(sources[0].url, "/events?repo=C%3A%5Cx&ticket=tic");
});

test("app.mjs: #392 401 en /action → re-fetch /token → reintento exitoso", async () => {
  let tokenRequests = 0;
  const actionTokens = [];
  const { els, calls } = await runApp({
    fetchImpl: async (url, opts) => {
      if (url === "/token") {
        tokenRequests++;
        return { ok: true, json: async () => ({ token: `tok${tokenRequests}` }) };
      }
      if (url.startsWith("/action")) {
        actionTokens.push(opts.headers["x-sf-token"]);
        if (actionTokens.length === 1)
          return {
            ok: false,
            status: 401,
            json: async () => ({ error: "sf_csrf_token_invalido" }),
          };
        return { ok: true, json: async () => ({ status: "ok" }) };
      }
      if (url === "/events-ticket")
        return { ok: true, json: async () => ({ ticket: "tic", expires_in: 900 }) };
      return { ok: true, json: async () => ({ status: "running", phase: "plan" }) };
    },
  });
  await els.play.onclick();
  assert.deepEqual(actionTokens, ["tok1", "tok2"]);
  assert.equal(tokenRequests, 2);
  assert.equal(calls.filter((c) => c.url.startsWith("/action")).length, 2);
  assert.match(els.log.textContent, /✔ ok/);
  assert.equal(els.play.disabled, false);
});

test("app.mjs: #392 el reintento es acotado: 401 persistente no dispara bucles", async () => {
  let tokenRequests = 0;
  let stateAttempts = 0;
  const { els } = await runApp({
    fetchImpl: async (url, opts) => {
      if (url === "/token") {
        tokenRequests++;
        return { ok: true, json: async () => ({ token: `tok${tokenRequests}` }) };
      }
      if (url.startsWith("/state")) {
        stateAttempts++;
        return {
          ok: false,
          status: 401,
          json: async () => ({ error: "sf_csrf_token_invalido" }),
        };
      }
      return { ok: true, json: async () => ({ status: "ok" }) };
    },
  });
  // Un solo reintento por llamada: /state original + reintento, y /token re-pedido una vez.
  assert.equal(stateAttempts, 2);
  assert.equal(tokenRequests, 2);
  assert.match(els.log.textContent, /error: sf_csrf_token_invalido/);
});

test("app.mjs: status missing renderiza estado vacío", async () => {
  const { els } = await runApp({ state: { status: "missing" } });
  assert.equal(els.status.textContent, "sin estado");
});

test("app.mjs: acciones play/pause/init envían token y payload; errores se registran", async () => {
  const { els, calls } = await runApp();
  await els.play.onclick();
  const play = calls.find((c) => c.url === "/action");
  assert.equal(play.opts.method, "POST");
  assert.equal(play.opts.headers["x-sf-token"], "tok");
  assert.deepEqual(JSON.parse(play.opts.body), { actionName: "play", input: {} });
  assert.match(els.log.textContent, /✔ ok/);

  els.ghrepo.value = "o/r";
  els.project.value = "3";
  els.projectOwner.value = "me";
  els.rounds.value = "x";
  await els.initBtn.onclick();
  const init = JSON.parse(calls.at(-1).opts.body);
  assert.deepEqual(init, {
    actionName: "init",
    input: { repo: "o/r", project: "3", project_owner: "me", rounds: 3 },
  });

  await els.pause.onclick();
  assert.equal(JSON.parse(calls.at(-1).opts.body).actionName, "pause");
});

test("app.mjs: respuesta con error y fallo de fetch inicial se registran en el log", async () => {
  const bad = await runApp({
    fetchImpl: async (url) => ({
      json: async () =>
        url.startsWith("/action") ? { error: "sf_csrf_token_invalido" } : { status: "running" },
    }),
  });
  await bad.els.play.onclick();
  assert.match(bad.els.log.textContent, /⚠ sf_csrf_token_invalido/);

  const down = await runApp({
    fetchImpl: async () => {
      throw new Error("boom");
    },
  });
  assert.match(down.els.log.textContent, /error: boom/);
  assert.equal(down.sources.length, 0);
});

test("app.mjs: setRepo autodetecta owner/repo y Project (#82/#83)", async () => {
  const { els, calls } = await runApp({
    fetchImpl: async (url, opts) => {
      if (url.startsWith("/action")) {
        const body = JSON.parse(opts.body);
        if (body.actionName === "autofill") {
          return {
            json: async () => ({
              status: "autofill",
              github_repo: "o/r",
              projects: [{ number: 5, title: "Board", owner: "me" }],
            }),
          };
        }
        return { json: async () => ({ status: "ok" }) };
      }
      return { json: async () => ({ status: "running", phase: "plan" }) };
    },
  });
  els.repoInput = { value: "C:\\x" };
  await els.setRepo.onclick();
  assert.equal(els.ghrepo.value, "o/r");
  assert.equal(els.project.value, "5");
  assert.equal(els.projectOwner.value, "me");
  // Edición manual: no se pisa en siguientes «Usar repo».
  els.ghrepo.value = "manual/x";
  await els.setRepo.onclick();
  assert.equal(els.ghrepo.value, "manual/x");
  const autofills = calls.filter(
    (c) => c.url.startsWith("/action") && JSON.parse(c.opts.body).actionName === "autofill",
  );
  assert.equal(autofills.length, 1);
});

test("#130: cambiar de repo descarta lastGithub (no se heredan las columnas Done del repo anterior)", async () => {
  const stateWithIssues = {
    status: "running",
    phase: "plan",
    issues: [
      { number: 1, title: "Open" },
      { number: 2, title: "Closed" },
    ],
  };
  const { els, calls } = await runApp({
    fetchImpl: async (url, opts) => {
      if (url.startsWith("/action")) {
        const body = JSON.parse(opts.body);
        if (body.actionName === "github_status") {
          // Solo #1 sigue abierta en GitHub: #130 pinta #2 en Done vía closedNumbers.
          return {
            json: async () => ({
              status: "github_status",
              slug: "o/r",
              issues: [{ number: 1, title: "Open", url: "https://github.com/o/r/issues/1" }],
              pulls: [],
              note: "",
            }),
          };
        }
        return { json: async () => ({ status: "ok" }) };
      }
      return { json: async () => stateWithIssues };
    },
  });
  const doneText = () =>
    walk(els.board).find((e) => /col-done\b/.test(e.className))?.textContent || "";
  // Lectura de GitHub: #2 (no abierta) aparece en Done.
  await els.ghBtn.onclick();
  assert.match(doneText(), /#2 Closed/);
  // Al cambiar de carpeta, lastGithub se resetea: Done deja de arrastrar el repo anterior.
  els.repoInput.value = "C:\\otro";
  await els.setRepo.onclick();
  assert.doesNotMatch(doneText(), /#2/);
  assert.ok(calls.some((c) => c.url === "/state?repo=C%3A%5Cotro"));
});

test("extension.mjs: acciones, init_factory (github_repo vs repo-dir) y guardas", () => {
  const src = read("extension.mjs");
  for (const name of ["get_state", "play", "pause", "init_factory", "next_work"]) {
    assert.ok(src.includes(`name: "${name}"`), name);
  }
  assert.match(src, /applyAction\(repoDir, "init", \{\s*repo: input\?\.github_repo,/);
  assert.match(src, /const repoDir = repoFrom\(input\)/);
  assert.match(src, /const repoFrom = \(input\) => allowlist\.resolve\(input\?\.repo\)/);
  // Tras la fusión la lógica de acciones vive en service.mjs (extension.mjs es cliente fino).
  const svc = read(join("runner", "lib", "service.mjs"));
  assert.match(svc, /initRunnerArgs\(repoDir, input\)/);
  // #88: la rama init captura el exit 1 del runner y lo traduce (aviso needs_force o ActionError).
  assert.match(
    svc,
    /if \(\/--force\/\.test\(detail\)\) return \{ status: "aviso", needs_force: true, message: detail \}/,
  );
  assert.match(svc, /throw new ActionError\("sf_init_fallo", detail\)/);
  assert.match(svc, /startGuardError\(await readState\(repoDir\)\)/);
  assert.match(svc, /throw new ActionError\("sf_unknown_action"/);
  // Todo spawn del runner debe ocultar la consola: windowsHide en cada sitio execFile.
  assert.ok(
    (svc.match(/windowsHide: true/g) || []).length >= 2,
    "cada execFile debe ocultar la consola",
  );
  assert.match(svc, /promisify\(execFile\)/);
  assert.match(svc, /setInterval\([\s\S]*2500\)/);
  assert.match(svc, /clearInterval\(timer\)/);
  assert.match(svc, /server\.listen\(port, "127\.0\.0\.1"/);
  assert.match(src, /service\.listen\(0\)/);
});

test("index.html: ids que usan app.mjs/ui.mjs, token CSRF y módulo", () => {
  const html = read("index.html");
  const ids = new Set(
    [...(read("app.mjs") + read("ui.mjs")).matchAll(/getElementById\("(\w+)"\)/g)].map((m) => m[1]),
  );
  assert.ok(ids.size >= 10);
  for (const id of ids) assert.ok(html.includes(`id="${id}"`), id);
  // Tras la fusión el token se sirve por /token: nada de placeholders en el HTML.
  assert.ok(!html.includes("__SF_ACTION_TOKEN__"));
  assert.ok(html.includes('<script type="module" src="/app.mjs">'));
});

// ---- #90: GitHub — trabajo existente ----

test("renderGithub: contenido no confiable como texto y solo enlaces https", () => {
  const doc = fakeDoc();
  const evil = "<img src=x onerror=alert(1)>";
  renderGithub(
    {
      issues: [
        { number: 1, title: evil, url: "https://github.com/o/r/issues/1", labels: [evil, "bug"] },
        { number: 2, title: "js", url: "javascript:alert(1)", labels: [] },
      ],
      pulls: [
        {
          number: 3,
          title: "d",
          url: "https://github.com/o/r/pull/3",
          isDraft: true,
          mergeable: "CONFLICTING",
          checks: "fail",
        },
        {
          number: 4,
          title: "bad",
          url: "no es url",
          isDraft: false,
          mergeable: "MERGEABLE",
          checks: "none",
        },
      ],
    },
    doc,
  );
  const all = [...walk(doc.els.ghIssues), ...walk(doc.els.ghPulls)];
  assert.ok(all.every((e) => !e.innerHTMLSet));
  const rows = doc.els.ghIssues.children;
  assert.equal(rows[0].children[0].tag, "a");
  assert.equal(rows[0].children[0].rel, "noopener noreferrer");
  assert.equal(rows[1].children[0].tag, "span");
  assert.ok(doc.els.ghIssues.textContent.includes(evil));
  const prs = doc.els.ghPulls.children;
  assert.equal(prs[0].children[0].tag, "a");
  assert.match(prs[0].children[1].textContent, /draft · conflictos · fail/);
  assert.equal(prs[1].children[1].textContent, "abierto");
});

test("renderGithub: resultado vacío o nulo muestra estados vacíos", () => {
  const doc = fakeDoc();
  renderGithub(null, doc);
  assert.match(doc.els.ghIssues.textContent, /Actualizar GitHub/);
  assert.match(doc.els.ghPulls.textContent, /Actualizar GitHub/);
  renderGithub({ issues: [], pulls: [] }, doc);
  assert.match(doc.els.ghIssues.textContent, /Actualizar GitHub/);
});

test("app.mjs: ghBtn/importBtn llaman github_status/import_issues y registran el resultado", async () => {
  const { els, calls } = await runApp({
    fetchImpl: async (url, opts) => {
      if (url.startsWith("/action")) {
        const body = JSON.parse(opts.body);
        if (body.actionName === "github_status") {
          return {
            json: async () => ({
              status: "github_status",
              slug: "o/r",
              issues: [
                {
                  number: 5,
                  title: "Algo",
                  url: "https://github.com/o/r/issues/5",
                  labels: ["enhancement"],
                },
              ],
              pulls: [
                {
                  number: 7,
                  title: "PR",
                  url: "https://github.com/o/r/pull/7",
                  isDraft: false,
                  mergeable: "MERGEABLE",
                  checks: "pass",
                },
              ],
              note: "",
            }),
          };
        }
        if (body.actionName === "import_issues") {
          return { json: async () => ({ status: "import_issues", imported: 3, open: 5 }) };
        }
        return { json: async () => ({ status: "ok" }) };
      }
      return { json: async () => ({ status: "running", phase: "plan" }) };
    },
  });
  // Sin auto-refresh al cargar: tras /token, la primera llamada de datos es /state.
  assert.equal(calls[0].url, "/token");
  assert.equal(calls[1].url, "/state");
  await els.ghBtn.onclick();
  assert.deepEqual(JSON.parse(calls.at(-1).opts.body), { actionName: "github_status", input: {} });
  assert.match(els.ghIssues.textContent, /#5 Algo/);
  assert.match(els.ghPulls.textContent, /#7 PR/);
  assert.match(els.log.textContent, /1 issues abiertas, 1 PRs/);
  await els.importBtn.onclick();
  assert.deepEqual(JSON.parse(calls.at(-1).opts.body), { actionName: "import_issues", input: {} });
  assert.match(els.log.textContent, /vinculadas 3 de 5/);
});

test("extension.mjs: ramas github_status/import_issues (#90)", () => {
  const src = read("extension.mjs");
  for (const name of ["github_status", "import_issues"]) {
    assert.ok(src.includes(`name: "${name}"`), name);
  }
  // El enrutado y la lógica de #90 viven en service.mjs tras la fusión.
  const svc = read(join("runner", "lib", "service.mjs"));
  for (const name of ["github_status", "import_issues"]) {
    assert.ok(svc.includes(`actionName === "${name}"`), name);
  }
  assert.match(svc, /getGithubStatus\(slug\)/);
  assert.match(svc, /importOpenIssues\(state, \{/);
  // #132: persistencia validada con updateState (no saveState ciego sobre la lectura previa).
  assert.match(svc, /updateState\(repoDir,/);
  assert.ok(!svc.includes("saveState(repoDir, state)"), "sin saveState ciego en el servicio");
  // El fallo de importación se traduce a mensaje fijo: nada del estado del run al exterior.
  assert.match(svc, /no se pudieron vincular las issues/);
});

test("app.mjs: la tarjeta de arranque se colapsa al haber fábrica y tras play/init", async () => {
  const running = await runApp({ search: "?repo=C%3A%5Cx" });
  assert.equal(running.els.startCard.hidden, true);
  assert.equal(running.els.configToggle.textContent, "Ajustes");
  assert.equal(running.els.configToggle.ariaExpanded, "false");

  const fresh = await runApp({ state: { status: "missing" } });
  assert.notEqual(fresh.els.startCard?.hidden, true);
  await fresh.els.play.onclick();
  assert.equal(fresh.els.startCard.hidden, true);
  fresh.els.configToggle.onclick();
  assert.equal(fresh.els.startCard.hidden, false);
  assert.equal(fresh.els.configToggle.ariaExpanded, "true");
});

test("app.mjs: rounds fuera de rango avisa y se ajusta al rango 1..10", async () => {
  const { els, calls } = await runApp();
  els.ghrepo.value = "o/r";
  els.rounds.value = "-5";
  await els.initBtn.onclick();
  assert.equal(JSON.parse(calls.at(-1).opts.body).input.rounds, 1);
  assert.match(els.log.textContent, /rounds fuera de rango \(-5\): se usa 1/);
});

test("app.mjs: Enter envía carpeta y configuración sin tocar botones", async () => {
  const { els, calls } = await runApp();
  els.repoInput.value = "C:\\x";
  await els.repoInput.onkeydown({ key: "Enter" });
  assert.ok(calls.some((c) => c.url === "/state?repo=C%3A%5Cx"));
  assert.match(els.log.textContent, /repo asignado: C:\\x/);
  const before = calls.length;
  els.repoInput.onkeydown({ key: "Escape" });
  assert.equal(calls.length, before);
  els.ghrepo.value = "o/r";
  await els.ghrepo.onkeydown({ key: "Enter" });
  assert.match(calls.at(-1).url, /^\/action/);
  assert.equal(JSON.parse(calls.at(-1).opts.body).actionName, "init");
});

test("app.mjs: SSE caído muestra «desconectado» y la recuperación lo anuncia", async () => {
  const { els, sources } = await runApp();
  sources[0].onerror();
  assert.equal(els.status.textContent, "desconectado");
  assert.match(els.status.className, /\boff\b/);
  assert.match(els.live.className, /\boff\b/);
  sources[0].onmessage({ data: JSON.stringify({ status: "running", phase: "plan" }) });
  assert.equal(els.status.textContent, "running");
  assert.match(els.log.textContent, /conexión SSE recuperada/);
});

test("app.mjs: errores de acción y de carga aparecen en el banner inline", async () => {
  const bad = await runApp({
    fetchImpl: async (url) => ({
      json: async () =>
        url.startsWith("/action") ? { error: "sf_csrf_token_invalido" } : { status: "running" },
    }),
  });
  assert.notEqual(bad.els.actionError?.hidden, false);
  await bad.els.play.onclick();
  assert.equal(bad.els.actionError.hidden, false);
  assert.match(bad.els.actionError.textContent, /sf_csrf_token_invalido/);

  const down = await runApp({
    fetchImpl: async () => {
      throw new Error("boom");
    },
  });
  assert.equal(down.els.actionError.hidden, false);
  assert.match(down.els.actionError.textContent, /boom/);
});

test("app.mjs: la línea pre-flight describe las consecuencias del arranque", async () => {
  const { els } = await runApp({ search: "?repo=C%3A%5Cx" });
  assert.match(
    els.preFlight.textContent,
    /Al arrancar se crearán issues y PRs en el repo configurado, hasta 3 rounds/,
  );
  els.ghrepo.value = "o/r";
  els.ghrepo.oninput();
  assert.match(els.preFlight.textContent, /se crearán issues y PRs en o\/r, hasta 3 rounds/);
});

test("a11y: las barras de pestañas exponen un tabset ARIA válido (#325)", () => {
  const html = read("index.html");
  const attrsOf = (tag) =>
    Object.fromEntries([...tag.matchAll(/([a-z-]+)="([^"]*)"/g)].map((m) => [m[1], m[2]]));
  const tabs = [...html.matchAll(/<button[^>]*data-tab="([a-z]+)"[^>]*>/g)].map((m) => ({
    name: m[1],
    attrs: attrsOf(m[0]),
  }));
  assert.equal(tabs.length, 8, `esperaba 8 pestañas (2 principales + 6 del dock)`);
  for (const { name, attrs } of tabs) {
    assert.equal(attrs.role, "tab", `la pestaña ${name} no declara role="tab"`);
    assert.equal(attrs.id, `tabbtn-${name}`, `la pestaña ${name} necesita id estable`);
    assert.equal(attrs["aria-controls"], `tab-${name}`, `${name} no apunta a su panel`);
    assert.ok(
      ["true", "false"].includes(attrs["aria-selected"]),
      `${name} no declara aria-selected`,
    );
    assert.ok(["0", "-1"].includes(attrs.tabindex), `${name} necesita roving tabindex`);
    const panel = html.match(new RegExp(`<section[^>]*id="tab-${name}"[^>]*>`));
    assert.ok(panel, `falta el panel #tab-${name}`);
    const panelAttrs = attrsOf(panel[0]);
    assert.equal(panelAttrs.role, "tabpanel", `#tab-${name} no declara role="tabpanel"`);
    assert.equal(panelAttrs["aria-labelledby"], `tabbtn-${name}`);
  }
});

test("escala: la cola de decisiones agrega las bloqueadas y no entierra las reales", () => {
  const doc = fakeDoc();
  doc.createElementNS = (_ns, tag) => Object.assign(new El(tag), { attrs: {}, setAttribute() {} });
  renderState(
    {
      issues: [
        { number: 1, title: "A", wave: 0 },
        { number: 2, title: "B", wave: 1, depends_on: [1] },
        { number: 3, title: "C", wave: 1, depends_on: [1] },
      ],
      tasks: [{ id: "t1", title: "Tarea rota", status: "failed", phase: "implement" }],
    },
    doc,
  );
  const cards = doc.els.decisionQueue.children.filter((c) =>
    String(c.className).includes("decision-card"),
  );
  // Antes: una tarjeta por issue bloqueada (180 en un repo de 500) ocupaba la cola
  // entera y las decisiones reales quedaban fuera de la ventana de 8.
  assert.equal(cards.length, 2, "fallo + bloqueo agregado");
  assert.match(cards[0].textContent, /Fallido/);
  assert.match(cards[1].textContent, /Bloqueado · 2 issue\(s\)/);
  assert.match(cards[1].textContent, /2 issue\(s\) esperan a sus dependencias/);
  assert.doesNotMatch(cards[1].textContent, /#2 /, "no se listan una por una");
});

// --- #98 ronda 2: persistencia, atajos, filtro, progreso, log -----------------

test("app.mjs: el pre-flight refleja la carpeta que resuelve el servidor (sin ?repo=)", async () => {
  // Escala/UX: sin ?repo= el servidor resuelve la carpeta y la devuelve en
  // state.repo_path. El aviso pedía una carpeta ya asignada (contradicción + ruido).
  const { els } = await runApp({
    search: "",
    state: { status: "running", phase: "plan", repo_path: "C:\\repo" },
  });
  assert.doesNotMatch(els.preFlight.textContent, /Asigna la carpeta/);
  assert.match(els.preFlight.textContent, /Al arrancar se crearán issues y PRs/);
  // Los inputs de configuración no deben volver a pedir la carpeta.
  els.ghrepo.value = "o/r";
  els.ghrepo.oninput();
  assert.doesNotMatch(els.preFlight.textContent, /Asigna la carpeta/);
});

test("#98: atajos 1-4 cambian de pestaña y se ignoran mientras se teclea", async () => {
  const { els, docHandlers } = await runApp({ search: "?repo=C%3A%5Cx" });
  docHandlers.keydown({ key: "3", target: {} });
  assert.equal(els["tab-graph"].hidden, false);
  assert.equal(els["tab-pipeline"].hidden, true);
  docHandlers.keydown({ key: "4", target: { tagName: "INPUT" } });
  assert.equal(els["tab-order"].hidden, true);
});

test("escala/UX: el dock ocupa el alto liberado y no deja una zona muerta", async () => {
  const { els, docHandlers } = await runApp({ search: "?repo=C%3A%5Cx" });
  // Pestaña del dock: la vista principal se oculta (antes reservaba su flex:1 vacía)
  // y el panel flotante pasa a expandirse en el alto disponible.
  docHandlers.keydown({ key: "3", target: {} });
  assert.equal(els.views.hidden, true, "la vista principal no debe reservar espacio");
  assert.ok(els.dock.classList.contains("expanded"), "el panel debe expandirse");
  assert.ok(els.dock.classList.contains("panel-open"));
  // Vuelta a una vista principal: la barra del dock queda sola, sin caja vacía.
  docHandlers.keydown({ key: "1", target: {} });
  assert.equal(els.views.hidden, false);
  assert.ok(!els.dock.classList.contains("panel-open"), "sin pestaña del dock no hay panel");
  assert.ok(!els.dock.classList.contains("expanded"));
});

test("#98: Ctrl+Enter lanza la acción y Esc colapsa los ajustes", async () => {
  const { els, calls, docHandlers } = await runApp({ search: "?repo=C%3A%5Cx" });
  docHandlers.keydown({ key: "Enter", ctrlKey: true, target: {} });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(calls.some((c) => c.url.startsWith("/action")));
  docHandlers.keydown({ key: "Escape", target: {} });
  assert.equal(els.startCard.hidden, true);
  assert.equal(els.configToggle.textContent, "Ajustes");
});

test("#98: el botón de acción marca busy durante la petición", async () => {
  const { els } = await runApp({ search: "?repo=C%3A%5Cx" });
  const pending = els.play.onclick();
  assert.ok(els.play.classList.contains("busy"));
  await pending;
  assert.ok(!els.play.classList.contains("busy"));
});

test("#98: el banner de error se cierra con su botón ✕", async () => {
  const bad = await runApp({
    search: "?repo=x",
    fetchImpl: async (url) => ({
      json: async () =>
        url === "/token"
          ? { token: "tok" }
          : url.startsWith("/action")
            ? { error: "boom", message: "allo" }
            : { status: "running", phase: "plan" },
    }),
  });
  await bad.els.play.onclick();
  assert.equal(bad.els.actionError.hidden, false);
  assert.match(bad.els.actionError.textContent, /boom|allo/);
  const close = walk(bad.els.actionError).find((e) => e.className === "errclose");
  assert.ok(close, "el banner debe incluir el botón ✕");
  close.onclick();
  assert.equal(bad.els.actionError.hidden, true);
});

test("#98: el registro estampa «ahora» y Limpiar lo vacía", async () => {
  const down = await runApp({
    fetchImpl: async () => {
      throw new Error("boom");
    },
  });
  const stamps = walk(down.els.log).filter((e) => e.className === "ts");
  assert.ok(stamps.length, "debe haber líneas con marca de tiempo");
  assert.equal(stamps[0].textContent, "ahora");
  down.els.clearLogBtn.onclick();
  assert.equal(down.els.log.children.length, 0);
});

test("#98: config y pestaña se persisten y se restauran con localStorage", async () => {
  const data = new Map();
  Object.defineProperty(globalThis, "localStorage", {
    value: {
      getItem: (k) => (data.has(k) ? data.get(k) : null),
      setItem: (k, v) => data.set(k, String(v)),
    },
    configurable: true,
    writable: true,
  });
  try {
    const first = await runApp({ search: "?repo=C%3A%5Cx" });
    first.els.repoInput.value = "C:\\x";
    first.els.ghrepo.value = "o/r";
    first.els.ghrepo.oninput();
    first.docHandlers.keydown({ key: "2", target: {} });
    assert.equal(data.get("sf.ghrepo"), "o/r");
    assert.equal(data.get("sf.tab"), "board");
    const second = await runApp({});
    assert.equal(second.els.ghrepo.value, "o/r");
    assert.equal(second.els["tab-board"].hidden, false);
    assert.equal(second.els["tab-pipeline"].hidden, true);
  } finally {
    Reflect.deleteProperty(globalThis, "localStorage");
  }
});

test("#98: el filtro deja solo los issues coincidentes en Tablero y Orden", () => {
  const doc = fakeDoc();
  doc.getElementById("tabFilter").value = "2";
  renderState(
    {
      status: "running",
      phase: "issues",
      tasks: [],
      issues: [
        { number: 2, title: "Alfa", url: "https://github.com/o/r/issues/2" },
        { number: 3, title: "Beta", url: "https://github.com/o/r/issues/3" },
      ],
    },
    doc,
  );
  assert.match(doc.els.board.textContent, /#2 Alfa/);
  assert.doesNotMatch(doc.els.board.textContent, /#3/);
  assert.match(doc.els.order.textContent, /#2 Alfa/);
  assert.doesNotMatch(doc.els.order.textContent, /#3/);
});

test("#98: el filtro atenúa nodos y aristas no coincidentes en el grafo", () => {
  const doc = fakeDoc();
  doc.createElementNS = (_ns, tag) =>
    Object.assign(new El(tag), {
      attrs: {},
      setAttribute(k, v) {
        this.attrs[k] = v;
      },
    });
  doc.getElementById("tabFilter").value = "#2";
  renderState(
    {
      issues: [
        { number: 2, title: "Alfa", wave: 0 },
        { number: 3, title: "Beta", wave: 1, depends_on: [2] },
      ],
    },
    doc,
  );
  const svg = doc.els.graph.children.find((c) => c.tag === "svg");
  const nodes = svg.children.filter((c) => c.tag === "g");
  const edge = svg.children.find((c) => c.tag === "path");
  assert.ok(!nodes[0].attrs.class.includes("dim"), "#2 coincide: sin atenuar");
  assert.ok(nodes[1].attrs.class.includes("dim"), "#3 no coincide: atenuado");
  assert.ok(edge.attrs.class.includes("dim"), "arista hacia nodo atenuado: arista atenuada");
  // Escala: el filtro atenúa, no oculta, así que el recuento es la única señal de
  // cuántos nodos coinciden (con 500 nodos los chips no lo revelan).
  assert.match(doc.els.graphStats.textContent, /1 de 2 coincidencias/);
});

test("escala: el filtro del grafo informa y desplaza hasta la primera coincidencia", () => {
  const doc = fakeDoc();
  doc.createElementNS = (_ns, tag) =>
    Object.assign(new El(tag), {
      attrs: {},
      setAttribute(k, v) {
        this.attrs[k] = v;
      },
    });
  const issues = [
    { number: 1, title: "Alfa", wave: 0 },
    { number: 2, title: "Beta", wave: 0 },
    { number: 3, title: "Gamma", wave: 0 },
  ];
  doc.getElementById("tabFilter").value = "#3";
  renderState({ issues }, doc);
  assert.match(doc.els.graphStats.textContent, /1 de 3 coincidencias/);
  // El nodo #3 está en la segunda fila: sin desplazar, el usuario ve un grafo atenuado
  // sin resultado visible (6.700 px medidos con 500 issues en navegador).
  assert.ok(doc.els.graph.scrollTop > 0, "debe desplazarse a la primera coincidencia");
  // Sin coincidencias se dice explícitamente, en lugar de dejar el panel mudo.
  doc.getElementById("tabFilter").value = "no-existe";
  renderState({ issues }, doc);
  assert.match(doc.els.graphStats.textContent, /sin coincidencias para «no-existe»/);
  // Al limpiar el filtro desaparece el recuento.
  doc.getElementById("tabFilter").value = "";
  renderState({ issues }, doc);
  assert.doesNotMatch(doc.els.graphStats.textContent, /coincidencias/);
});

test("#98: la barra de progreso cuenta las tareas de la fase actual", () => {
  const doc = fakeDoc();
  renderState(
    {
      status: "running",
      phase: "implement",
      tasks: [
        { id: "a", phase: "implement", status: "done" },
        { id: "b", phase: "implement", status: "pending" },
      ],
    },
    doc,
  );
  assert.equal(doc.els.roundProgress.hidden, false);
  assert.match(doc.els.roundProgressText.textContent, /1\/2 tareas de la fase implement/);
});

// --- #129: contadores y barra de progreso filtrados por round -----------------

const multiRoundState = () => ({
  status: "running",
  round: 2,
  max_rounds: 3,
  phase: "implement",
  tasks: [
    // round 1 (cerrado): no debe contaminate los contadores del round 2
    { id: "r1-discover-01", round: 1, phase: "discover", status: "done", title: "auditoría r1" },
    { id: "r1-implement-01", round: 1, phase: "implement", status: "done", title: "vieja r1" },
    { id: "r1-implement-02", round: 1, phase: "implement", status: "failed", title: "fallida r1" },
    // round 2 (en curso)
    { id: "r2-discover-01", round: 2, phase: "discover", status: "done", title: "auditoría r2" },
    { id: "r2-implement-01", round: 2, phase: "implement", status: "done", title: "nueva r2" },
    {
      id: "r2-implement-02",
      round: 2,
      phase: "implement",
      status: "awaiting_agent",
      title: "activa r2",
    },
  ],
  issues: [],
});

test("#129: los contadores del header solo cuentan las tareas del round actual", () => {
  const doc = fakeDoc();
  renderState(multiRoundState(), doc);
  assert.equal(doc.els.round.textContent, "round 2 / 3");
  assert.equal(doc.els.sWorking.textContent, "1", "1 awaiting_agent en round 2");
  assert.equal(doc.els.sDone.textContent, "2", "2 done en round 2 (no las 3 de ambos rounds)");
  assert.equal(doc.els.sFailed.textContent, "0", "la fallida es del round 1");
});

test("#129: el pipeline cuenta tareas por fase del round actual", () => {
  const doc = fakeDoc();
  renderState(multiRoundState(), doc);
  const byPhase = Object.fromEntries(
    doc.els.pipeline.children.map((c) => [c.children[0].textContent, c.children[1].textContent]),
  );
  assert.equal(byPhase["Descubrimiento"], "1/1 tareas", "r1-discover queda fuera");
  assert.equal(byPhase["Implementación"], "1/2 tareas");
});

test("#129: la barra de progreso y la lista de tareas ignoran rounds anteriores", () => {
  const doc = fakeDoc();
  renderState(multiRoundState(), doc);
  assert.equal(doc.els.roundProgress.hidden, false);
  assert.match(
    doc.els.roundProgressText.textContent,
    /^Round 2\/3 · 1\/2 tareas de la fase implement$/,
  );
  const ids = walk(doc.els.tasks)
    .map((e) => e.textContent)
    .join(" ");
  assert.ok(ids.includes("r2-implement-01") && ids.includes("r2-implement-02"));
  assert.ok(!ids.includes("r1-implement-01"), "tarea del round 1 no debe listarse en el round 2");
});

test("#129: el contador del header se oculta sin estado y las tareas sin round se conservan", () => {
  const empty = fakeDoc();
  renderState(null, empty);
  assert.equal(empty.els.round.textContent, "");
  assert.equal(roundLabel(null), "");
  assert.equal(roundLabel({ round: 1, max_rounds: 3 }), "Round 1/3");
  assert.equal(roundLabel({ round: 2 }), "Round 2");

  // state.json legado: tareas sin campo round -> siguen visibles (no se vacía el panel)
  const legacy = fakeDoc();
  renderState(
    {
      status: "running",
      round: 3,
      max_rounds: 3,
      phase: "review",
      tasks: [{ id: "x1", phase: "review", status: "done", title: "legado" }],
      issues: [],
    },
    legacy,
  );
  assert.equal(legacy.els.sDone.textContent, "1");
  assert.match(legacy.els.tasks.textContent, /legado/);
});

// --- #32: PHASES con fuente de verdad única ----------------------------------

test("#32: la copia local de PHASES en ui.mjs coincide con la canónica de state.mjs", () => {
  const m = read("ui.mjs").match(/const PHASES = (\[[^\]]*\]);/);
  assert.ok(m, "ui.mjs debe declarar const PHASES = [...] (copia vigilada)");
  const local = JSON.parse(m[1]);
  assert.deepEqual(local, CANONICAL_PHASES, "el orden de fases del runner es autoritativo");
});

test("#32: no reaparecen copias extra de PHASES fuera de state.mjs y ui.mjs", () => {
  for (const name of ["extension.mjs", "app.mjs"]) {
    assert.ok(
      !new RegExp(`const PHASES\\s*=`).test(read(name)),
      `${name} no debe redefinir PHASES`,
    );
  }
});

// --- #341: fuente única del layout del tablero/grafo --------------------------
// R3/#105 eliminó el espejo display-only: ui.mjs importa runner/lib/graph.mjs y
// lo re-exporta. Estos tests candan que la duplicación no reaparezca.

test("#341: ui.mjs importa el layout canónico de runner/lib/graph.mjs y no lo redefine", () => {
  const src = read("ui.mjs");
  assert.match(
    src,
    /import\s*{[^}]*graphLayout[^}]*}\s*from\s*"(\.\/runner\/lib\/graph\.mjs)"/,
    "ui.mjs debe importar graphLayout del módulo canónico",
  );
  for (const fn of [
    "graphLayout",
    "deriveBoard",
    "mergeOrder",
    "issueColumn",
    "colsForWidth",
    "rebuildGraph",
  ]) {
    assert.ok(
      !new RegExp(`function\\s+${fn}\\s*\\(`).test(src),
      `ui.mjs no debe redefinir ${fn} (duplicación de graph.mjs)`,
    );
  }
});

test("#341: paridad — ui.mjs y graph.mjs producen el mismo layout para el mismo fixture", () => {
  const fixture = {
    phase: "implement",
    round: 1,
    tasks: [],
    issues: [
      { number: 1, title: "A", wave: 0, depends_on: [] },
      { number: 2, title: "B", wave: 1, depends_on: [1] },
      { number: 3, title: "C", wave: 1, depends_on: [1] },
      { number: 4, title: "D", wave: 2, depends_on: [2, 3] },
      { number: 5, title: "E", wave: 0, depends_on: [], delivery: { state: "merged" } },
    ],
  };
  assert.deepEqual(graphLayout(fixture), CANONICAL_GRAPH.graphLayout(fixture));
  assert.deepEqual(deriveBoard(fixture, null), CANONICAL_GRAPH.deriveBoard(fixture, null));
  for (const width of [0, 320, 768, 1440, Number.NaN]) {
    assert.equal(colsForWidth(width), CANONICAL_GRAPH.colsForWidth(width));
  }
});
