import assert from "node:assert/strict";
import { exec, execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile, stat, unlink } from "node:fs/promises";
import { existsSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { promisify } from "node:util";
import { request as httpRequest } from "node:http";

import { createFactoryServer } from "../lib/http.mjs";
import { createRepoAllowlist } from "../lib/allowlist.mjs";
import { symlink } from "node:fs/promises";
import {
  createIssuesFromDraft,
  failureKey,
  isTransientIssueError,
  projectItemAddArgs,
  readRepoInventory,
  repoSlug,
} from "../lib/gh.mjs";
import {
  initRunnerArgs,
  ideaRunnerArgs,
  intakeRunnerArgs,
  startGuardError,
} from "../lib/actions.mjs";
import {
  unclaimedIssues,
  loadState,
  saveState,
  updateState,
  withStateLock,
  paths,
  newTask,
  writeWorkOrder,
  redactSecrets,
  cleanupStaleTmp,
} from "../lib/state.mjs";
import { bootstrapPrompt, discoverPrompt, grillPrompt, planPrompt } from "../lib/prompts.mjs";
import { createInitPayload, renderState, routeWithRepo } from "../../ui.mjs";
import { buildCanvasManifest } from "../../../../../tools/make-canvas-manifest.mjs";
import {
  checkExternalLayout,
  validatePluginManifest,
  validateAgainstSchema,
} from "../../../../../tools/check-external-layout.mjs";

const execFileAsync = promisify(execFile);
const execAsync = promisify(exec);
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../../");
const extensionDir = join(repoRoot, "com.github.copilot", "extensions", "software-factory");
const runnerPath = join(extensionDir, "runner", "sf.mjs");

// El token de acción se obtiene como la UI: leyendo el HTML servido por el propio servidor.
async function actionTokenFrom(server) {
  const token = (await (await fetch(`http://127.0.0.1:${server.address().port}/token`)).json())
    .token;
  assert.ok(token, "/token debe entregar el token");
  return token;
}

function listen(server) {
  return new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
}

function closeServer(server) {
  return new Promise((resolveClose, reject) => {
    server.close((error) => (error ? reject(error) : resolveClose()));
  });
}

test("builds the supported gh project item-add arguments", () => {
  assert.deepEqual(
    projectItemAddArgs(
      { project_id: "17", project_owner: "project-org" },
      "https://github.com/repo-org/app/issues/9",
    ),
    [
      "project",
      "item-add",
      "17",
      "--owner",
      "project-org",
      "--url",
      "https://github.com/repo-org/app/issues/9",
    ],
  );
  assert.deepEqual(
    projectItemAddArgs(
      { project_id: "17", repo: "repo-org/app" },
      "https://github.com/repo-org/app/issues/9",
    ),
    [
      "project",
      "item-add",
      "17",
      "--owner",
      "repo-org",
      "--url",
      "https://github.com/repo-org/app/issues/9",
    ],
  );
  assert.throws(() =>
    projectItemAddArgs({ project_id: "17" }, "https://github.com/org/repo/issues/9"),
  );
});

test("uses one selected repository for state, SSE, and action routes", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "sf-route-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const sessionDir = join(base, "session");
  const selectedRepo = join(sessionDir, "target & one");
  await mkdir(selectedRepo, { recursive: true });
  const allowlist = createRepoAllowlist({ defaultRepo: () => sessionDir, env: {} });
  const canonicalRepo = allowlist.resolve(selectedRepo);
  const accesses = [];
  const watches = [];
  let subscription;
  const server = createFactoryServer({
    extensionDir,
    defaultRepo: () => sessionDir,
    resolveRepo: (requested) => allowlist.resolve(requested),
    readState: async (repo) => {
      accesses.push(repo);
      return { repo, status: "running" };
    },
    ensureWatch: (repo) => watches.push(repo),
    applyAction: async (repo, actionName, input) => {
      accesses.push(repo);
      return { repo, actionName, input };
    },
    subscribe: (repo) => {
      subscription = repo;
    },
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  t.after(
    () =>
      new Promise((resolveClose, reject) => {
        server.close((error) => (error ? reject(error) : resolveClose()));
      }),
  );
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const tk = await actionTokenFrom(server);
  const stateResponse = await fetch(`${baseUrl}${routeWithRepo("/state", selectedRepo)}`, {
    headers: { "x-sf-token": tk },
  });
  assert.equal((await stateResponse.json()).repo, canonicalRepo);

  // #395: el fallback deprecado ?token= de /events fue retirado: un token válido
  // en la query string ahora responde 401.
  const legacyToken = await fetch(
    `${baseUrl}${routeWithRepo("/events", selectedRepo)}&token=${tk}`,
  );
  assert.equal(legacyToken.status, 401);
  await legacyToken.text();

  const ticketResponse = await fetch(`${baseUrl}/events-ticket`, {
    method: "POST",
    headers: { "x-sf-token": await actionTokenFrom(server) },
  });
  const { ticket } = await ticketResponse.json();
  const eventsResponse = await fetch(
    `${baseUrl}${routeWithRepo("/events", selectedRepo)}&ticket=${ticket}`,
  );
  const reader = eventsResponse.body.getReader();
  const firstEvent = await reader.read();
  assert.equal(JSON.parse(new TextDecoder().decode(firstEvent.value).slice(6)).repo, canonicalRepo);
  assert.equal(subscription, canonicalRepo);
  await reader.cancel();

  const actionResponse = await fetch(`${baseUrl}${routeWithRepo("/action", selectedRepo)}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-sf-token": await actionTokenFrom(server),
    },
    body: JSON.stringify({ actionName: "pause", input: {} }),
  });
  const action = await actionResponse.json();
  assert.equal(action.repo, canonicalRepo);
  assert.deepEqual(accesses, [canonicalRepo, canonicalRepo, canonicalRepo]);
  assert.deepEqual(watches, [canonicalRepo, canonicalRepo]);

  assert.equal(
    routeWithRepo("/state", selectedRepo),
    `/state?repo=${encodeURIComponent(selectedRepo)}`,
  );
  assert.equal(
    routeWithRepo("/events", selectedRepo),
    `/events?repo=${encodeURIComponent(selectedRepo)}`,
  );
  assert.equal(
    routeWithRepo("/action", selectedRepo),
    `/action?repo=${encodeURIComponent(selectedRepo)}`,
  );
});

test("#381: POST /events-ticket emite un ticket de corta vida que autoriza /events", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "sf-ticket-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const sessionDir = join(base, "session");
  await mkdir(sessionDir, { recursive: true });
  const allowlist = createRepoAllowlist({ defaultRepo: () => sessionDir, env: {} });
  let subscription;
  const server = createFactoryServer({
    extensionDir,
    defaultRepo: () => sessionDir,
    resolveRepo: (requested) => allowlist.resolve(requested),
    readState: async (repo) => ({ repo, status: "running" }),
    ensureWatch: () => {},
    applyAction: async () => ({}),
    subscribe: (repo) => {
      subscription = repo;
    },
    eventTicketTtlMs: 1500,
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  t.after(
    () =>
      new Promise((resolveClose, reject) => {
        server.close((error) => (error ? reject(error) : resolveClose()));
      }),
  );
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  // Sin x-sf-token: 401.
  const unauth = await fetch(`${baseUrl}/events-ticket`, { method: "POST" });
  assert.equal(unauth.status, 401);

  // Origen cross-site: 403 (misma defensa que POST /action).
  const crossSite = await fetch(`${baseUrl}/events-ticket`, {
    method: "POST",
    headers: { "sec-fetch-site": "cross-site" },
  });
  assert.equal(crossSite.status, 403);

  // Emisión con token de instancia.
  const issued = await fetch(`${baseUrl}/events-ticket`, {
    method: "POST",
    headers: { "x-sf-token": await actionTokenFrom(server) },
  });
  assert.equal(issued.status, 200);
  const { ticket, expires_in } = await issued.json();
  assert.equal(typeof ticket, "string");
  assert.ok(ticket.length >= 32);
  assert.equal(expires_in, 1.5);

  // El ticket autoriza /events (SSE de solo lectura).
  const events = await fetch(`${baseUrl}/events?ticket=${ticket}`);
  assert.equal(events.status, 200);
  const reader = events.body.getReader();
  await reader.read();
  assert.equal(subscription, allowlist.resolve(sessionDir));
  await reader.cancel();

  // Reutilizable dentro del TTL (EventSource reintenta la misma URL).
  const reuse = await fetch(`${baseUrl}/events?ticket=${ticket}`);
  assert.equal(reuse.status, 200);
  await reuse.body.cancel();

  // Ticket inexistente: 401 sin fallback al token de instancia.
  const invalid = await fetch(`${baseUrl}/events?ticket=deadbeef`);
  assert.equal(invalid.status, 401);

  // Ticket expirado: 401 (TTL de 1500 ms; holgado frente a I/O de CI).
  await new Promise((resolveWait) => setTimeout(resolveWait, 1600));
  const expired = await fetch(`${baseUrl}/events?ticket=${ticket}`);
  assert.equal(expired.status, 401);
});

test("passes the form Project owner through the action route to runner arguments", async (t) => {
  const formPayload = createInitPayload({
    repo: "repo-org/app",
    project: "17",
    projectOwner: "project-org",
    rounds: 4,
  });
  assert.deepEqual(formPayload, {
    repo: "repo-org/app",
    project: "17",
    project_owner: "project-org",
    rounds: 4,
  });

  const server = createFactoryServer({
    extensionDir,
    defaultRepo: () => "C:\\session\\workspace",
    readState: async () => null,
    ensureWatch() {},
    applyAction: async (repoDir, actionName, input) => ({
      actionName,
      args: initRunnerArgs(repoDir, input),
    }),
    subscribe() {},
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  t.after(
    () =>
      new Promise((resolveClose, reject) => {
        server.close((error) => (error ? reject(error) : resolveClose()));
      }),
  );
  const response = await fetch(`http://127.0.0.1:${server.address().port}/action`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-sf-token": await actionTokenFrom(server),
    },
    body: JSON.stringify({ actionName: "init", input: formPayload }),
  });
  const result = await response.json();
  assert.equal(result.actionName, "init");
  assert.deepEqual(result.args, [
    "init",
    "C:\\session\\workspace",
    "--repo",
    "repo-org/app",
    "--project",
    "17",
    "--project-owner",
    "project-org",
    "--rounds",
    "4",
  ]);
});

test("#88: initRunnerArgs añade --force solo cuando input.force", () => {
  assert.deepEqual(initRunnerArgs("C:\\repo", { repo: "o/r", force: true }), [
    "init",
    "C:\\repo",
    "--repo",
    "o/r",
    "--force",
  ]);
  assert.deepEqual(initRunnerArgs("C:\\repo", { repo: "o/r" }), [
    "init",
    "C:\\repo",
    "--repo",
    "o/r",
  ]);
});

test("#88: /action difunde code y message de errores intencionales (ownCode)", async (t) => {
  const server = createFactoryServer({
    extensionDir,
    defaultRepo: () => "C:\\session\\workspace",
    readState: async () => null,
    ensureWatch() {},
    applyAction: async () => {
      throw Object.assign(new Error("boom detalle del runner"), {
        code: "sf_init_fallo",
        ownCode: true,
      });
    },
    subscribe() {},
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  t.after(
    () =>
      new Promise((resolveClose, reject) => {
        server.close((error) => (error ? reject(error) : resolveClose()));
      }),
  );
  const response = await fetch(`http://127.0.0.1:${server.address().port}/action`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-sf-token": await actionTokenFrom(server),
    },
    body: JSON.stringify({ actionName: "init", input: {} }),
  });
  assert.equal(response.status, 400);
  const result = await response.json();
  assert.equal(result.error, "sf_init_fallo");
  assert.equal(result.message, "boom detalle del runner");
});

test("#88: errores sin .code siguen cayendo al código genérico sf_solicitud_fallida", async (t) => {
  const server = createFactoryServer({
    extensionDir,
    defaultRepo: () => "C:\\session\\workspace",
    readState: async () => null,
    ensureWatch() {},
    applyAction: async () => {
      throw new Error("inesperado");
    },
    subscribe() {},
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  t.after(
    () =>
      new Promise((resolveClose, reject) => {
        server.close((error) => (error ? reject(error) : resolveClose()));
      }),
  );
  const response = await fetch(`http://127.0.0.1:${server.address().port}/action`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-sf-token": await actionTokenFrom(server),
    },
    body: JSON.stringify({ actionName: "init", input: {} }),
  });
  const result = await response.json();
  assert.equal(result.error, "sf_solicitud_fallida");
  assert.equal(
    "message" in result,
    false,
    "errores sin code no deben difundir su message (posibles rutas internas)",
  );
});

test("does not re-emit issue implementations across rounds or legacy task shapes", () => {
  const existingIssue = { number: 12, title: "Existing issue" };
  const newIssue = { number: 13, title: "New issue" };
  const state = {
    round: 2,
    tasks: [
      { round: 1, phase: "implement", issue: existingIssue },
      { round: 1, phase: "implement", meta: { issue: { number: 11 } } },
      { round: 2, phase: "discover", issue: { number: 99 } },
    ],
    issues: [existingIssue, { number: 11 }, newIssue],
  };
  assert.deepEqual(unclaimedIssues(state), [newIssue]);
});

test("persists created issues before a later failure so retry skips them", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-issue-retry-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const softwareFactoryDir = join(tempDir, ".software-factory");
  await mkdir(softwareFactoryDir);
  await writeFile(
    join(softwareFactoryDir, "issues-draft.json"),
    JSON.stringify({
      issues: [{ title: "First" }, { title: "Second" }],
    }),
  );

  const state = { repo_path: tempDir, repo: "org/repo", project_id: "", issues: [] };
  let persistedIssues = [];
  let failSecond = true;
  const simulatedGh = async (args) => {
    assert.equal(args[0], "issue");
    const title = args[args.indexOf("--title") + 1];
    if (title === "Second" && failSecond) {
      failSecond = false;
      throw new Error("simulated gh create failure");
    }
    return `https://github.com/org/repo/issues/${title === "First" ? 1 : 2}`;
  };
  const persist = async () => {
    persistedIssues = state.issues.map((issue) => ({ ...issue }));
  };

  const first = await createIssuesFromDraft(state, { runGh: simulatedGh, persistState: persist });
  assert.deepEqual(
    first.failures.map((f) => f.title),
    ["Second"],
  );
  assert.match(first.failures[0].error, /simulated gh create failure/);
  assert.deepEqual(
    persistedIssues.map((issue) => issue.title),
    ["First"],
  );

  state.issues = persistedIssues;
  assert.equal(state.issue_failures.Second.error, "simulated gh create failure");
  delete state.issue_failures; // reset manual del registro de fallos para forzar el reintento
  const retriedTitles = [];
  const retryGh = async (args) => {
    if (args[0] !== "issue") return "";
    const title = args[args.indexOf("--title") + 1];
    retriedTitles.push(title);
    return `https://github.com/org/repo/issues/${title === "First" ? 1 : 2}`;
  };
  const created = await createIssuesFromDraft(state, {
    runGh: retryGh,
    persistState: persist,
  });
  assert.deepEqual(retriedTitles, ["Second"]);
  assert.deepEqual(
    created.map((issue) => issue.title),
    ["Second"],
  );
  assert.deepEqual(
    state.issues.map((issue) => issue.title),
    ["First", "Second"],
  );
});

test("missing labels are auto-created before issue create and failures never abort the phase", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-labels-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  await mkdir(join(tempDir, ".software-factory"));
  await writeFile(
    join(tempDir, ".software-factory", "issues-draft.json"),
    JSON.stringify({
      issues: [
        { title: "A", labels: ["brand-new", "-evil"] },
        { title: "B", labels: ["brand-new"] },
        { title: "C" },
      ],
    }),
  );
  const state = { repo_path: tempDir, repo: "org/repo", project_id: "", issues: [] };
  const calls = [];
  const runGh = async (args) => {
    calls.push(args);
    if (args[0] === "issue" && args.includes("B")) throw new Error("boom");
    if (args[0] === "issue") return `https://github.com/org/repo/issues/${calls.length}`;
    return "";
  };
  const created = await createIssuesFromDraft(state, { runGh });
  const labelCalls = calls.filter((c) => c[0] === "label");
  assert.equal(labelCalls.length, 1, "label se crea una sola vez");
  assert.deepEqual(labelCalls[0].slice(0, 3), ["label", "create", "brand-new"]);
  assert.ok(labelCalls[0].includes("--force"));
  assert.ok(calls.findIndex((c) => c[0] === "label") < calls.findIndex((c) => c[0] === "issue"));
  assert.deepEqual(
    created.map((i) => i.title),
    ["A", "C"],
  );
  assert.deepEqual(
    created.failures.map((f) => f.title),
    ["B"],
  );
  assert.match(state.notes, /label inválido omitido/);
  assert.match(state.notes, /issue create failed for "B" \(determinista\): boom/);

  calls.length = 0;
  const again = await createIssuesFromDraft(state, { runGh });
  assert.equal(calls.filter((c) => c[0] === "issue").length, 0, "fallo determinista no se repite");
  assert.equal(again.failures[0].skipped, true);
});

test("init rejects invalid repo, project and project-owner early", async (t) => {
  const runnerPath = join(dirname(fileURLToPath(import.meta.url)), "..", "sf.mjs");
  for (const bad of [
    ["--repo", "-x/y"],
    ["--repo", "nope"],
    ["--repo", "org/repo", "--project", "-1"],
    ["--repo", "org/repo", "--project", "abc"],
    ["--repo", "org/repo", "--project-owner", "-bad"],
  ]) {
    const repoPath = await mkdtemp(join(tmpdir(), "sf-init-bad-"));
    t.after(() => rm(repoPath, { recursive: true, force: true }));
    await assert.rejects(
      execFileAsync(process.execPath, [runnerPath, "init", repoPath, ...bad]),
      (e) => e.code === 1 && /inválido/.test(e.stderr),
    );
    assert.equal(existsSync(join(repoPath, ".software-factory", "state.json")), false);
  }
});

// Regresión QA: el flujo real create -> project item-add confirmado por probe en gh
// se cubre aqui con runGh inyectado (sin GitHub real), en exito y en fallo parcial.
test("created issue is added to the Project with the right owner and URL", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-item-add-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  await mkdir(join(tempDir, ".software-factory"));
  await writeFile(
    join(tempDir, ".software-factory", "issues-draft.json"),
    JSON.stringify({ issues: [{ title: "Alpha" }] }),
  );

  const state = {
    repo_path: tempDir,
    repo: "org/repo",
    project_id: "17",
    project_owner: "project-org",
    issues: [],
  };
  const calls = [];
  const runGh = async (args) => {
    calls.push(args);
    if (args[0] === "issue") return "https://github.com/org/repo/issues/42";
    return "{}\n";
  };
  const created = await createIssuesFromDraft(state, {
    runGh,
    persistState: async () => {
      /* no-op */
    },
  });

  assert.equal(created.length, 1);
  const nonApiCalls = calls.filter((c) => c[0] !== "api");
  assert.equal(nonApiCalls.length, 2, "tras crear la issue se invoca project item-add");
  assert.deepEqual(
    nonApiCalls[1],
    [
      "project",
      "item-add",
      "17",
      "--owner",
      "project-org",
      "--url",
      "https://github.com/org/repo/issues/42",
    ],
    "item-add usa el project_id, owner y URL de la issue recien creada",
  );
});

