// Tests de #90: visibilidad del estado real de GitHub (issues/PRs abiertos) y
// vinculación de issues abiertas al run para no duplicarlas.
import test from "node:test";
import assert from "node:assert/strict";

import {
  openIssuesArgs,
  openPullsArgs,
  parseIssueList,
  parsePullList,
  getGithubStatus,
  importOpenIssues,
} from "../lib/gh.mjs";

test("openIssuesArgs/openPullsArgs construyen los comandos list y validan el slug", () => {
  const i = openIssuesArgs("o/r");
  assert.deepEqual(i.slice(0, 4), ["issue", "list", "--repo", "o/r"]);
  assert.ok(i.includes("--state") && i.includes("open"));
  assert.ok(i.includes("--json"));
  const p = openPullsArgs("o/r");
  assert.deepEqual(p.slice(0, 4), ["pr", "list", "--repo", "o/r"]);
  assert.ok(p.some((a) => a.includes("statusCheckRollup")));
  for (const fn of [openIssuesArgs, openPullsArgs]) {
    assert.throws(() => fn("bad slug"), /inválido/);
    assert.throws(() => fn("o/-r"), /inválido/);
    assert.throws(() => fn(null), /inválido/);
  }
});

test("parseIssueList mapea labels y descarta basura sin lanzar", () => {
  const stdout = JSON.stringify([
    {
      number: 5,
      title: "Algo",
      url: "https://github.com/o/r/issues/5",
      labels: [{ name: "bug" }, { name: "" }, null],
      author: { login: "owner" },
    },
    { number: "6", title: "Otro", url: "", labels: null, author: { login: "contributor" } },
    { title: "sin número" },
    null,
  ]);
  assert.deepEqual(parseIssueList(stdout), [
    {
      number: 5,
      title: "Algo",
      url: "https://github.com/o/r/issues/5",
      labels: ["bug"],
      author: "owner",
    },
    { number: 6, title: "Otro", url: "", labels: [], author: "contributor" },
  ]);
  assert.deepEqual(parseIssueList("no json"), []);
  assert.deepEqual(parseIssueList("{}"), []);
});

test("parsePullList simplifica checks: fail > pending > pass, vacío = none", () => {
  const mk = (rollup) =>
    JSON.stringify([
      {
        number: 1,
        title: "t",
        url: "u",
        isDraft: false,
        mergeable: "MERGEABLE",
        headRefName: "b",
        statusCheckRollup: rollup,
      },
    ]);
  assert.equal(parsePullList(mk([{ state: "SUCCESS" }, { state: "FAILURE" }]))[0].checks, "fail");
  assert.equal(
    parsePullList(mk([{ state: "SUCCESS" }, { status: "IN_PROGRESS" }]))[0].checks,
    "pending",
  );
  assert.equal(parsePullList(mk([{ state: "SUCCESS" }, { state: "SKIPPED" }]))[0].checks, "pass");
  assert.equal(parsePullList(mk([]))[0].checks, "none");
  assert.equal(parsePullList(mk(null))[0].checks, "none");
  const one = parsePullList(mk([{ state: "SUCCESS" }]))[0];
  assert.deepEqual(one, {
    number: 1,
    title: "t",
    url: "u",
    isDraft: false,
    mergeable: "MERGEABLE",
    head: "b",
    checks: "pass",
  });
  assert.deepEqual(parsePullList("basura"), []);
});

test("getGithubStatus es blando: un fallo parcial no vacía la otra lista", async () => {
  const runGh = async (args) => {
    if (args[0] === "issue")
      return JSON.stringify([{ number: 1, title: "a", url: "u", labels: [] }]);
    return JSON.stringify([
      {
        number: 2,
        title: "p",
        url: "v",
        isDraft: true,
        mergeable: "CONFLICTING",
        headRefName: "x",
        statusCheckRollup: [],
      },
    ]);
  };
  const ok = await getGithubStatus("o/r", { runGh });
  assert.equal(ok.note, "");
  assert.equal(ok.issues.length, 1);
  assert.equal(ok.pulls[0].isDraft, true);

  const partial = await getGithubStatus("o/r", {
    runGh: async (args) => {
      if (args[0] === "issue") throw new Error("gh exited 4: bad auth");
      return "[]";
    },
  });
  assert.deepEqual(partial.issues, []);
  assert.deepEqual(partial.pulls, []);
  assert.match(partial.note, /issues: .*bad auth/);
});

test("importOpenIssues vincula abiertas sin duplicar y persiste solo si hay novedades", async () => {
  let saves = 0;
  const state = {
    repo: "o/r",
    issues: [
      { number: 5, title: "Ya conocida", url: "https://github.com/o/r/issues/5" },
      { title: "Mismo título", url: "", number: 0 },
    ],
  };
  const runGh = async () =>
    JSON.stringify([
      {
        number: 5,
        title: "Ya conocida",
        url: "https://github.com/o/r/issues/5",
        labels: [],
        author: { login: "o" },
      },
      {
        number: 9,
        title: "Nueva",
        url: "https://github.com/o/r/issues/9",
        labels: [],
        author: { login: "o" },
      },
      { number: 0, title: "Mismo título", url: "", labels: [], author: { login: "o" } },
    ]);
  const out = await importOpenIssues(state, {
    runGh,
    persistState: async () => {
      saves += 1;
    },
  });
  assert.deepEqual(out, { imported: 1, open: 3, epics: 0, linked: 0 });
  assert.equal(state.issues.length, 3);
  assert.equal(state.issues.at(-1).number, 9);
  assert.equal(state.issues.at(-1).imported, true);
  assert.equal(saves, 1);

  // Sin novedades: no escribe.
  const again = await importOpenIssues(state, {
    runGh,
    persistState: async () => {
      saves += 1;
    },
  });
  assert.deepEqual(again, { imported: 0, open: 3, epics: 0, linked: 0 });
  assert.equal(saves, 1);

  // Slug inválido: rechaza (el action lo traduce a mensaje fijo).
  await assert.rejects(
    importOpenIssues({ repo: "no-es-slug", issues: [] }, { runGh }),
    /repo GitHub válido/,
  );
});

