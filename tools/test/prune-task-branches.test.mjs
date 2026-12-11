// Tests del script de poda de ramas task/* (issue #334): garantizan que
// tools/prune-task-branches.mjs es seguro por defecto (dry-run), nunca borra
// ramas con PR abierto y classify/parse son correctos. execFile va mockeado.
import assert from "node:assert/strict";
import test from "node:test";

import { parseLsRemote, classifyBranches, pruneTaskBranches } from "../prune-task-branches.mjs";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SHA_C = "c".repeat(40);
const MAIN = "d".repeat(40);

test("parseLsRemote extrae nombre y sha de refs task/*", () => {
  const out = [
    `${SHA_A}\trefs/heads/task/issue-1`,
    `${SHA_B}\trefs/heads/main`,
    "",
    `${SHA_C}\trefs/heads/task/issue-3`,
  ].join("\n");
  assert.deepEqual(parseLsRemote(out), [
    { sha: SHA_A, name: "task/issue-1" },
    { sha: SHA_B, name: "main" },
    { sha: SHA_C, name: "task/issue-3" },
  ]);
});

test("classifyBranches separa mergeadas, huerfanas y protegidas por PR abierto", async () => {
  const entries = [
    { sha: SHA_A, name: "task/a" }, // merged
    { sha: SHA_B, name: "task/b" }, // orphaned
    { sha: SHA_C, name: "task/c" }, // orphaned but has open PR
  ];
  const ancestors = new Set([SHA_A]);
  const res = await classifyBranches(entries, new Set(["task/c"]), async (sha) =>
    ancestors.has(sha),
  );
  assert.deepEqual(
    res.merged.map((e) => e.name),
    ["task/a"],
  );
  assert.deepEqual(
    res.orphaned.map((e) => e.name),
    ["task/b"],
  );
  assert.deepEqual(
    res.protectedByPr.map((e) => e.name),
    ["task/c"],
  );
});

function makeExecMock({ branches, openPrs, mergeBaseFails }) {
  const calls = [];
  const lsRemoteOut = branches.map((b) => `${b.sha}\trefs/heads/${b.name}`).join("\n");
  const exec = async (cmd, args) => {
    calls.push([cmd, ...args]);
    if (cmd === "git" && args[0] === "fetch") return { stdout: "" };
    if (cmd === "git" && args[0] === "ls-remote") return { stdout: lsRemoteOut };
    if (cmd === "git" && args[0] === "rev-parse") return { stdout: `${MAIN}\n` };
    if (cmd === "gh" && args[0] === "pr")
      return { stdout: JSON.stringify(openPrs.map((n) => ({ headRefName: n }))) };
    if (cmd === "git" && args[0] === "merge-base") {
      if (mergeBaseFails.has(args[2])) {
        const err = new Error("not an ancestor");
        err.code = 1;
        throw err;
      }
      return { stdout: "" };
    }
    if (cmd === "git" && args[0] === "push") return { stdout: "" };
    throw new Error(`unexpected call: ${cmd} ${args.join(" ")}`);
  };
  return { exec, calls };
}

const BRANCHES = [
  { sha: SHA_A, name: "task/merged" },
  { sha: SHA_B, name: "task/orphan" },
  { sha: SHA_C, name: "task/open-pr" },
];

test("dry-run (sin --apply) no ejecuta push --delete", async () => {
  const { exec, calls } = makeExecMock({
    branches: BRANCHES,
    openPrs: ["task/open-pr"],
    mergeBaseFails: new Set([SHA_B, SHA_C]),
  });
  const r = await pruneTaskBranches({ exec });
  assert.equal(r.deleted.length, 0);
  assert.equal(
    calls.some((c) => c[0] === "git" && c[1] === "push"),
    false,
  );
  assert.deepEqual(r.merged, ["task/merged"]);
  assert.deepEqual(r.orphaned, ["task/orphan"]);
  assert.deepEqual(r.protectedByPr, ["task/open-pr"]);
});

test("--apply elimina solo ramas huerfanas sin PR abierto", async () => {
  const { exec, calls } = makeExecMock({
    branches: BRANCHES,
    openPrs: ["task/open-pr"],
    mergeBaseFails: new Set([SHA_B, SHA_C]),
  });
  const r = await pruneTaskBranches({ exec, apply: true });
  const pushCall = calls.find((c) => c[0] === "git" && c[1] === "push");
  assert.ok(pushCall, "debe haber un push --delete");
  assert.deepEqual(pushCall.slice(3), ["--delete", "task/orphan"]);
  assert.deepEqual(r.deleted, ["task/orphan"]);
});

