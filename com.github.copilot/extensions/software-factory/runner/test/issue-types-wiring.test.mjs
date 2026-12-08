// #173: wiring del opt-in de tipos nativos en la materialización de issues.
// El módulo issue-metadata.mjs se prueba aparte; aquí se fija que SOLO con
// flag+capability se pasa --type y que el fallback funciona.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createIssuesFromDraft } from "../lib/gh.mjs";

const json = (v) => JSON.stringify(v);

async function makeRepo(t, items) {
  const dir = await mkdtemp(join(tmpdir(), "sf-types-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, ".software-factory"));
  await writeFile(
    join(dir, ".software-factory", "issues-draft.json"),
    JSON.stringify({ issues: items }),
  );
  return dir;
}

function ghStub(calls, types) {
  return async (args) => {
    calls.push(args);
    if (args[0] === "api" && String(args[1]).endsWith("/issue-types")) return json(types);
    if (args[0] === "issue" && args[1] === "create")
      return "https://github.com/org/repo/issues/1\n";
    return "";
  };
}

test("flag + capability confirmada añade --type con el tipo lógico", async (t) => {
  const repo = await makeRepo(t, [{ id: "t", title: "Tarea", logical_type: "Task" }]);
  const state = {
    repo_path: repo,
    repo: "org/repo",
    project_id: "",
    issues: [],
    config: { graphFirstIssueTypes: true },
    capabilities: { byName: { issueTypes: true } },
  };
  const calls = [];
  await createIssuesFromDraft(state, { runGh: ghStub(calls, [{ id: 7, name: "Task" }]) });
  const create = calls.find((c) => c[0] === "issue" && c[1] === "create");
  const i = create.indexOf("--type");
  assert.ok(i > 0, "se pasa --type");
  assert.equal(create[i + 1], "Task");
  assert.equal(state.issue_types.source, "native");
});

test("sin flag no se sondean tipos ni se pasa --type", async (t) => {
  const repo = await makeRepo(t, [{ id: "t", title: "Tarea", logical_type: "Task" }]);
  const state = {
    repo_path: repo,
    repo: "org/repo",
    project_id: "",
    issues: [],
    capabilities: { byName: { issueTypes: true } },
  };
  const calls = [];
  await createIssuesFromDraft(state, { runGh: ghStub(calls, [{ id: 7, name: "Task" }]) });
  assert.equal(
    calls.some((c) => c[0] === "api"),
    false,
  );
  assert.equal(calls.find((c) => c[0] === "issue" && c[1] === "create").includes("--type"), false);
});

test("flag sin capability confirmada degrada a metadata lógica", async (t) => {
  const repo = await makeRepo(t, [{ id: "t", title: "Tarea", logical_type: "Task" }]);
  const state = {
    repo_path: repo,
    repo: "org/repo",
    project_id: "",
    issues: [],
    config: { graphFirstIssueTypes: true },
    capabilities: { byName: { issueTypes: "unknown" } },
  };
  const calls = [];
  await createIssuesFromDraft(state, { runGh: ghStub(calls, [{ id: 7, name: "Task" }]) });
  assert.equal(
    calls.some((c) => c[0] === "api"),
    false,
    "capability unknown no sondea",
  );
  assert.equal(calls.find((c) => c[0] === "issue" && c[1] === "create").includes("--type"), false);
  assert.equal(state.issue_types.source, "logical");
});

test("fallback Feature cuando no existe ningún tipo lógico", async (t) => {
  const repo = await makeRepo(t, [{ id: "t", title: "Épica", logical_type: "Epic" }]);
  const state = {
    repo_path: repo,
    repo: "org/repo",
    project_id: "",
    issues: [],
    config: { graphFirstIssueTypes: true },
    capabilities: { byName: { issueTypes: true } },
  };
  const calls = [];
  await createIssuesFromDraft(state, { runGh: ghStub(calls, [{ id: 3, name: "Feature" }]) });
  const create = calls.find((c) => c[0] === "issue" && c[1] === "create");
  const i = create.indexOf("--type");
  assert.equal(create[i + 1], "Feature");
});