test("importOpenIssues filtra por autor del repo por defecto (#272)", async () => {
  let saves = 0;
  const state = {
    repo: "owner/repo",
    issues: [],
  };
  const runGh = async () =>
    JSON.stringify([
      {
        number: 1,
        title: "Del owner",
        url: "https://github.com/owner/repo/issues/1",
        labels: [],
        author: { login: "owner" },
      },
      {
        number: 2,
        title: "De externo",
        url: "https://github.com/owner/repo/issues/2",
        labels: [],
        author: { login: "stranger" },
      },
      {
        number: 3,
        title: "Otro externo",
        url: "https://github.com/owner/repo/issues/3",
        labels: [],
        author: { login: "random" },
      },
    ]);
  const out = await importOpenIssues(state, {
    runGh,
    persistState: async () => {
      saves += 1;
    },
  });
  assert.deepEqual(out, { imported: 1, open: 3, epics: 0, linked: 0 });
  assert.equal(state.issues.length, 1);
  assert.equal(state.issues[0].number, 1);
  assert.equal(saves, 1);
});

test("importOpenIssues adopta todas las issues con adoptAll=true (#272)", async () => {
  let saves = 0;
  const state = {
    repo: "owner/repo",
    issues: [],
    adoptAll: true,
  };
  const runGh = async () =>
    JSON.stringify([
      {
        number: 1,
        title: "Del owner",
        url: "https://github.com/owner/repo/issues/1",
        labels: [],
        author: { login: "owner" },
      },
      {
        number: 2,
        title: "De externo",
        url: "https://github.com/owner/repo/issues/2",
        labels: [],
        author: { login: "stranger" },
      },
      {
        number: 3,
        title: "Otro externo",
        url: "https://github.com/owner/repo/issues/3",
        labels: [],
        author: { login: "random" },
      },
    ]);
  const out = await importOpenIssues(state, {
    runGh,
    persistState: async () => {
      saves += 1;
    },
  });
  assert.deepEqual(out, { imported: 3, open: 3, epics: 0, linked: 0 });
  assert.equal(state.issues.length, 3);
  assert.equal(saves, 1);
});

test("importOpenIssues conserva labels, marca épicas y resuelve el padre nativo", async () => {
  const state = { repo: "o/r", issues: [], adoptAll: true };
  const runGh = async (args) => {
    if (args[0] === "api" && /\/issues\/\d+\/parent$/.test(String(args.at(-1)))) {
      // #2 es sub-issue de la épica #1; el resto no tienen padre (404 → gh lanza).
      const n = Number(String(args.at(-1)).match(/issues\/(\d+)\/parent$/)[1]);
      if (n === 2) return JSON.stringify({ number: 1 });
      throw new Error("gh exited 1: not found");
    }
    return JSON.stringify([
      {
        number: 1,
        title: "Épica",
        url: "https://github.com/o/r/issues/1",
        labels: [{ name: "epic" }],
        author: { login: "o" },
      },
      {
        number: 2,
        title: "Hija",
        url: "https://github.com/o/r/issues/2",
        labels: [{ name: "task" }],
        author: { login: "o" },
      },
    ]);
  };
  const out = await importOpenIssues(state, { runGh });
  assert.deepEqual(out, { imported: 2, open: 2, epics: 1, linked: 1 });
  assert.equal(state.issues[0].type, "epic");
  assert.deepEqual(state.issues[0].labels, ["epic"]);
  assert.equal(state.issues[0].author, "o");
  assert.equal(state.issues[0].parent, undefined);
  assert.deepEqual(state.issues[1].labels, ["task"]);
  assert.equal(state.issues[1].parent, 1);
});

test("importOpenIssues degrada a plano si la jerarquía falla y resolveHierarchy=false la omite", async () => {
  // Sin resolveHierarchy no se llama al endpoint de parent: una sola llamada (issue list).
  const listOnce = JSON.stringify([
    { number: 1, title: "A", url: "u", labels: [], author: { login: "o" } },
  ]);
  let calls = 0;
  const countingGh = async () => {
    calls += 1;
    return listOnce;
  };
  const state = { repo: "o/r", issues: [], adoptAll: true };
  const out = await importOpenIssues(state, { runGh: countingGh, resolveHierarchy: false });
  assert.deepEqual(out, { imported: 1, open: 1, epics: 0, linked: 0 });
  assert.equal(calls, 1);
  assert.equal(state.issues[0].parent, undefined);
  // Con jerarquía activada y el endpoint de parent caído: la importación sigue y la
  // issue queda plana (best-effort, nunca bloquea).
  const flakyGh = async (args) => {
    if (args[0] === "issue") return listOnce;
    throw new Error("gh exited 1: not found");
  };
  const state2 = { repo: "o/r", issues: [], adoptAll: true };
  const out2 = await importOpenIssues(state2, { runGh: flakyGh });
  assert.deepEqual(out2, { imported: 1, open: 1, epics: 0, linked: 0 });
  assert.equal(state2.issues[0].parent, undefined);
});