test("project item-add failure keeps the issue persisted and notes it", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-item-add-fail-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  await mkdir(join(tempDir, ".software-factory"));
  await writeFile(
    join(tempDir, ".software-factory", "issues-draft.json"),
    JSON.stringify({ issues: [{ title: "Alpha" }] }),
  );

  const state = { repo_path: tempDir, repo: "org/repo", project_id: "17", issues: [] };
  const snapshots = [];
  const runGh = async (args) => {
    if (args[0] === "issue") return "https://github.com/org/repo/issues/7";
    throw new Error("project not visible to this user");
  };
  const created = await createIssuesFromDraft(state, {
    runGh,
    persistState: async () => {
      snapshots.push({ issues: state.issues.map((i) => ({ ...i })), notes: state.notes || "" });
    },
  });

  // El fallo de item-add NO aborta la fabrica: la issue queda creada y persistida.
  assert.deepEqual(
    created.map((i) => i.number),
    [7],
  );
  assert.deepEqual(
    state.issues.map((i) => i.number),
    [7],
    "la issue se conserva pese al fallo de item-add",
  );
  assert.match(state.notes, /project add failed for #7: project not visible/);
  // owner derivado de state.repo cuando no hay project_owner
  const last = snapshots.at(-1);
  assert.deepEqual(
    last.issues.map((i) => i.number),
    [7],
    "la persistencia posterior al fallo incluye la issue",
  );
  assert.match(
    last.notes,
    /project add failed for #7/,
    "la nota del fallo queda en la ultima persistencia",
  );
});

class FakeElement {
  constructor(tagName) {
    this.tagName = tagName;
    this.children = [];
    this._text = "";
    this.className = "";
  }

  set textContent(value) {
    this._text = String(value);
    this.children = [];
  }

  get textContent() {
    return this._text + this.children.map((child) => child.textContent).join("");
  }

  appendChild(child) {
    this.children.push(child);
    return child;
  }

  replaceChildren(...children) {
    this.children = children;
    this._text = "";
  }
}

class FakeDocument {
  constructor(ids) {
    this.elements = new Map(ids.map((id) => [id, new FakeElement("div")]));
  }

  getElementById(id) {
    return this.elements.get(id);
  }

  createElement(tagName) {
    return new FakeElement(tagName);
  }
}

test("renders untrusted task and issue content as text and rejects script URLs", () => {
  const doc = new FakeDocument(["status", "round", "pipeline", "tasks", "issues"]);
  const taskTitle = '<img src=x onerror="alert(1)">';
  const issueTitle = '<script>alert("xss")</script>';
  renderState(
    {
      status: "running",
      round: 1,
      max_rounds: 3,
      phase: "discover",
      tasks: [
        { phase: "discover", status: '<svg onload="alert(1)">', title: taskTitle, id: "<b>id</b>" },
      ],
      issues: [{ number: 9, title: issueTitle, url: "javascript:alert(1)" }],
    },
    doc,
  );

  const taskTitleElement = doc.getElementById("tasks").children[0].children[1];
  assert.equal(taskTitleElement.textContent, taskTitle);
  assert.equal(taskTitleElement.children.length, 0);
  assert.equal(doc.getElementById("tasks").children[0].children[0].className, "dot pending");

  const issueElement = doc.getElementById("issues").children[0].children[0];
  assert.equal(issueElement.tagName, "span");
  assert.equal(issueElement.textContent, `#9 ${issueTitle}`);
  assert.equal(issueElement.children.length, 0);
});

test("work order prompts emit the full complete command with the repo path", () => {
  const repoPath = "C:\\repos\\my factory";
  const state = { repo: "org/repo", repo_path: repoPath, round: 1 };
  const task = {
    id: "r1-discover-01",
    round: 1,
    result_file: join(repoPath, ".software-factory", "results", "r1-discover-01.md"),
  };
  const prompt = discoverPrompt(state, task);
  assert.match(
    prompt,
    new RegExp(`complete "${repoPath.replace(/[\\.*+^${}()|[\]\\]/g, "\\$&")}" r1-discover-01`),
  );
  assert.match(prompt, /node "[^"]*sf\.mjs" complete/);
});

test("bootstrap prompt quotes the repo dir so paths with spaces work", () => {
  const repoDir = "C:\\Users\\me\\My Projects\\app";
  const prompt = bootstrapPrompt(repoDir, "C:\\runner\\sf.mjs", null);
  assert.match(prompt, /next "C:\\Users\\me\\My Projects\\app"/);
  assert.match(prompt, /complete "C:\\Users\\me\\My Projects\\app" <taskId>/);
});

test("the complete command copied from a work order runs end to end", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-complete-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const repoPath = join(tempDir, "repo with spaces");
  await mkdir(repoPath);

  await execFileAsync(process.execPath, [runnerPath, "init", repoPath, "--repo", "org/repo"]);
  await execFileAsync(process.execPath, [runnerPath, "start", repoPath]);
  const state = await loadState(repoPath);
  const task = state.tasks.find((entry) => entry.phase === "discover");
  assert.ok(task, "start should emit the discover work order");
  const promptText = await readFile(task.prompt_file, "utf8");
  const command = promptText.match(/Reporta con: (.+)/)?.[1];
  assert.ok(command, "work order must contain a runnable report command");

  // Contract: done exige informe en result_file; lo escribe primero el "agente".
  // #348: el informe además debe pasar el contrato (secciones base + evidencia archivo:línea).
  await writeFile(
    task.result_file,
    "# Informe\n## Hallazgos\n- runner/sf.mjs:838 — fixture de regressions\n## Validación\n- node --test\n",
  );

  // Ejecutar la cadena tal cual la vería un usuario: vía shell, para validar el quoting.
  await execAsync(command);

  const updated = await loadState(repoPath);
  assert.equal(updated.tasks.find((entry) => entry.id === task.id).status, "done");
});

test("canvas.json is not distributed; the installer generates it from plugin metadata", async () => {
  await assert.rejects(
    readFile(join(extensionDir, "canvas.json")),
    "la extensión distribuida no debe contener canvas.json",
  );
  const [readme, pluginManifest, installer, generated] = await Promise.all([
    readFile(join(repoRoot, "README.md"), "utf8"),
    readFile(join(repoRoot, "plugin.json"), "utf8").then(JSON.parse),
    readFile(join(repoRoot, "install.ps1"), "utf8"),
    buildCanvasManifest(repoRoot),
  ]);
  assert.equal(generated.id, "software-factory");
  assert.equal(generated.name, "Software Factory");
  assert.equal(generated.main, "extension.mjs");
  assert.equal(generated.version, pluginManifest.version);
  assert.equal(generated.author, pluginManifest.author.name);
  assert.match(readme, /git clone https:\/\/github\.com\/svg153\/canvas-software-factory\.git/);
  assert.match(readme, /cd canvas-software-factory/);
  assert.match(readme, /\.\\install\.ps1/);
  assert.equal(pluginManifest.repository, "https://github.com/svg153/canvas-software-factory");
  assert.match(installer, /extensions\\software-factory/);
  assert.match(installer, /skills\\software-factory/);
  assert.match(installer, /tools\\make-canvas-manifest\.mjs/);
});

test("external layout passes the local partial check (official awesome-copilot gate not run here)", async () => {
  // El checker solo debe anunciar lo que comprueba: espejo parcial de estructura
  // + esquema Agent Plugins 1.0.0 vendido. El gate oficial completo no se ejecuta.
  const checker = await readFile(join(repoRoot, "tools", "check-external-layout.mjs"), "utf8");
  assert.match(checker, /Comprobaci[oó]n LOCAL y PARCIAL/, "el checker debe declararse parcial");
  assert.match(
    checker,
    /gate oficial completo de awesome-copilot no se ejecuta/i,
    "el checker debe dejar constancia de que el gate oficial no corre aquí",
  );
  assert.doesNotMatch(
    checker,
    /Layout externo OK \((gate|esquema Agent Plugins 1\.0\))/,
    "el checker no puede anunciar conformidad completa que no valida",
  );

  const pluginManifest = await readFile(join(repoRoot, "plugin.json"), "utf8").then(JSON.parse);
  assert.deepEqual(
    await validatePluginManifest(pluginManifest),
    [],
    "plugin.json debe validar contra el esquema Agent Plugins 1.0.0 vendido",
  );
  assert.deepEqual(
    await checkExternalLayout(repoRoot),
    [],
    "el repo debe pasar la comprobación parcial de layout/manifest",
  );
  assert.ok(
    pluginManifest.keywords.includes("canvas"),
    "keywords debe incluir 'canvas' para activar el gate de estructura",
  );
  // runCanvasStructureGate exige com.github.copilot/extensions/<id>/extension.mjs versionado.
  await readFile(
    join(repoRoot, "com.github.copilot", "extensions", "software-factory", "extension.mjs"),
  );
  // Fuente canónica única: la antigua ruta raíz no debe contener una copia.
  await assert.rejects(
    readFile(join(repoRoot, "extensions", "software-factory", "extension.mjs")),
    "existe una segunda copia de la extensión fuera del namespace",
  );
  // Skills descubiertas por convención en skills/ de la raíz del paquete.
  await readFile(join(repoRoot, "skills", "software-factory", "SKILL.md"));
  // Logo exactamente en assets/preview.png (convención awesome-copilot).
  assert.equal(pluginManifest.extensions["com.github.copilot"].logo, "assets/preview.png");
  // Ningún canvas.json versionado en el árbol distribuido.
  await assert.rejects(
    readFile(join(repoRoot, "com.github.copilot", "extensions", "software-factory", "canvas.json")),
  );
});

test("the vendored schema validator rejects manifests the old key-list check would miss", async () => {
  // Regresión: antes el checker solo miraba algunas claves y anunciaba "esquema
  // Agent Plugins 1.0" completo. Ahora valida tipos, nombre requerido/patrón,
  // const, additionalProperties anidados y palabras no soportadas, en abierto.
  const schema = JSON.parse(
    await readFile(
      join(repoRoot, "tools", "schemas", "agent-plugins-1.0.0.plugin.schema.json"),
      "utf8",
    ),
  );
  const good = {
    $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
    name: "software-factory",
    keywords: ["canvas"],
    extensions: { "com.github.copilot": { logo: "assets/preview.png" } },
  };
  assert.deepEqual(
    validateAgainstSchema(good, schema, "$"),
    [],
    "el esquema vendido debe aceptar un manifest válido",
  );
  assert.ok(
    validateAgainstSchema({ ...good, name: "Bad_Name" }, schema, "$").some((e) => /patrón/.test(e)),
    "name con mayúsculas/guion bajo viola el patrón",
  );
  assert.ok(
    validateAgainstSchema({ ...good, name: "a--b" }, schema, "$").some((e) => /patrón/.test(e)),
    "name con '--' viola el patrón",
  );
  assert.ok(
    validateAgainstSchema({ ...good, $schema: "https://example.com/other.json" }, schema, "$").some(
      (e) => /exactamente/.test(e),
    ),
    "$schema debe coincidir con el const",
  );
  assert.ok(
    validateAgainstSchema({ keywords: "canvas", name: "ok" }, schema, "$").some((e) =>
      /requerido/.test(e),
    ),
    "falta $schema requerido",
  );
  assert.ok(
    validateAgainstSchema({ ...good, version: 1 }, schema, "$").some((e) =>
      /tipo esperado 'string'/.test(e),
    ),
    "version debe ser string",
  );
  assert.ok(
    validateAgainstSchema({ ...good, author: { name: "x", twitter: "y" } }, schema, "$").some((e) =>
      /no permitido 'twitter'/.test(e),
    ),
    "author rechaza campos extra",
  );
  assert.ok(
    validateAgainstSchema({ ...good, keywords: ["canvas", 42] }, schema, "$").some((e) =>
      /keywords\[1\]/.test(e),
    ),
    "keywords items string",
  );
  assert.ok(
    validateAgainstSchema(
      { ...good, extensions: { "com.github.copilot": "logo.png" } },
      schema,
      "$",
    ).some((e) => /tipo esperado 'object'/.test(e)),
    "namespaces deben ser object",
  );
  assert.ok(
    validateAgainstSchema(good, { type: "object", unknownKeyword: true }, "$").some((e) =>
      /no soportada/.test(e),
    ),
    "palabras no soportadas fallan en abierto",
  );
});

test("schema audit visits the whole tree even when the instance omits the field", () => {
  // Regresión: antes properties[k] solo se visitaba si k estaba en la instancia
  // e items solo si habia elementos, asi que una keyword desconocida en un campo
  // opcional ausente pasaba inadvertida (contradecía el fallo cerrado).
  const schema = {
    type: "object",
    properties: {
      name: { type: "string" },
      optional: { type: "string", deprecated: true },
      tags: { type: "array", items: { type: "string", unevaluatedItems: false } },
    },
  };
  const errors = validateAgainstSchema({ name: "ok", tags: [] }, schema, "$");
  assert.ok(
    errors.some((e) =>
      e.includes("properties.optional: palabra de esquema 'deprecated' no soportada"),
    ),
    "keyword desconocida en un campo opcional AUSENTE debe fallar",
  );
  assert.ok(
    errors.some((e) =>
      e.includes("properties.tags.items: palabra de esquema 'unevaluatedItems' no soportada"),
    ),
    "keyword desconocida en items de un array VACIO debe fallar",
  );
  assert.ok(
    !errors.some((e) => /'type'|'properties'|'items'/.test(e)),
    "sin falsos positivos sobre palabras soportadas",
  );
});

test("layout check treats only ENOENT as absence and propagates other read errors", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "sf-layout-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const manifest = JSON.parse(await readFile(join(repoRoot, "plugin.json"), "utf8"));
  await writeFile(join(dir, "plugin.json"), JSON.stringify(manifest));

  // Ausencia real (ENOENT): se reporta como error de layout, sin lanzar.
  const missing = await checkExternalLayout(dir);
  assert.ok(
    missing.some((e) => /falta software-factory\/extension\.mjs/.test(e)),
    "ENOENT se reporta como ausencia",
  );
  assert.ok(
    missing.some((e) => /falta skills\/software-factory\/SKILL\.md/.test(e)),
    "SKILL.md ausente se reporta como ausencia",
  );

  // extension.mjs como DIRECTORIO: lectura falla con EISDIR/EPERM, no es
  // ausencia; debe propagarse en lugar de contarse como error de layout.
  await mkdir(join(dir, "com.github.copilot", "extensions", "software-factory", "extension.mjs"), {
    recursive: true,
  });
  await assert.rejects(
    checkExternalLayout(dir),
    (error) => {
      assert.ok(
        ["EISDIR", "EPERM", "ENOTDIR"].includes(error.code),
        `se esperaba un error de lectura propagado, recibido ${error.code}`,
      );
      return true;
    },
    "un error de lectura que no es ENOENT debe propagarse",
  );
});

test("vendored schema ships its Apache-2.0 license copy and third-party notice", async () => {
  // Cumplimiento de licencia antes de publicar: el esquema vendido es Apache-2.0
  // (agentplugins/agent-plugins-spec); su copia y el aviso de terceros deben
  // versionarse junto a él. El código propio sigue siendo MIT (LICENSE raíz).
  const schemaDir = join(repoRoot, "tools", "schemas");
  assert.ok(
    existsSync(join(schemaDir, "agent-plugins-1.0.0.plugin.schema.json")),
    "el esquema vendido debe existir",
  );
  const license = await readFile(join(schemaDir, "LICENSE-Apache-2.0.txt"), "utf8");
  assert.match(license, /Apache License\s*\n\s*Version 2\.0/, "copia textual de Apache-2.0");
  const notice = await readFile(join(schemaDir, "NOTICE.md"), "utf8");
  assert.match(
    notice,
    /agentplugins\/agent-plugins-spec/,
    "NOTICE identifica el proyecto de origen",
  );
  assert.match(
    notice,
    /schemas\/1\.0\.0\/plugin\.schema\.json/,
    "NOTICE identifica la ruta upstream",
  );
  assert.match(
    notice,
    /agent-plugins-1\.0\.0\.plugin\.schema\.json/,
    "NOTICE identifica el archivo vendido",
  );
  assert.match(notice, /Apache License 2\.0|Apache-2\.0/, "NOTICE declara la licencia Apache-2.0");
  assert.match(notice, /MIT/, "NOTICE preserva la licencia MIT del código propio");
});

test("POST /action rejects missing or wrong CSRF token and accepts the HTML-exposed one", async (t) => {
  const applied = [];
  const server = createFactoryServer({
    extensionDir,
    defaultRepo: () => "C:\\repo",
    readState: async () => null,
    ensureWatch() {},
    subscribe() {},
    applyAction: async (repo, actionName) => {
      applied.push(actionName);
      return { status: `ok ${actionName}` };
    },
  });
  await listen(server);
  t.after(() => closeServer(server));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const token = await actionTokenFrom(server);
  assert.match(token, /^[0-9a-f]{48}$/);

  const post = (headers) =>
    fetch(`${baseUrl}/action`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify({ actionName: "pause", input: {} }),
    });

  let response = await post({});
  assert.equal(response.status, 403);
  assert.match((await response.json()).error, /sf_csrf_token_invalido/);

  response = await post({ "x-sf-token": "f".repeat(48) });
  assert.equal(response.status, 403);

  response = await post({ "x-sf-token": token });
  assert.equal(response.status, 200);
  assert.deepEqual(applied, ["pause"]);

  // La UI debe enviar la cabecera con el mismo nombre que valida el servidor.
  const appSource = await readFile(join(extensionDir, "app.mjs"), "utf8");
  assert.match(appSource, /x-sf-token/);
  assert.match(appSource, /\/token/);

  // Cada instancia genera un token distinto.
  const server2 = createFactoryServer({
    extensionDir,
    defaultRepo: () => "C:\\repo",
    readState: async () => null,
    ensureWatch() {},
    subscribe() {},
    applyAction: async () => ({ status: "ok" }),
  });
  await listen(server2);
  t.after(() => closeServer(server2));
  assert.notEqual(await actionTokenFrom(server2), token);
});

