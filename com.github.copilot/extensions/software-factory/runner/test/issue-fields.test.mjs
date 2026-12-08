// #173 (GF-04): Issue Types y Fields nativos — descubrimiento tolerante, mapeo
// opt-in y redacción de campos restringidos.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  normalizeName,
  mapTypeList,
  mapFieldList,
  mapLogicalTypes,
  resolveNativeType,
  selectFieldValues,
  describeField,
  discoverIssueTypes,
  discoverIssueFields,
  repoIssueTypesArgs,
  orgIssueTypesArgs,
} from "../lib/issue-fields.mjs";
import { createIssuesFromDraft } from "../lib/gh.mjs";

const json = (v) => JSON.stringify(v);

test("normalizeName y mapTypeList son tolerantes y deduplican", () => {
  assert.equal(normalizeName("Bug Report!"), "bugreport");
  const list = mapTypeList([
    { id: 1, name: "Task" },
    { id: 2, name: "task" },
    { id: 3, name: "  Epic " },
    { name: "" },
    null,
  ]);
  assert.deepEqual(
    list.map((t) => t.name),
    ["Task", "Epic"],
  );
  assert.equal(list[0].normalized, "task");
});

test("mapFieldList marca restringidos y conserva opciones de single-select", () => {
  const fields = mapFieldList([
    {
      id: 10,
      name: "Priority",
      data_type: "single_select",
      visibility: "public",
      single_select_options: [{ name: "P0" }, { name: "P1" }],
    },
    { id: 11, name: "Budget", data_type: "number", visibility: "restricted" },
  ]);
  assert.equal(fields[0].restricted, false);
  assert.deepEqual(fields[0].single_select_options, ["P0", "P1"]);
  assert.equal(fields[1].restricted, true);
});

test("mapLogicalTypes mapea directo, por fallback o ninguno", () => {
  const mapping = mapLogicalTypes(
    mapTypeList([
      { id: 1, name: "Epic" },
      { id: 2, name: "Spike" },
      { id: 3, name: "Task" },
    ]),
  );
  assert.deepEqual(mapping.Epic, { native: "Epic", id: 1, via: "direct" });
  assert.deepEqual(mapping.Spike, { native: "Spike", id: 2, via: "direct" });
  assert.deepEqual(mapping.Phase, { native: null, id: null, via: "none" });
  assert.deepEqual(mapping.Task, { native: "Task", id: 3, via: "direct" });

  const withFeature = mapLogicalTypes(mapTypeList([{ id: 9, name: "Feature" }]));
  assert.deepEqual(withFeature.Epic, { native: "Feature", id: 9, via: "fallback" });
  assert.deepEqual(withFeature.Task, { native: null, id: null, via: "none" });
});

test("resolveNativeType solo devuelve tipos con mapping real", () => {
  const mapping = mapLogicalTypes(mapTypeList([{ id: 1, name: "Task" }]));
  assert.equal(resolveNativeType({ logical_type: "Task" }, mapping).native, "Task");
  assert.equal(resolveNativeType({ logical_type: "Epic" }, mapping), null);
  assert.equal(resolveNativeType({}, mapping), null);
});

test("selectFieldValues omite campos desconocidos y restringidos", () => {
  const fields = mapFieldList([
    { id: 1, name: "Priority", visibility: "public" },
    { id: 2, name: "Budget", visibility: "restricted" },
  ]);
  const values = selectFieldValues(
    { fields: { Priority: "P1", Budget: 999, Unknown: "x" } },
    fields,
  );
  assert.deepEqual(values, [{ id: 1, name: "Priority", value: "P1" }]);
  assert.equal(describeField(fields[1]).value, "[redactado]");
});

test("discoverIssueTypes prueba repo y degrada a org y a unsupported", async () => {
  const repoOk = await discoverIssueTypes("org/repo", {
    runGh: async (args) => {
      assert.deepEqual(args, repoIssueTypesArgs("org/repo"));
      return json([{ id: 1, name: "Task" }]);
    },
  });
  assert.equal(repoOk.supported, true);
  assert.equal(repoOk.scope, "repo");

  const calls = [];
  const orgOk = await discoverIssueTypes("org/repo", {
    runGh: async (args) => {
      calls.push(args);
      if (args[1].startsWith("/repos/")) throw new Error("HTTP 404 Not Found");
      return json([{ id: 2, name: "Epic" }]);
    },
  });
  assert.equal(orgOk.supported, true);
  assert.equal(orgOk.scope, "org");
  assert.deepEqual(calls[1], orgIssueTypesArgs("org/repo"));

  const none = await discoverIssueTypes("org/repo", {
    runGh: async () => {
      throw new Error("HTTP 403 Forbidden");
    },
  });
  assert.equal(none.supported, false);
  assert.match(none.note, /no disponibles/);
});

test("discoverIssueFields degrada explícitamente a unsupported", async () => {
  const r = await discoverIssueFields("org/repo", {
    runGh: async () => {
      throw new Error("404");
    },
  });
  assert.equal(r.supported, false);
  assert.equal(r.fields.length, 0);
});

test("opt-in de tipos añade --type al crear issues", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-types-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  await mkdir(join(tempDir, ".software-factory"));
  await writeFile(
    join(tempDir, ".software-factory", "issues-draft.json"),
    JSON.stringify({ issues: [{ id: "t", title: "Tarea", logical_type: "Task" }] }),
  );
  const state = {
    repo_path: tempDir,
    repo: "org/repo",
    project_id: "",
    issues: [],
    issue_types_opt_in: true,
  };
  const calls = [];
  const runGh = async (args) => {
    calls.push(args);
    if (args[0] === "api" && String(args[1]).endsWith("/issue-types"))
      return json([{ id: 7, name: "Task" }]);
    if (args[0] === "issue" && args[1] === "create")
      return "https://github.com/org/repo/issues/1\n";
    return "";
  };
  await createIssuesFromDraft(state, { runGh });
  const create = calls.find((c) => c[0] === "issue" && c[1] === "create");
  assert.ok(create, "se creó la issue");
  const typeIndex = create.indexOf("--type");
  assert.ok(typeIndex > 0, "se pasó --type");
  assert.equal(create[typeIndex + 1], "Task");
  assert.equal(state.issue_types.mapping.Task.native, "Task");
});

test("sin opt-in no se consultan tipos ni se pasa --type", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-types-off-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  await mkdir(join(tempDir, ".software-factory"));
  await writeFile(
    join(tempDir, ".software-factory", "issues-draft.json"),
    JSON.stringify({ issues: [{ id: "t", title: "Tarea", logical_type: "Task" }] }),
  );
  const state = { repo_path: tempDir, repo: "org/repo", project_id: "", issues: [] };
  const calls = [];
  const runGh = async (args) => {
    calls.push(args);
    if (args[0] === "issue" && args[1] === "create")
      return "https://github.com/org/repo/issues/1\n";
    return "";
  };
  await createIssuesFromDraft(state, { runGh });
  assert.equal(
    calls.some((c) => c[0] === "api"),
    false,
    "no se sondean tipos",
  );
  const create = calls.find((c) => c[0] === "issue" && c[1] === "create");
  assert.equal(create.includes("--type"), false);
});