test("--apply --include-merged elimina tambien las mergeadas", async () => {
  const { exec, calls } = makeExecMock({
    branches: BRANCHES,
    openPrs: ["task/open-pr"],
    mergeBaseFails: new Set([SHA_B, SHA_C]),
  });
  const r = await pruneTaskBranches({ exec, apply: true, includeMerged: true });
  const pushCall = calls.find((c) => c[0] === "git" && c[1] === "push");
  assert.deepEqual(pushCall.slice(3).sort(), ["--delete", "task/merged", "task/orphan"].sort());
  assert.equal(r.deleted.length, 2);
});

test("falla closed: si gh pr list responde basura, ninguna rama se borra", async () => {
  const calls = [];
  const exec = async (cmd, args) => {
    calls.push([cmd, ...args]);
    if (cmd === "git" && args[0] === "fetch") return { stdout: "" };
    if (cmd === "git" && args[0] === "ls-remote")
      return { stdout: `${SHA_B}\trefs/heads/task/orphan\n` };
    if (cmd === "git" && args[0] === "rev-parse") return { stdout: `${MAIN}\n` };
    if (cmd === "gh" && args[0] === "pr") return { stdout: "not json" };
    if (cmd === "git" && args[0] === "merge-base") {
      const err = new Error("not an ancestor");
      err.code = 1;
      throw err;
    }
    throw new Error(`unexpected: ${cmd}`);
  };
  const r = await pruneTaskBranches({ exec, apply: true });
  assert.deepEqual(r.protectedByPr, ["task/orphan"]);
  assert.equal(r.deleted.length, 0);
  assert.equal(
    calls.some((c) => c[0] === "git" && c[1] === "push"),
    false,
  );
});

test("falla closed: merge-base con codigo distinto de 1 aborta sin borrar", async () => {
  // Exit 128 (objeto no descargado) no significa "no es ancestro": el
  // script debe propagar el error y no ejecutar push --delete.
  const calls = [];
  const exec = async (cmd, args) => {
    calls.push([cmd, ...args]);
    if (cmd === "git" && args[0] === "fetch") return { stdout: "" };
    if (cmd === "git" && args[0] === "ls-remote")
      return { stdout: `${SHA_B}\trefs/heads/task/orphan\n` };
    if (cmd === "git" && args[0] === "rev-parse") return { stdout: `${MAIN}\n` };
    if (cmd === "gh" && args[0] === "pr") return { stdout: "[]" };
    if (cmd === "git" && args[0] === "merge-base") {
      const err = new Error("unknown object");
      err.code = 128;
      throw err;
    }
    if (cmd === "git" && args[0] === "push") return { stdout: "" };
    throw new Error(`unexpected: ${cmd}`);
  };
  await assert.rejects(() => pruneTaskBranches({ exec, apply: true }));
  assert.equal(
    calls.some((c) => c[0] === "git" && c[1] === "push"),
    false,
  );
});

test("re-check TOCTOU: una PR abierta justo antes del push protege la rama", async () => {
  // La primera consulta de PRs (para clasificar) no incluye task/orphan,
  // pero la re-consulta previa al push si: el push debe excluir task/orphan.
  let ghCalls = 0;
  const calls = [];
  const exec = async (cmd, args) => {
    calls.push([cmd, ...args]);
    if (cmd === "git" && args[0] === "fetch") return { stdout: "" };
    if (cmd === "git" && args[0] === "ls-remote")
      return { stdout: `${SHA_B}\trefs/heads/task/orphan\n` };
    if (cmd === "git" && args[0] === "rev-parse") return { stdout: `${MAIN}\n` };
    if (cmd === "gh" && args[0] === "pr") {
      ghCalls += 1;
      const prs = ghCalls === 1 ? [] : [{ headRefName: "task/orphan" }];
      return { stdout: JSON.stringify(prs) };
    }
    if (cmd === "git" && args[0] === "merge-base") {
      const err = new Error("not an ancestor");
      err.code = 1;
      throw err;
    }
    if (cmd === "git" && args[0] === "push") return { stdout: "" };
    throw new Error(`unexpected: ${cmd}`);
  };
  const r = await pruneTaskBranches({ exec, apply: true });
  assert.equal(ghCalls, 2, "debe re-consultar PRs antes del push");
  assert.deepEqual(r.deleted, []);
  assert.equal(
    calls.some((c) => c[0] === "git" && c[1] === "push"),
    false,
  );
});