test("loopback server validates Host/Origin, caps bodies and hides paths", async (t) => {
  const applied = [];
  const server = createFactoryServer({
    extensionDir,
    defaultRepo: () => "C:\\repo",
    readState: async () => null,
    ensureWatch() {},
    subscribe() {},
    applyAction: async (repo, actionName) => {
      if (actionName === "boom") throw new Error("ENOENT: C:\\secret\\dir\\file.json");
      if (actionName === "boom-code") {
        // Error crudo de Node con `.code` (fs/red): NO debe difundir mensaje ni ruta.
        const err = new Error("ENOENT: open 'C:\\secret\\dir\\file.json'");
        err.code = "ENOENT";
        throw err;
      }
      if (actionName === "own") {
        // Error intencional (ActionError): sí difunde código y mensaje.
        const err = new Error("motivo de canvas");
        err.code = "sf_motivo";
        err.ownCode = true;
        throw err;
      }
      applied.push(actionName);
      return { status: "ok" };
    },
  });
  await listen(server);
  t.after(() => closeServer(server));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const token = await actionTokenFrom(server);
  const body = (actionName) => JSON.stringify({ actionName, input: {} });
  const post = (headers, payload = body("pause")) =>
    fetch(`${baseUrl}/action`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-sf-token": token, ...headers },
      body: payload,
    });
  // fetch no permite forjar Host; http.request sí.
  const rawRequest = (headers, payload) =>
    new Promise((resolveReq, reject) => {
      const req = httpRequest(
        { host: "127.0.0.1", port, path: "/", method: payload ? "POST" : "GET", headers },
        (res) => {
          let text = "";
          res.on("data", (chunk) => {
            text += chunk;
          });
          res.on("end", () => resolveReq({ status: res.statusCode, text, headers: res.headers }));
        },
      );
      req.on("error", reject);
      req.end(payload);
    });

  {
    const r0 = await post({});
    assert.equal(r0.status, 200, await r0.text());
  }
  {
    const r1 = await post({ Origin: `http://localhost:${port}` });
    assert.equal(r1.status, 200, await r1.text());
  }
  assert.equal((await post({ Origin: baseUrl, "Sec-Fetch-Site": "same-origin" })).status, 200);

  let response = await post({ Origin: "https://evil.example" });
  assert.equal(response.status, 403);
  assert.ok(!(await response.text()).includes(token));
  assert.equal((await post({ "Sec-Fetch-Site": "cross-site" })).status, 403);
  assert.deepEqual(applied, ["pause", "pause", "pause"]);

  // Rebinding: el Host forjado no obtiene el HTML (ni el token) ni puede actuar.
  const forgedPage = await rawRequest({ Host: `evil.example:${port}` });
  assert.equal(forgedPage.status, 403);
  assert.ok(!forgedPage.text.includes(token));
  const forgedAction = await rawRequest(
    { Host: "evil.example", "x-sf-token": token, "Content-Type": "application/json" },
    body("pause"),
  );
  assert.equal(forgedAction.status, 403);
  assert.equal(applied.length, 3);

  response = await post(
    {},
    JSON.stringify({ actionName: "pause", input: { pad: "x".repeat(70 * 1024) } }),
  );
  assert.equal(response.status, 413);

  for (const bad of [
    await post({}, "{no-json"),
    await post({}, body("boom")),
    await post({}, body("boom-code")),
  ]) {
    assert.equal(bad.status, 400);
    const text = await bad.text();
    assert.ok(!/[A-Za-z]:\\|ENOENT|secret/.test(text), `sin paths en errores: ${text}`);
  }

  {
    // Los errores intencionales conservan código y mensaje.
    const own = await post({}, body("own"));
    assert.equal(own.status, 400);
    const payload = await own.json();
    assert.equal(payload.error, "sf_motivo");
    assert.equal(payload.message, "motivo de canvas");
  }

  for (const path of ["/", "/state"]) {
    const res = await fetch(`${baseUrl}${path}`);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.match(res.headers.get("content-security-policy") || "", /default-src 'self'/);
    await res.arrayBuffer();
  }
});

// #188: CSP con nonce por request, sin 'unsafe-inline' en script-src y
// frame-ancestors restringido a 'self'. #386: style-src también sin
// 'unsafe-inline' (el canvas no usa estilos inline en su HTML servido).
test("CSP: per-request nonce for inline scripts, frame-ancestors 'self', style-src sin unsafe-inline", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-csp-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  await writeFile(
    join(tempDir, "index.html"),
    `<html><head><script>console.log("inline")</script><script type="module" data-x="a>b">import("/app.mjs")</script><script data-src="/y.js">noop()</script><script src="/app.mjs"></script><script/></head><body style="color:red"></body></html>`,
    "utf8",
  );
  const server = createFactoryServer({
    extensionDir: tempDir,
    defaultRepo: () => "C:\\repo",
    readState: async () => null,
    ensureWatch() {},
    subscribe() {},
    applyAction: async () => ({ status: "ok" }),
  });
  await listen(server);
  t.after(() => closeServer(server));
  const base = `http://127.0.0.1:${server.address().port}`;

  const r1 = await fetch(`${base}/`);
  const csp1 = r1.headers.get("content-security-policy") || "";
  const html = await r1.text();
  // script-src sin 'unsafe-inline'; solo 'self' + nonce.
  assert.match(csp1, /script-src 'self' 'nonce-[^']+'/);
  assert.doesNotMatch(csp1, /script-src[^;]*'unsafe-inline'/);
  // #386: style-src sin 'unsafe-inline' — ya no hay excepción de estilos inline.
  assert.doesNotMatch(csp1, /style-src[^;]*'unsafe-inline'/);
  assert.match(csp1, /style-src 'self';/);
  // #375: fuentes self-hosted — la CSP no admite orígenes remotos de fonts/styles.
  assert.doesNotMatch(csp1, /fonts\.googleapis\.com|fonts\.gstatic\.com/);
  assert.match(csp1, /font-src 'self';/);
  // frame-ancestors restringido a 'self' (antes *).
  assert.match(csp1, /frame-ancestors 'self'/);
  assert.doesNotMatch(csp1, /frame-ancestors \*/);
  // El script inline servido lleva el mismo nonce que declara la cabecera.
  const m1 = csp1.match(/'nonce-([^']+)'/);
  assert.ok(m1, "la CSP declara un nonce");
  assert.ok(html.includes(`<script nonce="${m1[1]}">`), "el script inline recibe el nonce");
  assert.equal(
    html.split(`nonce="${m1[1]}"`).length - 1,
    3,
    "los 3 scripts inline reciben el nonce",
  );
  // Casos edge (#188 review): data-src no confunde con src, '>' entrecomillado
  // no corta el tag, scripts con src y autocerrados quedan intactos.
  assert.ok(
    html.includes(`<script data-src="/y.js" nonce="${m1[1]}">`),
    "data-src no confunde con src",
  );
  assert.ok(html.includes(`data-x="a>b" nonce="${m1[1]}">`), "'>' entrecomillado no corta el tag");
  assert.ok(
    html.includes(`<script src="/app.mjs"></script>`),
    "los scripts con src quedan intactos",
  );
  assert.ok(html.includes("<script/>"), "script autocerrado intacto");

  // El nonce cambia en cada request.
  const r2 = await fetch(`${base}/`);
  const m2 = (r2.headers.get("content-security-policy") || "").match(/'nonce-([^']+)'/);
  assert.ok(m2 && m2[1] !== m1[1], "nonce distinto por request");

  // Las cabeceras de seguridad se aplican también a rutas no HTML.
  const r3 = await fetch(`${base}/token`);
  assert.match(r3.headers.get("content-security-policy") || "", /frame-ancestors 'self'/);
  await r3.arrayBuffer();

  // El index.html real servido no deja scripts inline huérfanos: todo <script>
  // del archivo que se distribuye lleva src= o nonce=.
  const realServer = createFactoryServer({
    extensionDir,
    defaultRepo: () => "C:\\repo",
    readState: async () => null,
    ensureWatch() {},
    subscribe() {},
    applyAction: async () => ({ status: "ok" }),
  });
  await listen(realServer);
  t.after(() => closeServer(realServer));
  const realHtml = await (await fetch(`http://127.0.0.1:${realServer.address().port}/`)).text();
  const orphanScripts = [...realHtml.matchAll(/<script\b((?:"[^"]*"|'[^']*'|[^>'"])*)>/gi)].filter(
    ([, attrs]) => !attrs.trimEnd().endsWith("/") && !/(?:^|\s)(?:src|nonce)\s*=/i.test(attrs),
  );
  assert.equal(
    orphanScripts.length,
    0,
    "index.html real no debe tener scripts inline sin nonce/src",
  );
  // #375: index.html real self-hostea las fuentes (sin <link> a Google Fonts).
  assert.doesNotMatch(realHtml, /fonts\.googleapis\.com|fonts\.gstatic\.com/);
  // #386: index.html real sin estilos inline (style="..." o bloques <style>),
  // para que style-src 'self' sin 'unsafe-inline' no rompa el render del canvas.
  assert.doesNotMatch(realHtml, /\sstyle\s*=/i, "index.html real no debe tener atributos style=");
  assert.doesNotMatch(realHtml, /<style\b/i, "index.html real no debe tener bloques <style>");
});

// #375: fuentes self-hosted servidas por el runner: /fonts.css + woff2 bajo
// /assets/fonts/ (regex anclada, sin traversal) y 404 fuera de esa ruta.
test("assets de fuentes: /fonts.css y /assets/fonts/<archivo>.woff2 se sirven; traversal rechazado", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-fonts-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  await writeFile(join(tempDir, "index.html"), "<html><body></body></html>", "utf8");
  await writeFile(
    join(tempDir, "fonts.css"),
    "@font-face{src:url('/assets/fonts/x-var.woff2')}",
    "utf8",
  );
  await mkdir(join(tempDir, "assets", "fonts"), { recursive: true });
  const woff2 = Buffer.from([0x57, 0x4f, 0x46, 0x32, 0x00, 0x01, 0x00, 0x00]);
  await writeFile(join(tempDir, "assets", "fonts", "x-var.woff2"), woff2);
  await writeFile(join(tempDir, "assets", "fonts", "..", "secreto.txt"), "no");
  await writeFile(join(tempDir, "secreto.txt"), "no");
  const server = createFactoryServer({
    extensionDir: tempDir,
    defaultRepo: () => "C:\\repo",
    readState: async () => null,
    ensureWatch() {},
    subscribe() {},
    applyAction: async () => ({ status: "ok" }),
  });
  await listen(server);
  t.after(() => closeServer(server));
  const base = `http://127.0.0.1:${server.address().port}`;

  const css = await fetch(`${base}/fonts.css`);
  assert.equal(css.status, 200);
  assert.match(css.headers.get("content-type") || "", /text\/css/);
  assert.match(await css.text(), /@font-face/);

  const font = await fetch(`${base}/assets/fonts/x-var.woff2`);
  assert.equal(font.status, 200);
  assert.equal(font.headers.get("content-type"), "font/woff2");
  assert.deepEqual(Buffer.from(await font.arrayBuffer()), woff2);

  // Rutas fuera de la allowlist: 404 (no se sirve el resto de assets del dir).
  // %2e%2e viaja literal en el pathname (el parser no lo normaliza), asi que
  // ejercita de verdad el rechazo de la regex ante traversal.
  for (const path of [
    "/assets/fonts/%2e%2e/secreto.txt",
    "/assets/fonts/x.css",
    "/secreto.txt",
    "/assets/other/x.woff2",
  ]) {
    const res = await fetch(`${base}${path}`);
    assert.equal(res.status, 404, `${path} debe dar 404`);
    await res.arrayBuffer();
  }
});

test("startGuardError only blocks finished factories; canvas play uses it", () => {
  assert.match(startGuardError({ status: "done" }), /ya terminó/);
  assert.equal(startGuardError({ status: "running" }), null);
  assert.equal(startGuardError({ status: "paused" }), null);
  assert.equal(startGuardError(null), null);
});

test("full CLI cycle ends done at max_rounds without extra-round tasks", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-cycle-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const repo = join(tempDir, "repo");
  await mkdir(repo);
  const run = (...args) => execFileAsync(process.execPath, [runnerPath, ...args]);

  await run("init", repo, "--repo", "org/repo", "--rounds", "1");
  await run("start", repo);
  let out = JSON.parse((await run("next", repo)).stdout);
  let iterations = 0;
  while (out.status === "running" && iterations++ < 40) {
    for (const task of out.tasks || []) await run("complete", repo, task.id, "--force");
    out = JSON.parse((await run("next", repo)).stdout);
  }
  assert.equal(out.status, "done", `la fábrica debía terminar, quedó ${out.status}`);

  const state = await loadState(repo);
  assert.equal(state.round, 1, "round no debe superar max_rounds al terminar");
  assert.equal(state.status, "done");
  assert.ok(state.tasks.every((task) => task.round <= state.max_rounds));
  assert.equal(state.tasks.filter((task) => task.phase === "review").length, 1);

  // next sobre fábrica done: hint hacia init y cero tareas nuevas.
  const before = state.tasks.length;
  const after = JSON.parse((await run("next", repo)).stdout);
  assert.equal(after.status, "done");
  assert.deepEqual(after.tasks, []);
  assert.match(after.hint, /init/);
  assert.equal(
    (await loadState(repo)).tasks.length,
    before,
    "next no debe emitir tareas tras done",
  );
});

test("next --print-prompt prints only the work order; JSON mode unchanged; exit 3 when nothing to print", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-print-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const repo = join(tempDir, "repo");
  await mkdir(repo);
  const run = (...args) => execFileAsync(process.execPath, [runnerPath, ...args]);

  await run("init", repo, "--repo", "org/repo", "--rounds", "1");
  // pausada: stdout vacío, exit 3, hint por stderr
  await run("pause", repo);
  await assert.rejects(
    run("next", repo, "--print-prompt"),
    (e) => e.code === 3 && e.stdout === "" && /start/.test(e.stderr),
  );
  await run("start", repo);

  const json = JSON.parse((await run("next", repo)).stdout);
  assert.ok(json.tasks.length > 0 && json.tasks[0].prompt);
  const plain = await run("next", repo, "--print-prompt");
  assert.equal(plain.stdout, json.tasks[0].prompt);
  const byId = await run("next", repo, "--print-prompt", "--task", json.tasks[0].id);
  assert.equal(byId.stdout, json.tasks[0].prompt);
  await assert.rejects(
    run("next", repo, "--print-prompt", "--task", "nope"),
    (e) => e.code === 3 && e.stdout === "",
  );
});

test("start right after completing a phase's last task does not re-emit it", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-restart-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const repo = join(tempDir, "repo");
  await mkdir(repo);
  const run = (...args) => execFileAsync(process.execPath, [runnerPath, ...args]);

  await run("init", repo, "--repo", "org/repo", "--rounds", "2");
  await run("start", repo);
  const state1 = await loadState(repo);
  const discover = state1.tasks.filter((task) => task.phase === "discover");
  assert.equal(discover.length, 1);
  await run("complete", repo, discover[0].id, "--force");

  await run("start", repo); // reanudar justo tras cerrar la última tarea de la fase
  const state2 = await loadState(repo);
  assert.equal(state2.status, "running");
  assert.equal(
    state2.tasks.filter((task) => task.phase === "discover" && task.round === 1).length,
    1,
    "start no debe duplicar tareas de una fase ya completada",
  );

  // next debe cerrar la fase y emitir la siguiente (plan), sin duplicar discover.
  const next = JSON.parse((await run("next", repo)).stdout);
  assert.equal(next.phase, "plan");
  assert.equal(next.tasks.length, 1);
  assert.equal((await loadState(repo)).tasks.filter((task) => task.phase === "discover").length, 1);
});

test("start refuses a finished factory and keeps status done", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-done-start-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const repo = join(tempDir, "repo");
  await mkdir(repo);

  const state = await (async () => {
    await execFileAsync(process.execPath, [runnerPath, "init", repo, "--repo", "org/repo"]);
    const loaded = await loadState(repo);
    loaded.status = "done";
    return saveState(repo, loaded);
  })();
  assert.equal(state.status, "done");

  await assert.rejects(execFileAsync(process.execPath, [runnerPath, "start", repo]), (error) => {
    assert.equal(error.code, 1);
    assert.match(error.stderr, /ya terminó/);
    return true;
  });
  const after = await loadState(repo);
  assert.equal(after.status, "done", "start rechazado no debe reabrir la fábrica");
  assert.equal(after.tasks.length, 0, "start rechazado no debe emitir tareas");
});

test("extension play guards a done factory via the shared startGuardError", async () => {
  const extSource = await readFile(join(extensionDir, "runner", "lib", "service.mjs"), "utf8");
  assert.match(extSource, /startGuardError/);
  assert.match(extSource, /actionName === "play"[\s\S]{0,220}startGuardError/);
});

// gh falso para pruebas e2e: preload EXCLUSIVO de tests (test-support/fake-gh-preload.mjs)
// cargado via NODE_OPTIONS=--import en el proceso del CLI. Registra llamadas, crea
// issues con número incremental y tolera ruido en stderr con exit 0 (como gh real).
// El código de producción no conoce ninguna variable de simulación.
const fakeGhPreload = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "test-support",
  "fake-gh-preload.mjs",
);

function ghEnv(tempDir, mode) {
  return {
    ...process.env,
    NODE_OPTIONS: `--import=${pathToFileURL(fakeGhPreload).href}`,
    SF_TEST_FAKE_GH_LOG: join(tempDir, "gh-calls.log"),
    SF_TEST_FAKE_GH_COUNTER: join(tempDir, "gh-counter"),
    ...(mode ? { SF_TEST_FAKE_GH_MODE: mode } : {}),
  };
}

async function ghCalls(logPath) {
  if (!existsSync(logPath)) return [];
  return (await readFile(logPath, "utf8"))
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

test("production code has no simulation hook: SF_FAKE_GH cannot exist outside tests", async () => {
  // Regresión: el hook SF_FAKE_GH en produccion contaminaba state.issues con
  // entradas simuladas que bloqueaban la creacion real posterior al retirarlo.
  // La simulacion vive solo en el preload de tests; la produccion siempre invoca
  // al gh real y no lee variables de simulacion.
  const ghSource = await readFile(join(extensionDir, "runner", "lib", "gh.mjs"), "utf8");
  const sfSource = await readFile(join(extensionDir, "runner", "sf.mjs"), "utf8");
  assert.doesNotMatch(ghSource, /SF_FAKE_GH/, "lib/gh.mjs no puede referenciar SF_FAKE_GH");
  assert.doesNotMatch(sfSource, /SF_FAKE_GH/, "sf.mjs no puede referenciar SF_FAKE_GH");
  assert.doesNotMatch(ghSource + sfSource, /simulated/, "nada se marca simulated en produccion");
  // La unica diferencia entre sandbox y real es el binario detras de execFile
  // (sustituido por el preload), no una puerta en el codigo: retirar la
  // simulacion no puede dejar entradas que bloqueen una ejecucion real.
  const preloadSource = await readFile(fakeGhPreload, "utf8");
  assert.match(
    preloadSource,
    /syncBuiltinESMExports/,
    "el preload simula execFile sin tocar la produccion",
  );
});

test("multi-round CLI with fake gh keeps issue numbers unique and claims only new round-2 issues", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-multi-round-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const repo = join(tempDir, "repo");
  await mkdir(repo);
  const run = (...args) =>
    execFileAsync(process.execPath, [runnerPath, ...args], { env: ghEnv(tempDir) });

  await run("init", repo, "--repo", "org/repo", "--rounds", "2");
  await run("start", repo);
  const draftFile = join(repo, ".software-factory", "issues-draft.json");
  await writeFile(draftFile, JSON.stringify({ issues: [{ title: "Alpha" }, { title: "Beta" }] }));

  let out = JSON.parse((await run("next", repo)).stdout);
  let iterations = 0;
  let injectedRound2 = false;
  while (out.status === "running" && iterations++ < 60) {
    for (const task of out.tasks || []) await run("complete", repo, task.id, "--force");
    if (!injectedRound2 && out.phase === "discover" && out.round === 2) {
      // Issue nueva en ronda 2: no debe reutilizar los números de la ronda 1.
      await writeFile(
        draftFile,
        JSON.stringify({
          issues: [{ title: "Alpha" }, { title: "Beta" }, { title: "Gamma" }],
        }),
      );
      injectedRound2 = true;
    }
    out = JSON.parse((await run("next", repo)).stdout);
  }
  assert.equal(out.status, "done", `la fábrica debía terminar, quedó ${out.status}`);
  assert.ok(injectedRound2, "el ciclo debe haber alcanzado la ronda 2");

  const state = await loadState(repo);
  const numbers = state.issues.map((i) => i.number);
  assert.deepEqual(numbers, [1, 2, 3], "gh falso creó 3 issues únicas entre rondas");
  assert.equal(new Set(numbers).size, numbers.length);
  assert.ok(
    state.issues.every((i) => !("simulated" in i)),
    "el state no admite marcas de simulacion: la produccion no conoce modos simulados",
  );

  const creates = (await ghCalls(join(tempDir, "gh-calls.log"))).filter(
    (a) => a[0] === "issue" && a[1] === "create",
  );
  assert.equal(
    creates.length,
    3,
    "solo Gamma se creó en ronda 2; Alpha/Beta se omitieron por título",
  );

  const r1 = state.tasks.filter((task) => task.phase === "implement" && task.round === 1);
  const r2 = state.tasks.filter((task) => task.phase === "implement" && task.round === 2);
  assert.equal(r1.length, 2, "ronda 1: Alpha y Beta");
  assert.equal(r2.length, 1, "ronda 2: solo Gamma, sin repetir Alpha/Beta");
  assert.match(r2[0].title, /Gamma/);
  assert.equal(r2[0].issue.number, 3, "Gamma no debe colisionar con Alpha (1)");

  const gammaOrder = await readFile(r2[0].prompt_file, "utf8");
  assert.match(gammaOrder, /# Implementar issue #3 — Gamma/);
  assert.doesNotMatch(
    gammaOrder,
    /Alpha|Beta/,
    "el work order de Gamma no debe repetir otras issues",
  );
});

test("dry-run never advances nor touches production state; the real run afterwards creates issues exactly once", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-dry-purity-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const repo = join(tempDir, "repo");
  await mkdir(repo);
  const logPath = join(tempDir, "gh-calls.log");
  const run = (...args) =>
    execFileAsync(process.execPath, [runnerPath, ...args], { env: ghEnv(tempDir) });

  await run("init", repo, "--repo", "org/repo", "--rounds", "1");
  await run("start", repo);
  const draftFile = join(repo, ".software-factory", "issues-draft.json");
  await writeFile(draftFile, JSON.stringify({ issues: [{ title: "Alpha" }, { title: "Beta" }] }));

  // Ciclo real hasta agotar grill (la fase issues se cruza sola dentro de un next real).
  let out = JSON.parse((await run("next", repo)).stdout);
  let iterations = 0;
  while (out.phase !== "grill" && out.status === "running" && iterations++ < 20) {
    for (const task of out.tasks || []) await run("complete", repo, task.id, "--force");
    out = JSON.parse((await run("next", repo)).stdout);
  }
  assert.equal(out.phase, "grill", "el ciclo real debe llegar a grill");
  for (const task of out.tasks || []) await run("complete", repo, task.id, "--force");
  // Un advance explícito deja la fábrica justo en la fase issues, sin crear nada.
  await run("advance", repo);
  assert.equal(
    (await loadState(repo)).phase,
    "issues",
    "la fábrica debe quedar plantada en la fase issues",
  );
  // #267: al avanzar a una fase se refresca el inventory (gh issue/pr list), pero
  // nunca se crean issues: la prueba anterior ya las creó en el loop hasta grill.
  const callsAtIssues = await ghCalls(logPath);
  assert.ok(
    callsAtIssues.every((c) => c[1] !== "create"),
    "llegar a issues no crea issues",
  );

  const stateFile = join(repo, ".software-factory", "state.json");
  const eventsFile = join(repo, ".software-factory", "events.log");
  const stateBefore = await readFile(stateFile, "utf8");
  const eventsBefore = await readFile(eventsFile, "utf8");

  // next --dry-run: previsualización explícita sin tocar producción.
  const dryNext = JSON.parse((await run("next", repo, "--dry-run")).stdout);
  assert.equal(dryNext.dry_run, true);
  assert.equal(dryNext.phase, "issues", "next --dry-run no avanza la fase real");
  assert.equal(dryNext.advance.dryRun, true);
  assert.equal(dryNext.advance.to, "implement", "la preview muestra el avance que haría");
  assert.deepEqual(
    dryNext.advance.issues.map((i) => i.title),
    ["Alpha", "Beta"],
  );
  assert.ok(
    dryNext.advance.issues.every((i) => i.dry === true),
    "preview marcada dry:true",
  );
  assert.deepEqual(
    dryNext.advance.issues.map((i) => i.number),
    [901, 902],
    "números ficticios 901+",
  );
  assert.equal(
    await readFile(stateFile, "utf8"),
    stateBefore,
    "next --dry-run no escribe state.json",
  );
  assert.equal(
    await readFile(eventsFile, "utf8"),
    eventsBefore,
    "next --dry-run no escribe events.log",
  );

  // advance --dry: mismo contrato de pureza.
  const dryAdv = JSON.parse((await run("advance", repo, "--dry")).stdout);
  assert.equal(dryAdv.dryRun, true);
  assert.equal(dryAdv.from, "issues");
  assert.equal(dryAdv.to, "implement");
  assert.equal(dryAdv.issues.length, 2, "advance --dry devuelve la previsualización explícita");
  assert.equal(
    await readFile(stateFile, "utf8"),
    stateBefore,
    "advance --dry no escribe state.json",
  );
  assert.equal(
    (await ghCalls(logPath)).length,
    callsAtIssues.length,
    "la simulación no invoca gh nunca",
  );
  assert.deepEqual((await loadState(repo)).issues, [], "la simulación no contamina state.issues");

  // Continuación en modo real: cada issue se crea exactamente una vez y la fase avanza.
  const realOut = JSON.parse((await run("next", repo)).stdout);
  assert.equal(realOut.phase, "implement", "la ejecución real sí avanza la fase");
  const creates = (await ghCalls(logPath)).filter((a) => a[0] === "issue" && a[1] === "create");
  assert.equal(creates.length, 2, "las issues del draft se crean exactamente una vez");
  assert.deepEqual(creates.map((a) => a[a.indexOf("--title") + 1]).sort(), ["Alpha", "Beta"]);
  const realState = await loadState(repo);
  assert.deepEqual(realState.issues.map((i) => i.title).sort(), ["Alpha", "Beta"]);
  assert.ok(
    realState.issues.every((i) => !("simulated" in i) && !("dry" in i)),
    "la continuacion real persiste issues sin marcas ficticias: nada de la simulacion anterior queda en el estado",
  );
  const eventsAfter = await readFile(eventsFile, "utf8");
  assert.match(eventsAfter, /issues phase: 2 issues/);
  assert.doesNotMatch(eventsBefore, /issues phase/, "la simulación no dejó rastro en events.log");

  // Segunda pasada real: no duplica creaciones.
  await run("next", repo);
  const creates2 = (await ghCalls(logPath)).filter((a) => a[0] === "issue" && a[1] === "create");
  assert.equal(creates2.length, 2, "una segunda pasada no duplica las issues");
});

test("duplicate titles within one draft are created once (real) and previewed once (dry)", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-dup-draft-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const repo = join(tempDir, "repo");
  await mkdir(repo);
  const logPath = join(tempDir, "gh-calls.log");
  const run = (...args) =>
    execFileAsync(process.execPath, [runnerPath, ...args], { env: ghEnv(tempDir) });

  await run("init", repo, "--repo", "org/repo");
  const draftFile = join(repo, ".software-factory", "issues-draft.json");
  await writeFile(
    draftFile,
    JSON.stringify({ issues: [{ title: "Alpha" }, { title: "Alpha" }, { title: "Beta" }] }),
  );

  // dry: la preview queda deduplicada dentro de la misma invocación.
  const dryOut = JSON.parse((await run("issues", repo, "--dry")).stdout);
  assert.equal(dryOut.created, 2, "Alpha duplicado se previsualiza una sola vez");
  assert.deepEqual(
    dryOut.urls.map((u) => u.title),
    ["Alpha", "Beta"],
  );
  assert.ok(dryOut.urls.every((u) => u.dry === true));
  assert.deepEqual((await loadState(repo)).issues, [], "el dry no escribe state.issues");
  assert.deepEqual(await ghCalls(logPath), [], "el dry no invoca gh");

  // real: gh se llama una vez por título único; sin duplicados persistidos.
  const realOut = JSON.parse((await run("issues", repo)).stdout);
  assert.equal(realOut.created, 2);
  assert.deepEqual(
    realOut.urls.map((u) => u.number),
    [1, 2],
  );
  const creates = (await ghCalls(logPath)).filter((a) => a[0] === "issue" && a[1] === "create");
  assert.equal(creates.length, 2, "el título repetido no genera una segunda creación");
  const state = await loadState(repo);
  assert.deepEqual(
    state.issues.map((i) => i.title),
    ["Alpha", "Beta"],
  );
});

test("commands without dry preview reject --dry/--dry-run before writing anything", async (t) => {
  // Regresión: la ayuda prometía dry "en cualquier comando", pero start/pause/init/
  // complete/status ignoraban la bandera y mutaban el estado igualmente.
  // Ahora solo next/advance/issues admiten dry; el resto sale con código 2 SIN escribir.
  const tempDir = await mkdtemp(join(tmpdir(), "sf-dry-reject-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const repo = join(tempDir, "repo");
  await mkdir(repo);
  const run = (...args) => execFileAsync(process.execPath, [runnerPath, ...args]);

  await run("init", repo, "--repo", "org/repo");
  await run("start", repo);
  const stateFile = join(repo, ".software-factory", "state.json");
  const eventsFile = join(repo, ".software-factory", "events.log");
  const stateBefore = await readFile(stateFile, "utf8");
  const eventsBefore = await readFile(eventsFile, "utf8");

  const rejectCases = [
    ["start", repo],
    ["pause", repo],
    ["init", repo, "--repo", "org/repo", "--force"], // ni con --force: dry se rechaza primero
    ["status", repo],
    ["complete", repo, "t1", "--force"],
    ["set-status", repo, "paused"],
  ];
  for (const base of rejectCases) {
    for (const flag of ["--dry", "--dry-run"]) {
      await assert.rejects(
        run(...base, flag),
        (error) => {
          assert.equal(error.code, 2, `${base[0]} ${flag} debe salir con codigo 2`);
          assert.match(error.stderr, /solo se admite en next\/advance\/issues/);
          return true;
        },
        `${base[0]} debe rechazar ${flag} explicitamente`,
      );
    }
  }
  assert.equal(await readFile(stateFile, "utf8"), stateBefore, "el rechazo no escribe state.json");
  assert.equal(
    await readFile(eventsFile, "utf8"),
    eventsBefore,
    "el rechazo no escribe events.log",
  );

  // next/advance/issues sí aceptan la bandera (previsualización real ya cubierta en
  // otra prueba; aquí solo el contrato de admisión). advance informa dryRun en camel.
  for (const cmd of ["next", "advance", "issues"]) {
    const out = JSON.parse((await run(cmd, repo, "--dry")).stdout);
    assert.ok(out.dry_run === true || out.dryRun === true, `${cmd} admite --dry`);
  }
  assert.equal(
    await readFile(stateFile, "utf8"),
    stateBefore,
    "los dry admitidos tampoco escriben",
  );
});

test("init refuses to overwrite existing or corrupt state without --force", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-init-guard-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const repo = join(tempDir, "repo");
  await mkdir(repo);
  const run = (...args) => execFileAsync(process.execPath, [runnerPath, ...args]);

  await run("init", repo, "--repo", "org/repo");
  await run("start", repo);
  const before = await loadState(repo);
  assert.equal(before.tasks.length, 1);

  await assert.rejects(run("init", repo, "--repo", "other/repo"), (error) => {
    assert.equal(error.code, 1);
    assert.match(error.stderr, /Ya existe estado/);
    assert.match(error.stderr, /--force/);
    return true;
  });
  const kept = await loadState(repo);
  assert.equal(kept.repo, "org/repo", "init sin --force no pisa el estado existente");
  assert.equal(kept.tasks.length, 1);

  const stateFile = join(repo, ".software-factory", "state.json");
  await writeFile(stateFile, "no-es-json{{{");
  await assert.rejects(run("init", repo, "--repo", "org/repo"), (error) => {
    assert.equal(error.code, 1);
    assert.match(error.stderr, /ilegible/);
    return true;
  });
  assert.equal(
    await readFile(stateFile, "utf8"),
    "no-es-json{{{",
    "el estado corrupto no se pisa en silencio",
  );

  await run("init", repo, "--repo", "org/repo", "--force");
  const reset = await loadState(repo);
  assert.equal(reset.tasks.length, 0, "--force reinicia de verdad, de forma explícita");
});

test("complete requires the report file; --force is the explicit documented alternative", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-report-guard-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const repo = join(tempDir, "repo");
  await mkdir(repo);
  const run = (...args) => execFileAsync(process.execPath, [runnerPath, ...args]);

  await run("init", repo, "--repo", "org/repo");
  await run("start", repo);
  const state = await loadState(repo);
  const discover = state.tasks.find((task) => task.phase === "discover");

  await assert.rejects(run("complete", repo, discover.id), (error) => {
    assert.equal(error.code, 1);
    assert.match(error.stderr, /Sin informe utilizable en/);
    assert.match(error.stderr, /--force/);
    return true;
  });
  assert.equal(
    (await loadState(repo)).tasks.find((task) => task.id === discover.id).status,
    "awaiting_agent",
  );

  // Regresión QA: un informe vacio o solo-espacios NO cuenta como informe.
  await writeFile(discover.result_file, "");
  await assert.rejects(
    run("complete", repo, discover.id),
    (error) => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, /Sin informe utilizable en/);
      return true;
    },
    "el archivo vacio no debe cerrar la tarea",
  );
  await writeFile(discover.result_file, "   \n\t \n");
  await assert.rejects(
    run("complete", repo, discover.id),
    (error) => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, /Sin informe utilizable en/);
      return true;
    },
    "solo espacios no debe cerrar la tarea",
  );
  assert.equal(
    (await loadState(repo)).tasks.find((task) => task.id === discover.id).status,
    "awaiting_agent",
  );
  // --force y --fail siguen siendo excepciones explicitas aunque exista vacio.
  await run("complete", repo, discover.id, "--force");
  assert.equal(
    (await loadState(repo)).tasks.find((task) => task.id === discover.id).status,
    "done",
  );

  // Con informe escrito, el cierre contractual funciona sin --force.
  await run("next", repo); // discover done -> fase plan, emite tarea plan
  const plan = (await loadState(repo)).tasks.find((task) => task.phase === "plan");
  await assert.rejects(
    run("complete", repo, plan.id),
    (error) => {
      assert.equal(error.code, 1);
      return true;
    },
    "tarea nueva sin informe sigue protegida tras el fix",
  );
  await writeFile(plan.result_file, "# Informe\nhallazgos\n");
  await run("complete", repo, plan.id);
  assert.equal((await loadState(repo)).tasks.find((task) => task.id === plan.id).status, "done");

  // --force cierra sin informe (alternativa explícita).
  await run("next", repo); // plan done -> fase grill, emite tarea grill
  const grill = (await loadState(repo)).tasks.find((task) => task.phase === "grill");
  await run("complete", repo, grill.id, "--force");
  assert.equal((await loadState(repo)).tasks.find((task) => task.id === grill.id).status, "done");
});

test("failed task is not re-claimed, other phase tasks proceed, failure stays visible", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-failed-task-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const repo = join(tempDir, "repo");
  await mkdir(repo);
  const run = (...args) =>
    execFileAsync(process.execPath, [runnerPath, ...args], { env: ghEnv(tempDir) });

  await run("init", repo, "--repo", "org/repo", "--rounds", "1");
  await run("start", repo);
  await writeFile(
    join(repo, ".software-factory", "issues-draft.json"),
    JSON.stringify({ issues: [{ title: "Alpha" }, { title: "Beta" }] }),
  );

  let out = JSON.parse((await run("next", repo)).stdout);
  let iterations = 0;
  // #176: WIP=1 ⇒ en implement solo hay UNA tarea viva a la vez.
  while (!(out.phase === "implement" && out.tasks.length) && iterations++ < 30) {
    for (const task of out.tasks || []) await run("complete", repo, task.id, "--force");
    out = JSON.parse((await run("next", repo)).stdout);
  }
  const first = out.tasks[0];

  await run("complete", repo, first.id, "--fail");
  const afterFail = JSON.parse((await run("next", repo)).stdout);
  assert.equal(afterFail.tasks.length, 1, "el slot liberado programa la siguiente issue");
  const second = afterFail.tasks[0];
  assert.notEqual(second.id, first.id, "la tarea fallida no se re-clama");
  assert.deepEqual(
    afterFail.failed.map((task) => task.id),
    [first.id],
    "el fallo se reporta, no se oculta",
  );

  await run("complete", repo, second.id, "--force");
  const advanced = JSON.parse((await run("next", repo)).stdout);
  assert.equal(advanced.phase, "review", "la fase avanza sin quedar bloqueada por la fallida");
  assert.ok(!advanced.tasks.some((task) => task.id === first.id), "review no re-emite la fallida");

  const state = await loadState(repo);
  assert.match(state.notes, /tarea\(s\) fallida\(s\)/);
  assert.match(state.notes, new RegExp(`fallida\\(s\\): ${first.id}`));
  const events = await readFile(join(repo, ".software-factory", "events.log"), "utf8");
  assert.match(events, /avanza con fallidas/);
  const status = JSON.parse((await run("status", repo)).stdout);
  assert.equal(status.tasks_failed, 1);
  assert.match(status.notes, /fallida/);
});

test("gh exit code decides: stderr noise with 0 succeeds, exit 1 aborts, garbage stdout persists nothing", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-gh-exit-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const repo = join(tempDir, "repo");
  await mkdir(repo);
  const runWith = (mode, ...args) =>
    execFileAsync(process.execPath, [runnerPath, ...args], {
      env: ghEnv(tempDir, mode || undefined),
    });
  await runWith("", "init", repo, "--repo", "org/repo");
  await runWith("", "start", repo);
  await writeFile(
    join(repo, ".software-factory", "issues-draft.json"),
    JSON.stringify({ issues: [{ title: "Alpha" }] }),
  );

  // Regresión del heurístico por regex: "could not" en stderr con exit 0 NO es error.
  const ok = JSON.parse((await runWith("", "issues", repo)).stdout);
  assert.equal(ok.created, 1);
  assert.equal((await loadState(repo)).issues.length, 1);

  // exit != 0: el fallo se registra sin abortar y nada nuevo se persiste.
  const stateFile = join(repo, ".software-factory", "state.json");
  await writeFile(
    join(repo, ".software-factory", "issues-draft.json"),
    JSON.stringify({ issues: [{ title: "Beta" }] }),
  );
  const failed = JSON.parse((await runWith("fail", "issues", repo)).stdout);
  assert.equal(failed.created, 0);
  assert.equal(failed.failures.length, 1);
  assert.equal(failed.failures[0].title, "Beta");
  assert.deepEqual(
    (await loadState(repo)).issues.map((i) => i.title),
    ["Alpha"],
    "exit!=0 no persiste nada nuevo",
  );

  // exit 0 con stdout inservible: error accionable, nada persistido.
  await writeFile(
    join(repo, ".software-factory", "issues-draft.json"),
    JSON.stringify({ issues: [{ title: "Gamma" }] }),
  );
  const garbage = JSON.parse((await runWith("garbage", "issues", repo)).stdout);
  assert.match(garbage.failures[0].error, /no utilizable/);
  assert.deepEqual(
    (await loadState(repo)).issues.map((i) => i.title),
    ["Alpha"],
  );
  assert.ok(existsSync(stateFile), "state.json sigue íntegro");
});

test("repoSlug validates owner/name before touching gh; invalid slug creates nothing", async (t) => {
  assert.equal(repoSlug({ repo: "org/repo" }), "org/repo");
  for (const bad of [{ repo: "org" }, { repo: "" }, { repo: "a/b/c" }, {}]) {
    assert.throws(() => repoSlug(bad), /repo GitHub válido/);
  }
  const tempDir = await mkdtemp(join(tmpdir(), "sf-slug-guard-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const repo = join(tempDir, "repo");
  await mkdir(join(repo, ".software-factory"), { recursive: true });
  const calls = [];
  const state = { repo_path: repo, repo: "", issues: [] };
  await writeFile(
    join(repo, ".software-factory", "issues-draft.json"),
    JSON.stringify({ issues: [{ title: "Alpha" }] }),
  );
  await assert.rejects(
    createIssuesFromDraft(state, {
      runGh: async (args) => {
        calls.push(args);
        return "https://github.com/x/y/issues/1";
      },
    }),
    /sf\.mjs init/,
    "el mensaje debe ser accionable",
  );
  assert.deepEqual(calls, [], "ninguna llamada gh con slug inválido");
  // dry-run también falla rápido con config inválida
  await assert.rejects(createIssuesFromDraft(state, { dryRun: true }));
});

test("saveState writes state.json atomically leaving no .tmp residue", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-atomic-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const repo = join(tempDir, "repo");
  await mkdir(repo);
  const run = (...args) => execFileAsync(process.execPath, [runnerPath, ...args]);
  await run("init", repo, "--repo", "org/repo");
  await run("start", repo);
  const sfDir = join(repo, ".software-factory");
  const files = await readdir(sfDir);
  assert.deepEqual(
    files.filter((name) => name.endsWith(".tmp")),
    [],
    "sin .tmp residuales",
  );
  const state = JSON.parse(await readFile(join(sfDir, "state.json"), "utf8"));
  assert.equal(state.repo, "org/repo");
  assert.equal(state.tasks.length, 1);
});

test("grill prompt is fully Spanish (no CJK glyphs)", async () => {
  const src = await readFile(join(extensionDir, "runner", "lib", "prompts.mjs"), "utf8");
  assert.doesNotMatch(
    src,
    /[\u3400-\u9FFF\u3000-\u303F\uFF00-\uFFEF]/,
    "prompts.mjs no debe contener caracteres CJK",
  );
  const text = grillPrompt({ repo_path: "C:\\repos\\demo" }, { round: 1, id: "r1-grill-01" });
  assert.match(text, /qué supuesto es frágil/);
});

test("plan reads the discover report from the discover task result_file (single source)", () => {
  const repo = join(tmpdir(), "sf-plan-src");
  const discoverTask = {
    id: "r2-discover-07",
    phase: "discover",
    round: 2,
    result_file: join(repo, ".software-factory", "results", "r2-discover-07.md"),
  };
  const state = { repo_path: repo, repo: "org/repo", round: 2, tasks: [discoverTask] };
  const discover = discoverPrompt(state, discoverTask);
  assert.doesNotMatch(
    discover,
    /discover-r\d/,
    "discover ya no pide un segundo fichero que complete no valida",
  );
  assert.ok(discover.includes(discoverTask.result_file));
  const plan = planPrompt(state, {
    id: "r2-plan-08",
    phase: "plan",
    round: 2,
    result_file: join(repo, "x.md"),
  });
  assert.ok(plan.includes(discoverTask.result_file), "plan lee el informe que complete exige");
  assert.doesNotMatch(plan, /discover-r\d/);
});

test("bootstrap prompt without state gives the exact quoted init command", () => {
  const prompt = bootstrapPrompt("C:\\repo con espacios", "C:\\runner\\sf.mjs", null);
  assert.match(
    prompt,
    /node "C:\\runner\\sf\.mjs" init "C:\\repo con espacios" --repo owner\/name/,
  );
  assert.doesNotMatch(prompt, /appropriate/);
});

test("init refuses a repo directory that does not exist", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-init-missing-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const missing = join(tempDir, "no-clonado");
  await assert.rejects(
    execFileAsync(process.execPath, [runnerPath, "init", missing, "--repo", "org/repo"]),
    (error) => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, /no existe/);
      return true;
    },
  );
  assert.equal(existsSync(missing), false, "init no crea el directorio de un repo inexistente");
});

test("init persists harness/model, status shows them, invalid harness rejected, old state loads", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-harness-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const repoPath = join(tempDir, "repo");
  await mkdir(repoPath);
  const run = (...args) => execFileAsync(process.execPath, [runnerPath, ...args]);

  await assert.rejects(
    run("init", repoPath, "--harness", "mario"),
    (err) => err.code === 1 && /codex/.test(err.stderr),
  );
  assert.equal(existsSync(join(repoPath, ".software-factory", "state.json")), false);

  await run("init", repoPath, "--repo", "org/repo", "--harness", "codex", "--model", "gpt-5-codex");
  const state = await loadState(repoPath);
  assert.equal(state.harness, "codex");
  assert.equal(state.model, "gpt-5-codex");
  const status = JSON.parse((await run("status", repoPath)).stdout);
  assert.equal(status.harness, "codex");
  assert.equal(status.model, "gpt-5-codex");

  delete state.harness;
  delete state.model;
  await saveState(repoPath, state);
  const old = JSON.parse((await run("status", repoPath)).stdout);
  assert.equal(old.harness, "");
  assert.equal(old.model, "");
});

test("?repo= allowlist rejects traversal, siblings and symlink escapes; accepts workspace and authorized roots", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "sf-allow-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const workspace = join(base, "workspace");
  const sub = join(workspace, "pkg");
  const sibling = join(base, "workspace-evil");
  const external = join(base, "external");
  const outside = join(base, "outside");
  for (const dir of [sub, sibling, external, outside]) await mkdir(dir, { recursive: true });
  await mkdir(join(sibling, ".software-factory"));
  await writeFile(join(sibling, ".software-factory", "state.json"), '{"secret":true}');
  let linkOk = true;
  try {
    await symlink(outside, join(workspace, "escape"), "junction");
  } catch {
    linkOk = false;
  }
  const allowlist = createRepoAllowlist({ defaultRepo: () => workspace, env: {} });
  const touched = [];
  const server = createFactoryServer({
    extensionDir,
    defaultRepo: () => workspace,
    resolveRepo: (requested) => allowlist.resolve(requested),
    readState: async (repo) => {
      touched.push(repo);
      return { repo };
    },
    ensureWatch: (repo) => touched.push(repo),
    applyAction: async (repo) => {
      touched.push(repo);
      return { repo };
    },
    subscribe: (repo) => touched.push(repo),
  });
  await listen(server);
  t.after(() => closeServer(server));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const token = await actionTokenFrom(server);
  // Tras la fusión /state también exige token (antes solo /action en main).
  const get = (path, repo) =>
    fetch(`${baseUrl}${routeWithRepo(path, repo)}`, { headers: { "x-sf-token": token } });
  const post = (repo) =>
    fetch(`${baseUrl}${routeWithRepo("/action", repo)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-sf-token": token },
      body: JSON.stringify({ actionName: "pause", input: {} }),
    });

  const rejected = [
    join(workspace, "..", "outside"),
    sibling,
    external,
    "relative/path",
    join(workspace, "missing"),
    `${workspace}\0`,
  ];
  if (linkOk) rejected.push(join(workspace, "escape"));
  for (const repo of rejected) {
    for (const response of [
      await get("/state", repo),
      await get("/events", repo),
      await post(repo),
    ]) {
      assert.equal(response.status, 400, repo);
      assert.deepEqual(await response.json(), { error: "sf_repo_no_permitido" });
    }
  }
  assert.deepEqual(touched, [], "rutas fuera del allowlist no tocan disco ni estado");

  assert.equal((await (await get("/state", "")).json()).repo, workspace);
  assert.equal((await (await get("/state", sub)).json()).repo, allowlist.resolve(sub));
  assert.equal((await post(sub)).status, 200);

  allowlist.authorize(external);
  assert.equal((await (await get("/state", external)).json()).repo, allowlist.resolve(external));
  assert.equal((await get("/state", sibling)).status, 400, "autorizar una raíz no abre las demás");
});

test("SF_ALLOWED_ROOTS authorizes extra roots at startup", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "sf-env-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const workspace = join(base, "ws");
  const extra = join(base, "extra");
  await mkdir(workspace);
  await mkdir(extra);
  const allowlist = createRepoAllowlist({
    defaultRepo: () => workspace,
    env: { SF_ALLOWED_ROOTS: extra },
  });
  assert.equal(allowlist.resolve(extra), allowlist.resolve(join(extra, ".")));
  assert.throws(
    () => createRepoAllowlist({ defaultRepo: () => workspace, env: {} }).resolve(extra),
    /sf_repo_no_permitido/,
  );
});

test("issue identity: number/url canonical, normalized title fallback, failed implement re-claimable", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-identity-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  await mkdir(join(tempDir, ".software-factory"));
  const calls = [];
  const runGh = async (args) => {
    calls.push(args);
    return `https://github.com/org/repo/issues/${40 + calls.length}`;
  };
  const state = {
    repo_path: tempDir,
    repo: "org/repo",
    issues: [{ title: "Fix  Login Bug", url: "https://github.com/org/repo/issues/7", number: 7 }],
    tasks: [],
  };
  const draft = (issues) =>
    writeFile(join(tempDir, ".software-factory", "issues-draft.json"), JSON.stringify({ issues }));

  await draft([
    { title: "fix login bug" }, // mismo título normalizado
    { title: "Totally reworded", number: 7 }, // misma identidad por número
    { title: "Login bug follow-up" }, // similar pero distinta
  ]);
  const created = await createIssuesFromDraft(state, { runGh });
  assert.deepEqual(
    created.map((c) => c.title),
    ["Login bug follow-up"],
  );

  const mk = (number, status) => ({ phase: "implement", status, issue: { number } });
  const s2 = {
    issues: [
      { number: 1, title: "a" },
      { number: 2, title: "b" },
      { number: 3, title: "c" },
      { number: 4, title: "d" },
    ],
    tasks: [mk(1, "done"), mk(2, "failed"), mk(3, "failed"), mk(3, "awaiting_agent")],
  };
  assert.deepEqual(
    unclaimedIssues(s2).map((i) => i.number),
    [2, 4],
  );
  s2.tasks.push(mk(2, "failed"), mk(1, "failed"));
  assert.ok(
    unclaimedIssues(s2).some((i) => i.number === 1),
    "el último intento manda",
  );
  assert.equal(
    s2.tasks.filter((x) => x.status === "failed").length,
    4,
    "el historial de fallos se conserva",
  );
});

test("canvas writeStatus delegates to locked updateState and interleaved writes keep state.json parseable", async (t) => {
  // Tras la fusión, writeStatus vive en service.mjs y escribe bajo lock (updateState).
  const src = await readFile(join(extensionDir, "runner", "lib", "service.mjs"), "utf8");
  assert.match(src, /await updateState\(repoDir,/);
  assert.doesNotMatch(src, /writeFile/);

  const repo = await mkdtemp(join(tmpdir(), "sf-writestatus-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  await saveState(repo, { status: "idle", tasks: [{ id: "t1", status: "open" }], notes: ["keep"] });
  const statePath = join(repo, ".software-factory", "state.json");
  // Misma mutación que writeStatus: loadState -> status -> saveState.
  const writeStatus = async (status) => {
    const s = await loadState(repo);
    s.status = status;
    return saveState(repo, s);
  };
  const statuses = ["running", "paused", "running", "paused", "done", "running"];
  // Secuencial: el rename concurrente sobre un destino abierto da EPERM en Windows.
  for (let k = 0; k < 5; k++) {
    for (const s of statuses) {
      await writeStatus(s);
      JSON.parse(await readFile(statePath, "utf8"));
    }
  }
  const final = JSON.parse(await readFile(statePath, "utf8"));
  assert.equal(final.status, statuses.at(-1));
  assert.deepEqual(final.tasks, [{ id: "t1", status: "open" }]);
  assert.deepEqual(final.notes, ["keep"]);
  const leftovers = (await readdir(join(repo, ".software-factory"))).filter((n) =>
    n.endsWith(".tmp"),
  );
  assert.deepEqual(leftovers, []);
});

// ---------------------------------------------------------------------------
// Ideas del usuario (semillas / "vocal ideas")
// ---------------------------------------------------------------------------

test("ideaRunnerArgs trims the idea and passes it as a positional argument", () => {
  assert.deepEqual(ideaRunnerArgs("/repo", { idea: "  añadir OAuth  " }), [
    "idea",
    "/repo",
    "añadir OAuth",
  ]);
  assert.deepEqual(ideaRunnerArgs("/repo", {}), ["idea", "/repo", ""]);
  assert.deepEqual(ideaRunnerArgs("/repo", { idea: 42 }), ["idea", "/repo", ""]);
});

test("planPrompt materializes pending user seeds as prioritized origin:user issues", () => {
  const state = {
    repo: "org/repo",
    repo_path: "/repo",
    round: 1,
    tasks: [],
    seeds: [
      { id: "seed1", text: "Añadir login con Google", status: "new" },
      { id: "seed2", text: "Exportar a PDF", status: "planned" }, // ya consumida: no debe aparecer
    ],
  };
  const prompt = planPrompt(state, { round: 1 });
  assert.match(prompt, /Añadir login con Google/);
  assert.match(prompt, /seed1/);
  assert.match(prompt, /user-idea/);
  assert.match(prompt, /origin/);
  assert.doesNotMatch(prompt, /Exportar a PDF/, "solo las semillas new se re-materializan");

  const noSeeds = planPrompt(
    { repo: "org/repo", repo_path: "/repo", round: 1, tasks: [], seeds: [] },
    { round: 1 },
  );
  assert.doesNotMatch(noSeeds, /IDEAS DEL USUARIO/);
});

test("grillPrompt triages user-idea issues with the same bar as the audit", () => {
  const prompt = grillPrompt(
    { repo: "org/repo", repo_path: "/repo", round: 1, tasks: [], seeds: [] },
    { round: 1 },
  );
  assert.match(prompt, /user-idea/);
  assert.match(prompt, /no tienen pase automático|NO tiene pase/i);
});

test("idea command stores a seed with status new; empty idea is rejected", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-idea-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const repo = join(tempDir, "repo");
  await mkdir(repo);
  const run = (...args) => execFileAsync(process.execPath, [runnerPath, ...args]);

  await run("init", repo, "--repo", "org/repo");
  const out = JSON.parse((await run("idea", repo, "quiero un modo oscuro")).stdout);
  assert.equal(out.ok, true);
  assert.equal(out.seed.status, "new");
  assert.equal(out.seed.origin, "user");
  assert.equal(out.seed.text, "quiero un modo oscuro");

  const state = await loadState(repo);
  assert.equal(state.seeds.length, 1);
  assert.equal(state.seeds[0].id, "seed1");

  await assert.rejects(run("idea", repo, "   "), (e) => /Idea vacía/.test(e.stderr));
  // idea no admite simulación: se rechaza antes de escribir.
  await assert.rejects(
    execFileAsync(process.execPath, [runnerPath, "idea", repo, "x", "--dry"]),
    (e) => e.code === 2,
  );
});

test("seed rides the rounds: new -> planned (leaving plan) -> triaged (leaving grill), issue created once", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-seed-lifecycle-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const repo = join(tempDir, "repo");
  await mkdir(repo);
  const run = (...args) =>
    execFileAsync(process.execPath, [runnerPath, ...args], { env: ghEnv(tempDir) });
  const draftFile = join(repo, ".software-factory", "issues-draft.json");

  await run("init", repo, "--repo", "org/repo", "--rounds", "1");
  await run("start", repo);
  await run("idea", repo, "OAuth con Google");

  // discover
  let out = JSON.parse((await run("next", repo)).stdout);
  assert.equal(out.phase, "discover");
  for (const task of out.tasks) await run("complete", repo, task.id, "--force");

  // plan: seed sigue "new"; el work order menciona la idea. El "agente" escribe el draft.
  out = JSON.parse((await run("next", repo)).stdout);
  assert.equal(out.phase, "plan");
  assert.match(out.tasks[0].prompt, /OAuth con Google/);
  await writeFile(
    draftFile,
    JSON.stringify({
      issues: [
        {
          title: "OAuth con Google",
          body: "b",
          labels: ["user-idea"],
          origin: "user",
          seed_id: "seed1",
        },
      ],
    }),
  );
  await run("complete", repo, out.tasks[0].id, "--force");

  // salir de plan -> planned
  out = JSON.parse((await run("next", repo)).stdout);
  assert.equal(out.phase, "grill");
  assert.equal((await loadState(repo)).seeds[0].status, "planned");
  await run("complete", repo, out.tasks[0].id, "--force");

  // salir de grill -> triaged; la fase issues (mecánica) crea la issue con gh falso
  out = JSON.parse((await run("next", repo)).stdout);
  const state = await loadState(repo);
  assert.equal(state.seeds[0].status, "triaged");
  assert.ok(
    state.issues.some((i) => i.title === "OAuth con Google"),
    "la idea llegó a GitHub como issue",
  );

  // el ciclo termina sin duplicar la issue en rondas posteriores (rounds=1 -> done)
  let iterations = 0;
  while (out.status === "running" && iterations++ < 40) {
    for (const task of out.tasks || []) await run("complete", repo, task.id, "--force");
    out = JSON.parse((await run("next", repo)).stdout);
  }
  assert.equal(out.status, "done");
  const final = await loadState(repo);
  assert.equal(
    final.issues.filter((i) => i.title === "OAuth con Google").length,
    1,
    "la idea se creó una sola vez",
  );
});

test("a seed added after the plan work order waits for the next plan (cutoff guard)", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-seed-cutoff-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const repo = join(tempDir, "repo");
  await mkdir(repo);
  const run = (...args) =>
    execFileAsync(process.execPath, [runnerPath, ...args], { env: ghEnv(tempDir) });

  await run("init", repo, "--repo", "org/repo", "--rounds", "1");
  await run("start", repo);
  let out = JSON.parse((await run("next", repo)).stdout); // discover
  for (const task of out.tasks) await run("complete", repo, task.id, "--force");
  out = JSON.parse((await run("next", repo)).stdout); // plan emitido
  assert.equal(out.phase, "plan");
  const planTask = (await loadState(repo)).tasks.find((t) => t.phase === "plan");

  await new Promise((r) => setTimeout(r, 20)); // fuerza created_at estrictamente posterior
  await run("idea", repo, "idea tardía");

  await run("complete", repo, out.tasks[0].id, "--force");
  out = JSON.parse((await run("next", repo)).stdout); // avanza plan -> grill
  assert.equal(out.phase, "grill");
  const state = await loadState(repo);
  const late = state.seeds.find((s) => s.text === "idea tardía");
  assert.equal(late.status, "new", "la semilla posterior al plan no se marca como consumida");
  assert.ok(late.created_at > planTask.created_at);
});

test("canvas and UI wire add_idea to the idea action and render seeds", async () => {
  const ext = await readFile(join(extensionDir, "extension.mjs"), "utf8");
  assert.match(ext, /name: "add_idea"/);
  assert.match(ext, /applyAction\(repoDir, "idea"/);

  // El enrutado idea -> ideaRunnerArgs vive en service.mjs (lógica compartida).
  const svc = await readFile(join(extensionDir, "runner", "lib", "service.mjs"), "utf8");
  assert.match(svc, /actionName === "idea"[\s\S]{0,240}ideaRunnerArgs/);

  const app = await readFile(join(extensionDir, "app.mjs"), "utf8");
  assert.match(app, /ideaBtn[\s\S]{0,320}action\("add_idea"/);

  const doc = new FakeDocument(["status", "round", "pipeline", "tasks", "issues", "seeds"]);
  renderState(
    {
      status: "running",
      round: 1,
      max_rounds: 3,
      phase: "plan",
      tasks: [],
      issues: [],
      seeds: [{ id: "seed1", text: "modo oscuro", status: "new" }],
    },
    doc,
  );
  const seedEl = doc.getElementById("seeds").children[0].children[0];
  assert.equal(seedEl.textContent, "[new] modo oscuro");

  // doc sin contenedor #seeds (como el test de render previo) no debe romperse
  const minimal = new FakeDocument(["status", "round", "pipeline", "tasks", "issues"]);
  renderState(
    {
      status: "running",
      round: 1,
      max_rounds: 3,
      phase: "plan",
      tasks: [],
      issues: [],
      seeds: [{ text: "x" }],
    },
    minimal,
  );
});

test("updateState serializes contenders: all mutations survive and lock is released", async (t) => {
  const repo = await mkdtemp(join(tmpdir(), "sf-lock-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  await saveState(repo, { status: "idle", tasks: [], count: 0, canvas: 0 });
  // Contendores controlados: el lock los serializa, sin EPERM ni pérdida de escrituras.
  await Promise.all(
    Array.from({ length: 12 }, (_, i) =>
      updateState(repo, (s) => {
        if (i % 2) s.canvas++;
        else s.count++;
        return s;
      }),
    ),
  );
  const s = await loadState(repo);
  assert.equal(s.count, 6);
  assert.equal(s.canvas, 6);
  const names = await readdir(join(repo, ".software-factory"));
  assert.deepEqual(
    names.filter((n) => n.endsWith(".lock") || n.endsWith(".tmp")),
    [],
  );
});

test("withStateLock recovers stale lock and times out are not needed for free lock; mutate=false skips write", async (t) => {
  const repo = await mkdtemp(join(tmpdir(), "sf-lock2-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  await saveState(repo, { status: "idle" });
  const lock = `${paths(repo).state}.lock`;
  await writeFile(lock, "99999");
  const old = new Date(Date.now() - 120_000);
  const { utimes } = await import("node:fs/promises");
  await utimes(lock, old, old);
  await withStateLock(repo, async () => {});
  assert.equal(existsSync(lock), false);
  const before = await readFile(paths(repo).state, "utf8");
  await updateState(repo, () => false);
  assert.equal(await readFile(paths(repo).state, "utf8"), before);
  await assert.rejects(
    updateState(repo, () => {
      throw new Error("boom");
    }),
    /boom/,
  );
  assert.equal(existsSync(lock), false, "el lock se libera si mutate falla");
});

test("withStateLock no borra un lock que fue sustituido por otro proceso", async (t) => {
  const repo = await mkdtemp(join(tmpdir(), "sf-lock3-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  await saveState(repo, { status: "idle" });
  const lock = `${paths(repo).state}.lock`;
  await withStateLock(repo, async () => {
    // Simula que el lock se recuperó como huérfano y otro proceso creó el suyo.
    await writeFile(lock, "otro-proceso");
  });
  assert.equal(await readFile(lock, "utf8"), "otro-proceso", "no se pisa el lock ajeno");
});

test("asDepList normaliza escalares para que un campo mal formado no tumbe el grafo", async () => {
  const { asDepList, graphLayout, depsSatisfied, claimableIssues } =
    await import("../lib/graph.mjs");
  assert.deepEqual(asDepList(undefined), []);
  assert.deepEqual(asDepList(null), []);
  assert.deepEqual(asDepList(3), [3]);
  assert.deepEqual(asDepList(["#1", 2]), ["#1", 2]);
  const state = {
    issues: [
      { number: 1, title: "A", depends_on: [], wave: 0, delivery: { state: "merged" } },
      // `depends_on` escalar (estado editado a mano / legacy): antes lanzaba.
      { number: 2, title: "B", depends_on: 1, wave: 1 },
    ],
    tasks: [],
  };
  assert.doesNotThrow(() => graphLayout(state));
  assert.equal(depsSatisfied(state, state.issues[1]), true, "1 ya está entregada");
  assert.deepEqual(
    claimableIssues(state).map((i) => i.number),
    [2],
  );
});

test("graphLayout ignora un depends_on no numérico sin romper", async () => {
  const { graphLayout } = await import("../lib/graph.mjs");
  const state = {
    issues: [
      { number: 1, title: "A", depends_on: "basura", wave: 0 },
      { number: 2, title: "B", depends_on: [null, "x", 1], wave: 0 },
    ],
    tasks: [],
  };
  const layout = graphLayout(state);
  assert.equal(layout.nodes.length, 2);
  // Los refs basura se ignoran; el válido (1) sigue produciendo arista.
  assert.deepEqual(layout.edges, [{ from: 1, to: 2 }]);
});

test("crash mid-write leaves state.json parseable and writeWorkOrder is atomic", async (t) => {
  const repo = await mkdtemp(join(tmpdir(), "sf-crash-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const state = { status: "idle", repo_path: repo, round: 1, tasks: [] };
  await saveState(repo, state);
  const good = await readFile(paths(repo).state, "utf8");
  // Fallo simulado: un .tmp a medias (crash antes del rename) no afecta al state.
  await writeFile(`${paths(repo).state}.123.abc.tmp`, '{"status":"run');
  JSON.parse(await readFile(paths(repo).state, "utf8"));
  assert.equal(await readFile(paths(repo).state, "utf8"), good);
  const task = newTask(state, "discover", "t");
  await writeWorkOrder(task, "# orden\n");
  assert.equal(await readFile(task.prompt_file, "utf8"), "# orden\n");
  const src = await readFile(join(extensionDir, "runner", "lib", "state.mjs"), "utf8");
  assert.match(src, /atomicWrite\(task\.prompt_file/);
});

// ---------- #223: atomicWrite endurecido (modo 0o600 + limpieza de .tmp huérfanos) ----------

test("#223 atomicWrite deja state.json sin permisos de grupo/otros en POSIX", async (t) => {
  const repo = await mkdtemp(join(tmpdir(), "sf-mode-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  await saveState(repo, { status: "idle", repo_path: repo, round: 1, tasks: [] });
  // En Windows los bits de modo POSIX no son vinculantes (manda el ACL de NTFS); el
  // endurecimiento real ahí es una cortesía, así que solo verificamos el código.
  if (process.platform === "win32") {
    const src = await readFile(join(extensionDir, "runner", "lib", "state.mjs"), "utf8");
    assert.match(src, /writeFile\(tmp, data, \{ mode: 0o600 \}\)/);
    assert.match(src, /chmod\(tmp, 0o600\)/);
    return;
  }
  const st = await stat(paths(repo).state);
  assert.equal(st.mode & 0o077, 0, "state.json no debe dar permisos a grupo/otros");
  assert.equal(st.mode & 0o700, 0o600, "state.json debe quedar en 0600 para el owner");
});

test("#223 atomicWrite limpia .tmp huérfanos de procesos muertos sin tocar los vivos", async (t) => {
  const repo = await mkdtemp(join(tmpdir(), "sf-orphan-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const sfDir = join(repo, ".software-factory");
  await mkdir(sfDir, { recursive: true });
  await saveState(repo, { status: "idle", repo_path: repo, round: 1, tasks: [] });
  // Huérfano: pid imposible (proceso muerto) -> debe borrarse en la próxima escritura.
  const deadPid = 2_000_000_000;
  const orphan = `${paths(repo).state}.${deadPid}.dead.tmp`;
  await writeFile(orphan, '{"status":"run');
  // tmp de un proceso vivo AJENO -> NO debe borrarse. Se usa process.ppid (distinto del
  // propio) para que la protección pase por isPidAlive, no por el early-return de self.
  const foreignLive = `${paths(repo).state}.${process.ppid}.foreign.tmp`;
  await writeFile(foreignLive, "otro runner vivo");
  await saveState(repo, { status: "running", repo_path: repo, round: 1, tasks: [] });
  const names = await readdir(sfDir);
  assert.ok(!names.includes(basename(orphan)), "el .tmp huérfano (proceso muerto) se limpia");
  assert.ok(
    names.includes(basename(foreignLive)),
    "el .tmp de un proceso vivo ajeno se conserva (isPidAlive)",
  );
  await unlink(foreignLive).catch(() => {});
});

test("#223 cleanupStaleTmp barre pid vivos demasiado viejos (pid reciclado) y fresh se conserva", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "sf-recycle-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { utimes } = await import("node:fs/promises");
  const old = new Date(Date.now() - 5 * 60_000);
  // pid vivo (ppid) pero fichero viejo: no puede ser una escritura en curso -> se barre.
  const recycled = join(dir, `state.json.${process.ppid}.x.tmp`);
  await writeFile(recycled, "resto con pid reciclado");
  await utimes(recycled, old, old);
  // pid vivo (ppid) y fichero reciente: escritura concurrente legítima -> se conserva.
  const fresh = join(dir, `state.json.${process.ppid}.y.tmp`);
  await writeFile(fresh, "escritura en curso");
  await cleanupStaleTmp(dir, 60_000);
  assert.ok(!existsSync(recycled), "un tmp vivo demasiado viejo (pid reciclado) se limpia");
  assert.ok(existsSync(fresh), "un tmp vivo reciente (escritura en curso) se conserva");
});

test("#223 cleanupStaleTmp borra tmp sin pid reconocible solo si es viejo", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "sf-tmpage-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fresh = join(dir, "weirdfile.tmp");
  await writeFile(fresh, "x");
  await cleanupStaleTmp(dir, 60_000);
  assert.ok(existsSync(fresh), "un tmp reciente sin pid reconocible NO se borra");
  const old = new Date(Date.now() - 5 * 60_000);
  const { utimes } = await import("node:fs/promises");
  await utimes(fresh, old, old);
  await cleanupStaleTmp(dir, 60_000);
  assert.ok(!existsSync(fresh), "un tmp viejo sin pid reconocible SÍ se limpia");
});

// ---------- Ingesta del repo (continuar un repo "a medias") ----------

function makeRunGh(canned, calls = []) {
  return async (args) => {
    calls.push(args);
    if (args[0] === "issue" && args[1] === "list") return JSON.stringify(canned.issues ?? []);
    if (args[0] === "pr" && args[1] === "list") return JSON.stringify(canned.prs ?? []);
    if (args[0] === "project" && args[1] === "item-list")
      return JSON.stringify({ items: canned.project ?? [] });
    return "[]";
  };
}

test("readRepoInventory parses issues/PRs/project arrays from gh json", async () => {
  const calls = [];
  const state = { repo: "org/repo", repo_path: "/repo", project_id: "17", project_owner: "org" };
  const inv = await readRepoInventory(state, {
    runGh: makeRunGh(
      {
        issues: [{ number: 5, title: "Bug login", url: "u5", labels: [] }],
        prs: [
          {
            number: 9,
            title: "Add dark mode",
            url: "u9",
            labels: [],
            reviewDecision: "REVIEW_REQUIRED",
          },
        ],
        project: [{ id: "PVTI_1", content: { number: 5 } }],
      },
      calls,
    ),
  });
  assert.equal(inv.issues.length, 1);
  assert.equal(inv.issues[0].number, 5);
  assert.equal(inv.prs[0].number, 9);
  assert.equal(inv.project.length, 1);
  assert.equal(inv.notes, "");
  assert.ok(inv.fetched_at, "marca cuándo se tomó el snapshot");
  // project item-list usa el owner explícito del project
  const projCall = calls.find((c) => c[0] === "project");
  assert.ok(projCall.includes("org"), "usa project_owner si está definido");
});

// #292: el límite de 200 del inventario ya no es silencioso — cuando una fuente
// devuelve exactamente el límite, se anota el truncado en inv.notes.
test("readRepoInventory anota el truncado en notes al alcanzar el límite 200 (#292)", async () => {
  const bigIssues = Array.from({ length: 200 }, (_, k) => ({
    number: 1000 + k,
    title: `Issue ${k}`,
    url: `u${k}`,
    labels: [],
  }));
  const smallPrs = [
    { number: 9, title: "Add dark mode", url: "u9", labels: [], reviewDecision: "" },
  ];
  const state = { repo: "org/repo", repo_path: "/repo" };
  const inv = await readRepoInventory(state, {
    runGh: makeRunGh({ issues: bigIssues, prs: smallPrs }),
  });
  assert.equal(inv.issues.length, 200);
  assert.match(inv.notes, /issue list: límite de 200 alcanzado/);
  assert.ok(!inv.notes.includes("pr list: límite"), "PRs bajo el límite no anotan truncado");
});

test("readRepoInventory fetches Project items when project_id is a PVT_ node id (#268)", async () => {
  const calls = [];
  const state = {
    repo: "org/repo",
    repo_path: "/repo",
    project_id: "PVT_kwHOAIxCX84Bp5V5",
    project_owner: "org",
  };
  const inv = await readRepoInventory(state, {
    runGh: makeRunGh(
      {
        issues: [],
        prs: [],
        project: [
          { id: "PVTI_abc", content: { number: 42, title: "Test item" } },
          { id: "PVTI_def", content: { number: 99, title: "Another item" } },
        ],
      },
      calls,
    ),
  });
  assert.equal(inv.project.length, 2, "debe incluir los items del Project");
  assert.equal(inv.project[0].id, "PVTI_abc");
  assert.equal(inv.project[1].content.number, 99);
  const projCall = calls.find((c) => c[0] === "project" && c[1] === "item-list");
  assert.ok(projCall, "debe haber llamado a project item-list");
  assert.ok(projCall.includes("PVT_kwHOAIxCX84Bp5V5"), "usa el PVT_ id como argumento");
  assert.ok(projCall.includes("org"), "usa project_owner");
  assert.equal(inv.notes, "");
});

test("readRepoInventory is resilient: gh failures degrade to [] with a note, never throw", async () => {
  const state = { repo: "org/repo", repo_path: "/repo", project_id: null };
  const inv = await readRepoInventory(state, {
    runGh: async (args) => {
      if (args[0] === "issue") throw new Error("network down");
      return "{}"; // salida no-array (como el gh falso de tests) -> []
    },
  });
  assert.deepEqual(inv.issues, [], "fallo de gh -> [] en lugar de lanzar");
  assert.deepEqual(inv.prs, [], "salida basura -> []");
  assert.match(inv.notes, /issue list: network down/);
});

test("readRepoInventory throws only on invalid slug (intake catches it)", async () => {
  await assert.rejects(
    readRepoInventory({ repo: "not-a-slug", repo_path: "/repo" }, { runGh: async () => "[]" }),
    /repo GitHub válido/,
  );
});

test("createIssuesFromDraft adopts a draft item with a real number (no gh create, no duplicate)", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-adopt-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const repo = join(tempDir, "repo");
  await mkdir(join(repo, ".software-factory"), { recursive: true });
  await writeFile(
    join(repo, ".software-factory", "issues-draft.json"),
    JSON.stringify({ issues: [{ title: "Terminar la feature X", body: "b", number: 55 }] }),
  );
  const state = { repo_path: repo, repo: "org/repo", project_id: null, issues: [], notes: "" };
  const calls = [];
  const created = await createIssuesFromDraft(state, {
    runGh: async (args) => {
      calls.push(args);
      return "https://github.com/org/repo/issues/999";
    },
    persistState: async () => {},
  });
  assert.equal(created.length, 1);
  assert.equal(created[0].adopted, true);
  assert.equal(created[0].number, 55);
  assert.equal(state.issues.length, 1);
  assert.equal(state.issues[0].number, 55);
  assert.equal(state.issues[0].adopted, true);
  // NUNCA se llamó a gh issue create (la issue ya existe)
  assert.ok(
    calls.every((c) => !(c[0] === "issue" && c[1] === "create")),
    "adoptar no crea una issue nueva",
  );
});

test("createIssuesFromDraft skips adopting a number already tracked", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-adopt-dup-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const repo = join(tempDir, "repo");
  await mkdir(join(repo, ".software-factory"), { recursive: true });
  await writeFile(
    join(repo, ".software-factory", "issues-draft.json"),
    JSON.stringify({ issues: [{ title: "Ya seguida", body: "b", number: 55 }] }),
  );
  const state = {
    repo_path: repo,
    repo: "org/repo",
    project_id: null,
    notes: "",
    issues: [{ title: "Ya seguida (distinto título)", url: "u", number: 55 }],
  };
  const calls = [];
  const created = await createIssuesFromDraft(state, {
    runGh: async (args) => {
      calls.push(args);
      return "https://github.com/org/repo/issues/999";
    },
    persistState: async () => {},
  });
  assert.equal(created.length, 0, "no se re-adopota un número ya presente");
  assert.equal(state.issues.length, 1);
});

test("createIssuesFromDraft adoption in dry-run previews only, no gh, no state mutation", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-adopt-dry-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const repo = join(tempDir, "repo");
  await mkdir(join(repo, ".software-factory"), { recursive: true });
  await writeFile(
    join(repo, ".software-factory", "issues-draft.json"),
    JSON.stringify({ issues: [{ title: "Adoptar en seco", body: "b", number: 77 }] }),
  );
  const state = { repo_path: repo, repo: "org/repo", project_id: null, issues: [], notes: "" };
  const calls = [];
  const created = await createIssuesFromDraft(state, {
    dryRun: true,
    runGh: async (args) => {
      calls.push(args);
      return "https://github.com/org/repo/issues/1";
    },
    persistState: async () => {},
  });
  assert.equal(created[0].adopted, true);
  assert.equal(created[0].dry, true);
  assert.equal(created[0].number, 77);
  assert.deepEqual(calls, [], "dry-run no invoca gh");
  assert.equal(state.issues.length, 0, "dry-run no muta state.issues");
});

test("intakeRunnerArgs builds the intake command", () => {
  assert.deepEqual(intakeRunnerArgs("/some/repo"), ["intake", "/some/repo"]);
});

test("intake command stores inventory in state (fake gh yields empty arrays)", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-intake-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const repo = join(tempDir, "repo");
  await mkdir(repo);
  const run = (...args) =>
    execFileAsync(process.execPath, [runnerPath, ...args], { env: ghEnv(tempDir) });

  await run("init", repo, "--repo", "org/repo");
  const out = JSON.parse((await run("intake", repo)).stdout);
  assert.equal(out.ok, true);
  assert.equal(out.inventory.issues, 0);
  assert.equal(out.inventory.prs, 0);

  const state = await loadState(repo);
  assert.ok(state.inventory, "state.inventory queda persistido");
  assert.deepEqual(state.inventory.issues, []);
  // intake sí llamó a gh (issue list + pr list)
  const calls = await ghCalls(join(tempDir, "gh-calls.log"));
  assert.ok(
    calls.some((c) => c[0] === "issue" && c[1] === "list"),
    "intake consulta issues abiertas",
  );
  assert.ok(
    calls.some((c) => c[0] === "pr" && c[1] === "list"),
    "intake consulta PRs abiertas",
  );

  // intake escribe estado: rechaza --dry igual que idea
  await assert.rejects(
    execFileAsync(process.execPath, [runnerPath, "intake", repo, "--dry"], { env: ghEnv(tempDir) }),
    (e) => e.code === 2,
  );
});

test("#267: entering each phase refreshes the inventory (fake gh), --no-intake and dry-run skip it", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-intake-phase-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const repo = join(tempDir, "repo");
  await mkdir(repo);
  const logPath = join(tempDir, "gh-calls.log");
  const eventsFile = join(repo, ".software-factory", "events.log");
  const run = (...args) =>
    execFileAsync(process.execPath, [runnerPath, ...args], { env: ghEnv(tempDir) });

  await run("init", repo, "--repo", "org/repo", "--rounds", "3");
  await run("start", repo);
  assert.equal((await loadState(repo)).inventory, null, "start por sí solo no ingesta nada");
  assert.equal((await ghCalls(logPath)).length, 0, "init/start no invoca gh");

  // discover -> plan: el advance refresca el inventory.
  const a1 = JSON.parse((await run("advance", repo)).stdout);
  assert.equal(a1.to, "plan");
  assert.ok(a1.advanced);
  assert.ok((await loadState(repo)).inventory, "entrar en plan refresca el inventory");
  let calls = await ghCalls(logPath);
  assert.ok(
    calls.some((c) => c[0] === "issue" && c[1] === "list") &&
      calls.some((c) => c[0] === "pr" && c[1] === "list"),
  );
  assert.match(await readFile(eventsFile, "utf8"), /intake fase plan \(round 1\)/);

  // plan -> grill: refresco normal.
  const a2 = JSON.parse((await run("advance", repo)).stdout);
  assert.equal(a2.to, "grill");
  const callsAfterGrill = (await ghCalls(logPath)).length;
  assert.ok(callsAfterGrill > calls.length, "plan→grill refresca");

  // grill -> issues con --no-intake: el refresh se omite.
  const a3 = JSON.parse((await run("advance", repo, "--no-intake")).stdout);
  assert.equal(a3.to, "issues");
  assert.equal(
    (await ghCalls(logPath)).length,
    callsAfterGrill,
    "--no-intake omite el refresh al entrar en issues",
  );

  // issues -> implement sin flag: refresca (crea issues del draft y avanza).
  const a4 = JSON.parse((await run("advance", repo)).stdout);
  assert.equal(a4.to, "implement");
  assert.ok(
    (await ghCalls(logPath)).length > callsAfterGrill,
    "issues→implement refresca el inventory",
  );
  assert.match(await readFile(eventsFile, "utf8"), /intake fase implement/);

  // implement -> review: refresca de nuevo.
  const a5 = JSON.parse((await run("advance", repo)).stdout);
  assert.equal(a5.to, "review");
  assert.match(await readFile(eventsFile, "utf8"), /intake fase review/);

  // dry-run: no invoca gh.
  const callsBeforeDry = (await ghCalls(logPath)).length;
  const dryOut = JSON.parse((await run("advance", repo, "--dry-run")).stdout);
  assert.equal(dryOut.dryRun, true);
  assert.equal((await ghCalls(logPath)).length, callsBeforeDry, "el dry-run no invoca gh");
});

test("discoverPrompt folds in the inventory when present and hints intake when absent", () => {
  const task = {
    round: 1,
    id: "r1-discover-01",
    result_file: "/repo/.software-factory/results/r1-discover-01.md",
  };
  const withInv = discoverPrompt(
    {
      repo: "org/repo",
      repo_path: "/repo",
      round: 1,
      inventory: {
        issues: [{ number: 5, title: "Bug login" }],
        prs: [{ number: 9, title: "Dark mode" }],
        project: [],
        notes: "",
      },
    },
    task,
  );
  assert.match(withInv, /TRABAJO YA ABIERTO/);
  assert.match(withInv, /#5 Bug login/);
  assert.match(withInv, /PR #9 Dark mode|PRs abiertas/);
  assert.match(withInv, /cerrar|avanzar/i);

  const noInv = discoverPrompt(
    { repo: "org/repo", repo_path: "/repo", round: 1, inventory: null },
    task,
  );
  assert.match(noInv, /intake/, "sin inventario sugiere ejecutar intake");
});

test("planPrompt dedups against inventory and explains adoption via number", () => {
  const state = {
    repo: "org/repo",
    repo_path: "/repo",
    round: 1,
    tasks: [],
    inventory: {
      issues: [{ number: 5, title: "Bug login" }],
      prs: [{ number: 9, title: "Dark mode" }],
      project: [],
      notes: "",
    },
  };
  const prompt = planPrompt(state, { round: 1 });
  assert.match(prompt, /TRABAJO ABIERTO EXISTENTE/);
  assert.match(prompt, /#5 Bug login/);
  assert.match(prompt, /"number"/, "explica el campo number para adoptar");
  assert.match(prompt, /NO crees|no recrees|NUNCA pongas/i);

  const noInv = planPrompt(
    { repo: "org/repo", repo_path: "/repo", round: 1, tasks: [], inventory: null },
    { round: 1 },
  );
  assert.doesNotMatch(noInv, /TRABAJO ABIERTO EXISTENTE/);
});

test("canvas and UI wire run_intake to the intake action and render inventory", async () => {
  const ext = await readFile(join(extensionDir, "extension.mjs"), "utf8");
  assert.match(ext, /name: "run_intake"/);
  assert.match(ext, /applyAction\(repoFrom\(input\), "intake"\)/);

  // Arquitectura cliente fino (#40): el dispatch de "intake" vive en service.mjs.
  const service = await readFile(join(extensionDir, "runner", "lib", "service.mjs"), "utf8");
  assert.match(service, /actionName === "intake"[\s\S]{0,240}intakeRunnerArgs/);

  const app = await readFile(join(extensionDir, "app.mjs"), "utf8");
  assert.match(app, /intakeBtn[\s\S]{0,120}action\("run_intake"/);

  const doc = new FakeDocument(["status", "round", "pipeline", "tasks", "issues", "inventory"]);
  renderState(
    {
      status: "running",
      round: 1,
      max_rounds: 3,
      phase: "discover",
      tasks: [],
      issues: [],
      inventory: { issues: [{ number: 5, title: "Bug login" }], prs: [], project: [], notes: "" },
    },
    doc,
  );
  const head = doc.getElementById("inventory").children[0];
  assert.match(head.textContent, /Issues abiertas: 1/);
  assert.equal(doc.getElementById("inventory").children[1].textContent, "#5 Bug login");

  // doc sin contenedor #inventory no debe romperse
  const minimal = new FakeDocument(["status", "round", "pipeline", "tasks", "issues"]);
  renderState(
    {
      status: "running",
      round: 1,
      max_rounds: 3,
      phase: "discover",
      tasks: [],
      issues: [],
      inventory: { issues: [{ number: 1, title: "x" }] },
    },
    minimal,
  );
  // inventory null muestra el vacío
  const emptyDoc = new FakeDocument([
    "status",
    "round",
    "pipeline",
    "tasks",
    "issues",
    "inventory",
  ]);
  renderState(
    {
      status: "running",
      round: 1,
      max_rounds: 3,
      phase: "discover",
      tasks: [],
      issues: [],
      inventory: null,
    },
    emptyDoc,
  );
});

// ---------- #27: reintentos de creacion de issues y gating de la fase ----------

test("#27: un fallo transitorio se reintenta en la siguiente pasada sin reset manual", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-27-transient-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  await mkdir(join(tempDir, ".software-factory"));
  await writeFile(
    join(tempDir, ".software-factory", "issues-draft.json"),
    JSON.stringify({
      issues: [{ title: "Alpha" }],
    }),
  );
  const state = { repo_path: tempDir, repo: "org/repo", project_id: "", issues: [] };
  let ghDown = true;
  const titlesTried = [];
  const runGh = async (args) => {
    if (args[0] !== "issue") return "{}";
    const title = args[args.indexOf("--title") + 1];
    titlesTried.push(title);
    if (ghDown) throw new Error("HTTP 502 Bad Gateway: temporarily unavailable");
    return "https://github.com/org/repo/issues/7";
  };
  const first = await createIssuesFromDraft(state, { runGh });
  assert.equal(first.length, 0);
  assert.equal(first.failures.length, 1);
  assert.equal(first.failures[0].transient, true);
  assert.equal(first.failures[0].attempts, 1);
  assert.equal(state.issue_failures.Alpha.attempts, 1);
  assert.equal(state.issue_failures.Alpha.transient, true);
  ghDown = false;
  const second = await createIssuesFromDraft(state, { runGh });
  assert.deepEqual(
    titlesTried,
    ["Alpha", "Alpha"],
    "el transitorio se reintenta sin borrar el registro",
  );
  assert.deepEqual(
    second.map((i) => i.title),
    ["Alpha"],
  );
  assert.equal(state.issue_failures.Alpha, undefined, "el registro se limpia al tener exito");
});

test("#27: un fallo determinista no se re-ejecuta en bucle", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-27-deterministic-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  await mkdir(join(tempDir, ".software-factory"));
  await writeFile(
    join(tempDir, ".software-factory", "issues-draft.json"),
    JSON.stringify({
      issues: [{ title: "Alpha" }],
    }),
  );
  const state = { repo_path: tempDir, repo: "org/repo", project_id: "", issues: [] };
  let calls = 0;
  const runGh = async () => {
    calls += 1;
    throw new Error("error: gh auth could not complete");
  };
  const first = await createIssuesFromDraft(state, { runGh });
  assert.equal(first.failures[0].transient, false);
  const second = await createIssuesFromDraft(state, { runGh });
  assert.equal(second.failures.length, 1);
  assert.equal(second.failures[0].skipped, true);
  assert.equal(calls, 1, "el determinista no vuelve a llamar a gh");
  assert.match(state.notes, /determinista/);
});

test("#27: un transitorio se agota tras 3 intentos y queda como skip registrado", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-27-exhaust-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  await mkdir(join(tempDir, ".software-factory"));
  await writeFile(
    join(tempDir, ".software-factory", "issues-draft.json"),
    JSON.stringify({
      issues: [{ title: "Alpha" }],
    }),
  );
  const state = { repo_path: tempDir, repo: "org/repo", project_id: "", issues: [] };
  let calls = 0;
  const runGh = async () => {
    calls += 1;
    throw new Error("429 Too Many Requests: secondary rate limit");
  };
  for (let pass = 1; pass <= 3; pass += 1) {
    const r = await createIssuesFromDraft(state, { runGh });
    assert.equal(r.failures[0].skipped, undefined, `pasada ${pass} debe reintentar`);
    assert.equal(r.failures[0].attempts, pass);
  }
  const fourth = await createIssuesFromDraft(state, { runGh });
  assert.equal(fourth.failures[0].skipped, true, "agotado: se salta sin llamar a gh");
  assert.equal(fourth.failures[0].transient, true);
  assert.equal(calls, 3, "maximo 3 intentos por firma");
  assert.match(state.notes, /transitorio, intento 3\/3/);
});

test("#27: clasificacion transitorio vs determinista", () => {
  assert.ok(isTransientIssueError(new Error("HTTP 502 Bad Gateway")));
  assert.ok(
    isTransientIssueError({
      message: "Command failed: gh issue create",
      stderr: "429: secondary rate limit",
    }),
  );
  assert.ok(isTransientIssueError(new Error("socket hang up")));
  assert.ok(isTransientIssueError(new Error("golang.org net timeout: context deadline exceeded")));
  assert.ok(!isTransientIssueError(new Error("error: gh auth could not complete")));
  assert.ok(!isTransientIssueError("salida de gh issue create no utilizable para Alpha"));
});

// ---------- #221: issue_failures sobrevive la redaccion de claves en state.json ----------

test("#221: el loop-guard determinista sigue activo tras reload con titulo redactable", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-221-guard-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  await mkdir(join(tempDir, ".software-factory"));
  // Titulo con PAT falso: writeStateUnlocked redacta la CLAVE al persistir
  // (out[redactSecrets(k)]), asi que la lookup por titulo crudo fallaba post-reload.
  const title = `Fix ghp_${"a".repeat(36)} leak`;
  const key = failureKey(title);
  assert.notEqual(key, title, "precondicion: el patron cambia el titulo al redactar");
  await writeFile(
    join(tempDir, ".software-factory", "issues-draft.json"),
    JSON.stringify({ issues: [{ title }] }),
  );
  const state = { repo_path: tempDir, repo: "org/repo", project_id: "", issues: [] };
  let calls = 0;
  const runGh = async () => {
    calls += 1;
    throw new Error("error: gh auth could not complete"); // determinista
  };
  const first = await createIssuesFromDraft(state, {
    runGh,
    persistState: () => saveState(tempDir, state),
  });
  assert.equal(first.failures[0].skipped, undefined);
  const onDisk = JSON.parse(await readFile(paths(tempDir).state, "utf8"));
  assert.deepEqual(
    Object.keys(onDisk.issue_failures),
    [key],
    "la clave persistida es la normalizada",
  );

  // Reload desde disco y segunda pasada: el loop-guard debe seguir saltandose el item.
  const reloaded = await loadState(tempDir);
  const second = await createIssuesFromDraft(reloaded, {
    runGh,
    persistState: () => saveState(tempDir, reloaded),
  });
  assert.equal(calls, 1, "el determinista no vuelve a llamar a gh tras el reload");
  assert.equal(second.failures[0].skipped, true);
  assert.equal(second.failures[0].attempts, 1);
});

test("#221: el delete post-exito de issue_failures es efectivo tras reload", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-221-delete-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  await mkdir(join(tempDir, ".software-factory"));
  const title = `Rotate ghp_${"b".repeat(36)} token`;
  const key = failureKey(title);
  await writeFile(
    join(tempDir, ".software-factory", "issues-draft.json"),
    JSON.stringify({ issues: [{ title }] }),
  );
  const state = { repo_path: tempDir, repo: "org/repo", project_id: "", issues: [] };
  const transientGh = async () => {
    throw new Error("429 Too Many Requests: secondary rate limit");
  };
  const first = await createIssuesFromDraft(state, {
    runGh: transientGh,
    persistState: () => saveState(tempDir, state),
  });
  assert.equal(first.failures[0].transient, true);
  assert.equal(first.failures[0].attempts, 1);

  // Reload y pasada con exito: el registro debe borrarse tambien EN DISCO
  // (antes del fix el delete por titulo crudo era noop y la entrada sobrevivía).
  const reloaded = await loadState(tempDir);
  const okGh = async () => "https://github.com/org/repo/issues/7";
  const second = await createIssuesFromDraft(reloaded, {
    runGh: okGh,
    persistState: () => saveState(tempDir, reloaded),
  });
  assert.equal(second.failures.length, 0, "el transitorio pendiente se reintenta y tiene exito");
  assert.equal(reloaded.issue_failures[key], undefined, "el registro se limpia al tener exito");
  const onDisk = JSON.parse(await readFile(paths(tempDir).state, "utf8"));
  assert.equal(onDisk.issue_failures[key], undefined, "la limpieza llega a state.json tras reload");
});

test("#221: titulos que colisionan al redactar tienen registros independientes", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-221-collide-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  await mkdir(join(tempDir, ".software-factory"));
  // redactSecrets no es inyectiva: ambos titulos colapsan a "Fix [REDACTED] leak".
  // Cada item debe tener su propio registro en issue_failures: el exito de t2 no
  // borra el fallo de t1, y el loop-guard de t1 no se salta a t2.
  const t1 = `Fix ghp_${"a".repeat(36)} leak`;
  const t2 = `Fix ghp_${"b".repeat(36)} leak`;
  assert.equal(redactSecrets(t1), redactSecrets(t2), "precondicion: colisionan al redactar");
  const k1 = failureKey(t1);
  const k2 = failureKey(t2);
  assert.notEqual(k1, k2, "failureKey desambigua con el digest del titulo crudo");
  await writeFile(
    join(tempDir, ".software-factory", "issues-draft.json"),
    JSON.stringify({ issues: [{ title: t1 }, { title: t2 }] }),
  );
  const state = { repo_path: tempDir, repo: "org/repo", project_id: "", issues: [] };
  const failFirstOnly = async (args) => {
    if (args.includes(t1)) throw new Error("error: gh auth could not complete"); // determinista
    return "https://github.com/org/repo/issues/9";
  };
  const first = await createIssuesFromDraft(state, {
    runGh: failFirstOnly,
    persistState: () => saveState(tempDir, state),
  });
  assert.equal(first.failures.length, 1);
  assert.equal(first.failures[0].title, t1);
  const reloaded = await loadState(tempDir);
  assert.ok(reloaded.issue_failures[k1], "el registro de t1 sobrevive el reload");
  assert.equal(reloaded.issue_failures[k2], undefined, "t2 tuvo exito y no dejo registro");

  // Segunda pasada tras reload: t1 se sigue saltando (loop-guard intacto) y t2 no
  // se ve afectado por el registro de t1 (volveria a crearse si se reintentara).
  let calls = 0;
  const okSecond = async (args) => {
    // Solo contar llamadas `issue create` (el loop-guard de #221 las ignora);
    // main tiene syncNativeDependencies que agrega llamadas gh api extra.
    if (args[0] === "issue" && args[1] === "create") calls += 1;
    if (args.includes(t1)) throw new Error("no deberia llamarse para t1");
    return "https://github.com/org/repo/issues/10";
  };
  const second = await createIssuesFromDraft(reloaded, {
    runGh: okSecond,
    persistState: () => saveState(tempDir, reloaded),
  });
  assert.equal(second.failures.length, 1, "t1 sigue en loop-guard");
  assert.equal(second.failures[0].skipped, true);
  assert.equal(second.failures[0].title, t1);
  // El exito de t2 no debe borrar el registro de t1 (colision habria hecho noop cruzado).
  assert.ok(reloaded.issue_failures[k1], "el exito de t2 no borra el registro de t1");
  assert.equal(calls, 1, "solo t2 vuelve a gh; t1 se salta por su propio registro");
});

test("#221: titulo acabado en clave=valor mantiene su clave estable tras reload", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-221-kv-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  await mkdir(join(tempDir, ".software-factory"));
  // El patron kv de #190 retiene "clave=" y consume todo el valor sin whitespace:
  // un sufijo "#digest" pegado a un titulo acabado en "token=..." se lo tragaba.
  const title = "Rotate token=Abcdef123456"; // valor falso
  const key = failureKey(title);
  assert.notEqual(key, title, "precondicion: el patron kv altera el titulo al redactar");
  assert.equal(redactSecrets(key), key, "precondicion: la clave es punto fijo del embudo");
  await writeFile(
    join(tempDir, ".software-factory", "issues-draft.json"),
    JSON.stringify({ issues: [{ title }] }),
  );
  const state = { repo_path: tempDir, repo: "org/repo", project_id: "", issues: [] };
  let calls = 0;
  const runGh = async () => {
    calls += 1;
    throw new Error("error: gh auth could not complete"); // determinista
  };
  await createIssuesFromDraft(state, { runGh, persistState: () => saveState(tempDir, state) });
  const onDisk = JSON.parse(await readFile(paths(tempDir).state, "utf8"));
  assert.deepEqual(
    Object.keys(onDisk.issue_failures),
    [key],
    "la clave persistida conserva el digest",
  );
  const reloaded = await loadState(tempDir);
  const second = await createIssuesFromDraft(reloaded, {
    runGh,
    persistState: () => saveState(tempDir, reloaded),
  });
  assert.equal(calls, 1, "el loop-guard sigue vivo tras reload con titulo kv");
  assert.equal(second.failures[0].skipped, true);
});

test("#221: registros legacy con clave redactada se migran a la clave con digest", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-221-legacy-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  await mkdir(join(tempDir, ".software-factory"));
  const title = "Fix ghp_" + "a".repeat(36) + " leak";
  const legacyKey = redactSecrets(title); // forma pre-fix (y punto fijo del embudo)
  const key = failureKey(title);
  assert.notEqual(key, legacyKey, "precondicion: la forma nueva anade digest");
  await writeFile(
    join(tempDir, ".software-factory", "issues-draft.json"),
    JSON.stringify({ issues: [{ title }] }),
  );
  // Estado como lo dejaria la version anterior: clave redactada, firma de JSON crudo.
  const state = {
    repo_path: tempDir,
    repo: "org/repo",
    project_id: "",
    issues: [],
    issue_failures: {
      [legacyKey]: {
        signature: JSON.stringify(["issue", "create", "--title", title]),
        error: "boom",
        transient: false,
        attempts: 3,
        last_at: new Date().toISOString(),
      },
    },
  };
  let calls = 0;
  const runGh = async () => {
    calls += 1;
    throw new Error("error: gh auth could not complete");
  };
  const first = await createIssuesFromDraft(state, {
    runGh,
    persistState: () => saveState(tempDir, state),
  });
  assert.equal(calls, 1, "la firma legacy descasada cuesta un unico reintento");
  assert.equal(first.failures[0].skipped, undefined);
  assert.equal(state.issue_failures[legacyKey], undefined, "la clave legacy no queda huerfana");
  assert.ok(state.issue_failures[key], "el registro vive ahora bajo la clave con digest");
  const onDisk = JSON.parse(await readFile(paths(tempDir).state, "utf8"));
  assert.deepEqual(Object.keys(onDisk.issue_failures), [key], "la migracion llega a state.json");
  // Pasada tras reload: con firma ya coincidente, el determinista se salta (no reintentos infinitos).
  const reloaded = await loadState(tempDir);
  const second = await createIssuesFromDraft(reloaded, {
    runGh,
    persistState: () => saveState(tempDir, reloaded),
  });
  assert.equal(calls, 1, "tras migrar, el loop-guard determinista vuelve a ser efectivo");
  assert.equal(second.failures[0].skipped, true);
});

test("#27 e2e: la fase issues se bloquea con fallo transitorio y avanza al reintentar con exito", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-27-e2e-flaky-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const repo = join(tempDir, "repo");
  await mkdir(repo);
  const logPath = join(tempDir, "gh-calls.log");
  const run = (...args) =>
    execFileAsync(process.execPath, [runnerPath, ...args], { env: ghEnv(tempDir, "flaky-502") });
  await run("init", repo, "--repo", "org/repo", "--rounds", "1");
  await run("start", repo);
  await writeFile(
    join(repo, ".software-factory", "issues-draft.json"),
    JSON.stringify({
      issues: [{ title: "Alpha" }],
    }),
  );
  let out = JSON.parse((await run("next", repo)).stdout);
  let sawBlocked = false;
  let guard = 0;
  while (out.status === "running" && guard++ < 40) {
    if (out.advance?.blocked?.reason === "issue_creation_retry") sawBlocked = true;
    if (out.phase === "implement") break;
    for (const task of out.tasks || []) await run("complete", repo, task.id, "--force");
    out = JSON.parse((await run("next", repo)).stdout);
  }
  assert.ok(sawBlocked, "la primera pasada con 502 debe bloquear el avance");
  assert.equal(out.phase, "implement", "tras el reintento exitoso la fabrica avanza");
  const st = await loadState(repo);
  assert.deepEqual(
    st.issues.map((i) => i.title),
    ["Alpha"],
  );
  assert.equal(st.issue_failures.Alpha, undefined);
  const creates = (await ghCalls(logPath)).filter((a) => a[0] === "issue" && a[1] === "create");
  assert.equal(creates.length, 2, "exactamente 1 fallo + 1 exito, sin spam de gh");
});

test("#27 e2e: draft 100% fallido (determinista) no llega a implement con work orders fantasma", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-27-e2e-fail-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const repo = join(tempDir, "repo");
  await mkdir(repo);
  const logPath = join(tempDir, "gh-calls.log");
  const run = (...args) =>
    execFileAsync(process.execPath, [runnerPath, ...args], { env: ghEnv(tempDir, "fail") });
  await run("init", repo, "--repo", "org/repo", "--rounds", "1");
  await run("start", repo);
  await writeFile(
    join(repo, ".software-factory", "issues-draft.json"),
    JSON.stringify({
      issues: [{ title: "Alpha" }],
    }),
  );
  let out = JSON.parse((await run("next", repo)).stdout);
  let sawBlocked = false;
  let guard = 0;
  while (out.status === "running" && guard++ < 40) {
    if (out.advance?.blocked?.reason === "issue_creation_retry") sawBlocked = true;
    if (out.phase === "implement") break;
    for (const task of out.tasks || []) await run("complete", repo, task.id, "--force");
    out = JSON.parse((await run("next", repo)).stdout);
  }
  assert.ok(sawBlocked, "el fallo nuevo bloquea la primera pasada");
  assert.ok(
    out.advance?.failures?.every((f) => f.skipped),
    "al avanzar, todos los fallos quedan registrados como skip",
  );
  const st = await loadState(repo);
  assert.equal(st.issues.length, 0);
  assert.equal(
    st.tasks.filter((x) => x.phase === "implement").length,
    0,
    "cero issues = cero work orders de implement",
  );
  assert.match(st.notes, /determinista/);
  const creates = (await ghCalls(logPath)).filter((a) => a[0] === "issue" && a[1] === "create");
  assert.equal(creates.length, 1, "el determinista nunca se re-ejecuta");
});

// ── #126: gate issues-phase excluye solo lo skipped (los transitorios no-skipped bloquean) ──

test("#126: un transitorio no-skipped bloquea la fase y, al agotarse (skipped), la fase avanza", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-126-gate-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const repo = join(tempDir, "repo");
  await mkdir(repo);
  const run = (...args) =>
    execFileAsync(process.execPath, [runnerPath, ...args], { env: ghEnv(tempDir, "transient") });
  await run("init", repo, "--repo", "org/repo", "--rounds", "1");
  await run("start", repo);
  await writeFile(
    join(repo, ".software-factory", "issues-draft.json"),
    JSON.stringify({
      issues: [{ title: "Alpha" }],
    }),
  );
  // Estado fijo en la fase issues, sin tareas abiertas: cada `next` invoca el gate.
  const st = await loadState(repo);
  st.phase = "issues";
  st.tasks = [];
  await saveState(repo, st);

  // Pasada 1: fallo transitorio NO descartado -> el gate lo cuenta como retryable y
  // la fase NO avanza (regresión #126: filtrar por f.transient aqui permitiria avanzar).
  const first = JSON.parse((await run("next", repo)).stdout);
  assert.equal(first.phase, "issues", "un transitorio no-skipped debe bloquear el avance");
  assert.equal(first.advance?.blocked?.reason, "issue_creation_retry");
  assert.equal(first.advance.failures[0].transient, true);
  assert.equal(first.advance.failures[0].skipped, undefined, "no está descartado: sigue pendiente");

  // El transitorio se reintenta en pasadas sucesivas y sigue bloqueando hasta agotarse.
  let out = first;
  let guard = 0;
  while (out.phase === "issues" && guard++ < 10) {
    out = JSON.parse((await run("next", repo)).stdout);
  }
  // Al agotarse los intentos el fallo queda skipped: excluido SOLO por serlo, el gate
  // libera la fase y la fabrica avanza (fail-fast sostenido, no avance silencioso).
  assert.notEqual(out.phase, "issues", "tras agotar el transitorio (skipped) la fase avanza");
  assert.equal(out.advance?.blocked, undefined, "sin retryable no hay bloqueo");
});

// ── #33: bucle de feedback de PRs ────────────────────────────────────────────

async function driveToImplementTask(run, repo) {
  await writeFile(
    join(repo, ".software-factory", "issues-draft.json"),
    JSON.stringify({ issues: [{ title: "Alpha" }] }),
  );
  let out = JSON.parse((await run("next", repo)).stdout);
  let iterations = 0;
  while (!(out.phase === "implement" && (out.tasks || []).length === 1) && iterations++ < 30) {
    for (const task of out.tasks || []) await run("complete", repo, task.id, "--force");
    out = JSON.parse((await run("next", repo)).stdout);
  }
  assert.equal(out.phase, "implement", "el ciclo debía llegar a implement con 1 tarea");
  return out.tasks[0];
}

test("sf pr valida entradas, deriva URLs y es idempotente por numero de PR (#33)", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-pr-cmd-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const repo = join(tempDir, "repo");
  await mkdir(repo);
  const run = (...args) =>
    execFileAsync(process.execPath, [runnerPath, ...args], { env: ghEnv(tempDir) });

  await run("init", repo, "--repo", "org/repo", "--rounds", "1");
  await run("start", repo);
  const impl = await driveToImplementTask(run, repo);

  await assert.rejects(
    run("pr", repo, "no-existe", "https://github.com/org/repo/pull/9"),
    (error) => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, /no existe/);
      return true;
    },
    "taskId desconocido debe fallar",
  );
  await assert.rejects(
    run("pr", repo, impl.id, "no-es-un-pr"),
    (error) => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, /No puedo extraer el número de PR/);
      return true;
    },
    "sin numero extraible debe fallar",
  );
  await assert.rejects(
    run("pr", repo, impl.id),
    (error) => {
      assert.equal(error.code, 2);
      return true;
    },
    "faltan argumentos",
  );

  const bare = JSON.parse((await run("pr", repo, impl.id, "42")).stdout);
  assert.equal(bare.ok, true);
  assert.equal(bare.pr.number, 42);
  assert.equal(
    bare.pr.url,
    "https://github.com/org/repo/pull/42",
    "numero suelto deriva la URL con state.repo",
  );

  const re = JSON.parse(
    (await run("pr", repo, impl.id, "https://github.com/org/repo/pull/42?focused=1")).stdout,
  );
  assert.equal(re.prs, 1, "re-registrar el mismo numero no duplica state.prs");
  assert.equal(
    re.pr.url,
    "https://github.com/org/repo/pull/42",
    "la URL limpia sustituye a la anterior",
  );

  const st = await loadState(repo);
  assert.equal(st.prs.length, 1);
  assert.equal(st.prs[0].round, 1);
  assert.equal(st.prs[0].task_id, impl.id);
  const tImpl = st.tasks.find((x) => x.id === impl.id);
  assert.equal(tImpl.meta.pr.number, 42, "task.meta.pr queda registrado");
  const events = await readFile(join(repo, ".software-factory", "events.log"), "utf8");
  assert.match(events, /PR #42 registrado/);
});

test("sf pr avisa cuando se ejecuta fuera de la fase implement (#127)", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-pr-phase-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const repo = join(tempDir, "repo");
  await mkdir(repo);
  const run = (...args) =>
    execFileAsync(process.execPath, [runnerPath, ...args], { env: ghEnv(tempDir) });

  await run("init", repo, "--repo", "org/repo", "--rounds", "1");
  await run("start", repo);
  // Estado tras start: fase discover (no implement), con una task de auditoria viva.
  const st0 = await loadState(repo);
  assert.notEqual(st0.phase, "implement", "precondicion: la fase inicial no es implement");
  const task = st0.tasks.find((x) => x.phase === st0.phase);
  assert.ok(task, "debe existir una task en la fase actual");

  const out = JSON.parse(
    (await run("pr", repo, task.id, "https://github.com/org/repo/pull/7")).stdout,
  );
  assert.equal(out.ok, true, "el registro no se bloquea, solo se avisa");
  assert.equal(out.pr.number, 7);
  assert.ok(out.notice, "fuera de implement debe emitirse un notice visible");
  assert.match(out.notice, /fase 'discover'/, "el notice indica la fase real");
  assert.match(out.notice, /no en 'implement'/, "el notice aclara que no esta en implement");
  assert.match(
    out.notice,
    /no cerrara la issue|no producira feedback ni cierre/i,
    "el notice avisa del efecto en el cierre",
  );

  const events = await readFile(join(repo, ".software-factory", "events.log"), "utf8");
  assert.match(
    events,
    /AVISO: PR #7 registrado fuera de implement/,
    "el aviso queda en el log de eventos",
  );

  // En fase implement NO debe aparecer el notice (regresion: el aviso solo es fuera de implement).
  const st1 = await loadState(repo);
  st1.phase = "implement";
  await saveState(repo, st1);
  const ok = JSON.parse(
    (await run("pr", repo, task.id, "https://github.com/org/repo/pull/8")).stdout,
  );
  assert.equal(ok.ok, true);
  assert.equal(ok.notice, undefined, "dentro de implement no se emite notice");
});

test("PR registrado emite un work order de feedback, con un solo pase por PR y round (#33)", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-pr-loop-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const repo = join(tempDir, "repo");
  await mkdir(repo);
  const run = (...args) =>
    execFileAsync(process.execPath, [runnerPath, ...args], { env: ghEnv(tempDir) });

  await run("init", repo, "--repo", "org/repo", "--rounds", "1");
  await run("start", repo);
  const impl = await driveToImplementTask(run, repo);

  await run("pr", repo, impl.id, "https://github.com/org/repo/pull/42");
  await run("complete", repo, impl.id, "--force");

  const fbOut = JSON.parse((await run("next", repo)).stdout);
  assert.equal(fbOut.phase, "implement", "con feedback pendiente la fase no avanza a review");
  const fb = (fbOut.tasks || []).find((task) => /Feedback PR #42/.test(task.title));
  assert.ok(fb, "debe emitirse el work order de feedback del PR");
  const stFb = await loadState(repo);
  const order = await readFile(stFb.tasks.find((task) => task.id === fb.id).prompt_file, "utf8");
  assert.match(order, /reviewThreads/, "el work order debe leer hilos de revisión");
  assert.match(order, /isResolved/, "solo hilos sin resolver");
  assert.match(order, /gh pr view 42/, "el work order apunta al PR correcto");
  assert.match(order, /deferred-feedback/, "lo fuera de alcance va al draft etiquetado");

  await run("complete", repo, fb.id, "--force");
  const adv = JSON.parse((await run("next", repo)).stdout);
  assert.equal(adv.phase, "review", "tras consumir el feedback la fase cierra");

  const st = await loadState(repo);
  const fbTasks = st.tasks.filter((task) => /Feedback PR #42/.test(task.title));
  assert.equal(fbTasks.length, 1, "loop guard: un solo pase por PR y round");
  assert.equal(fbTasks[0].source_task, impl.id, "el work order referencia la tarea de origen");
});

test("sin PRs registrados la fase implement avanza sin work orders de feedback (#33)", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-pr-skip-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const repo = join(tempDir, "repo");
  await mkdir(repo);
  const run = (...args) =>
    execFileAsync(process.execPath, [runnerPath, ...args], { env: ghEnv(tempDir) });

  await run("init", repo, "--repo", "org/repo", "--rounds", "1");
  await run("start", repo);
  const impl = await driveToImplementTask(run, repo);

  await run("complete", repo, impl.id, "--force");
  const adv = JSON.parse((await run("next", repo)).stdout);
  assert.equal(adv.phase, "review", "sin PRs se avanza directamente");
  const st = await loadState(repo);
  assert.equal(st.prs.length, 0);
  assert.ok(
    !st.tasks.some((task) => /Feedback PR/.test(task.title)),
    "no hay work orders de feedback",
  );
});

// #189: redacción de secretos antes de persistir seeds (y notes via sf-run, cubierto en sf-run.test.mjs)
test("#189: redactSecrets cubre tokens GitHub, AWS, OpenAI, Slack, Bearer y PEM", () => {
  assert.equal(redactSecrets("token ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"), "token [REDACTED]");
  assert.equal(
    redactSecrets("github_pat_11ABCDEF0123456789ABCDEF_0123456789ABCDEF012345"),
    "[REDACTED]",
  );
  assert.equal(redactSecrets("AKIAIOSFODNN7EXAMPLE"), "[REDACTED]");
  assert.equal(redactSecrets("sk-proj-abcdef0123456789"), "[REDACTED]");
  assert.equal(redactSecrets("xoxb-1234567890-abcdef"), "[REDACTED]");
  // El patrón de main sustituye "Bearer <token>" completo por [REDACTED].
  assert.equal(
    redactSecrets("Authorization: Bearer abcdefghijklmnopqrst"),
    "Authorization: [REDACTED]",
  );
  const pem = "-----BEGIN RSA PRIVATE KEY-----\nZm9v\n-----END RSA PRIVATE KEY-----";
  assert.equal(redactSecrets(pem), "[REDACTED]");
  // claves truncadas y bloques PGP (común en errores cortados a mitad)
  assert.equal(redactSecrets("-----BEGIN PGP PRIVATE KEY BLOCK-----\nlQOYBFfoo"), "[REDACTED]");
  assert.equal(redactSecrets("-----BEGIN OPENSSH PRIVATE KEY-----\nYmFy"), "[REDACTED]");
  // bordes: token pegado a "_suffix" sí se redacta; palabra guionificada no
  assert.equal(
    redactSecrets("token ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_suffix"),
    "token [REDACTED]_suffix",
  );
  assert.equal(redactSecrets("mascota-sk-1234567890123456"), "mascota-sk-1234567890123456");
  // texto inocente intacto; no-strings tolerados
  assert.equal(redactSecrets("añadir OAuth con Google"), "añadir OAuth con Google");
  assert.equal(redactSecrets(""), "");
  assert.equal(redactSecrets(null), "");
});

test("#189: una idea con un token no se persiste en claro en state.json ni events.log", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-seed-secret-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const repo = join(tempDir, "repo");
  await mkdir(repo);
  const run = (...args) =>
    execFileAsync(process.execPath, [runnerPath, ...args], { env: ghEnv(tempDir) });
  const secret = "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

  await run("init", repo, "--repo", "org/repo", "--rounds", "1");
  await run("start", repo);
  await run("idea", repo, `deploy con ${secret} y mas tarde`);

  const state = await loadState(repo);
  assert.equal(state.seeds.length, 1);
  assert.equal(
    state.seeds[0].text.includes(secret),
    false,
    "el token no queda en claro en la semilla",
  );
  assert.match(state.seeds[0].text, /deploy con \[REDACTED\] y mas tarde/);
  const raw = await readFile(paths(repo).state, "utf8");
  assert.equal(raw.includes(secret), false, "el token no aparece en el state.json crudo");
  const log = await readFile(paths(repo).log, "utf8");
  assert.equal(log.includes(secret), false, "el token no aparece en claro en events.log");
});
