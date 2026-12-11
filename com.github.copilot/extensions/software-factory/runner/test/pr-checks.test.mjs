// #401: `checks <repo>` — de solo lectura: estado de CI (statusCheckRollup +
// mergeable) de los PRs abiertos de state.prs, con retry acotado solo para
// errores transitorios (rate limit, 5xx, red) y degradación por-PR sin romper
// el comando ni escribir estado.
//
// Unitarios con runGh inyectado (gh simulado, sin subprocess ni red). El test
// e2e del CLI lanza sf.mjs con test-support/fake-gh-preload.mjs, igual que
// pr-status.test.mjs: el código de producción no lee ninguna variable de simulación.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { promisify } from "node:util";

import {
  CHECKS_MAX_RETRIES,
  collectPrChecks,
  normalizeCheckStatus,
  readPrChecks,
} from "../lib/gh.mjs";

const execFileAsync = promisify(execFile);
const runnerPath = resolve(dirname(fileURLToPath(import.meta.url)), "..", "sf.mjs");
const fakeGhPreload = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "test-support",
  "fake-gh-preload.mjs",
);

// gh simulado: consume una respuesta por llamada. Cada elemento es un objeto
// (serializado a JSON como stdout) o un Error (como execFile fallido). Registra
// args en .calls para comprobar cuántas llamadas hizo de verdad.
function fakeRunGh(responses) {
  const calls = [];
  const fn = async (args) => {
    calls.push(args);
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return JSON.stringify(next);
  };
  fn.calls = calls;
  return fn;
}

async function checksRepo() {
  const dir = await mkdtemp(join(tmpdir(), "sf-checks-"));
  await mkdir(join(dir, ".software-factory"), { recursive: true });
  return dir;
}

async function writeState(repo, state) {
  await writeFile(
    join(repo, ".software-factory", "state.json"),
    JSON.stringify(state, null, 2),
  );
}

// ── normalizeCheckStatus: CheckRun (conclusion) y StatusContext (state) ──
test("#401 normalizeCheckStatus mapea conclusiones y estados a pass/fail/pending", () => {
  assert.equal(normalizeCheckStatus({ conclusion: "SUCCESS" }), "pass");
  assert.equal(normalizeCheckStatus({ conclusion: "NEUTRAL" }), "pass");
  assert.equal(normalizeCheckStatus({ conclusion: "SKIPPED" }), "pass");
  assert.equal(normalizeCheckStatus({ state: "SUCCESS" }), "pass");
  assert.equal(normalizeCheckStatus({ conclusion: "FAILURE" }), "fail");
  assert.equal(normalizeCheckStatus({ state: "ERROR" }), "fail");
  assert.equal(normalizeCheckStatus({ conclusion: "TIMED_OUT" }), "fail");
  // Ninguno de los estados conocidos ⇒ pending (queued, in_progress, vacío…).
  assert.equal(normalizeCheckStatus({ conclusion: null, status: "IN_PROGRESS" }), "pending");
  assert.equal(normalizeCheckStatus({ state: "PENDING" }), "pending");
  assert.equal(normalizeCheckStatus({}), "pending");
  assert.equal(normalizeCheckStatus(undefined), "pending");
});

// ── readPrChecks: parse normalizado + args correctos ──
test("#401 readPrChecks parsea mergeable y normaliza el statusCheckRollup", async () => {
  const runGh = fakeRunGh([
    {
      mergeable: "MERGEABLE",
      statusCheckRollup: [
        { __typename: "CheckRun", name: "test", conclusion: "SUCCESS" },
        { __typename: "CheckRun", name: "lint", conclusion: "FAILURE" },
        { __typename: "StatusContext", context: "build", state: "PENDING" },
        { __typename: "CheckRun", name: "sin-senal", status: "IN_PROGRESS" },
      ],
    },
  ]);
  const out = await readPrChecks("owner/repo", 42, { runGh });
  assert.equal(out.number, 42);
  assert.equal(out.mergeable, "MERGEABLE");
  assert.equal(out.error, undefined);
  assert.deepEqual(out.checks, [
    { name: "test", status: "pass" },
    { name: "lint", status: "fail" },
    { name: "build", status: "pending" },
    { name: "sin-senal", status: "pending" },
  ]);
  assert.deepEqual(runGh.calls[0], [
    "pr", "view", "42", "--repo", "owner/repo", "--json", "statusCheckRollup,mergeable",
  ]);
  assert.equal(runGh.calls.length, 1);
});

// ── retry acotado: rate limit transitorio que se resuelve ──
test("#401 readPrChecks reintenta errores transitorios (rate limit) y luego tiene éxito", async () => {
  const runGh = fakeRunGh([
    new Error("gh: HTTP 403 rate limit exceeded"),
    { mergeable: "CLEAN", statusCheckRollup: [] },
  ]);
  const out = await readPrChecks("owner/repo", 7, { runGh });
  assert.equal(out.mergeable, "CLEAN");
  assert.equal(out.error, undefined);
  assert.equal(runGh.calls.length, 2, "un reintento, no más");
});

test("#401 readPrChecks agota los reintentos transitorios y degrada a error sin lanzar", async () => {
  const runGh = fakeRunGh(
    Array.from({ length: CHECKS_MAX_RETRIES + 1 }, () => new Error("gh: HTTP 504 Gateway Timeout")),
  );
  const out = await readPrChecks("owner/repo", 7, { runGh });
  assert.equal(runGh.calls.length, CHECKS_MAX_RETRIES + 1, "intentos acotados");
  assert.equal(out.number, 7);
  assert.equal(out.mergeable, null);
  assert.deepEqual(out.checks, []);
  assert.match(out.error, /504/);
});

test("#401 readPrChecks no malgasta reintentos en errores deterministas", async () => {
  const runGh = fakeRunGh([new Error("could not find PR")]);
  const out = await readPrChecks("owner/repo", 999, { runGh });
  assert.equal(runGh.calls.length, 1, "un fallo determinista se reporta de inmediato");
  assert.match(out.error, /could not find PR/);
});

// ── collectPrChecks: solo PRs abiertos, dedupe, sin mutar estado ──
test("#401 collectPrChecks consulta solo PRs abiertos (dedupe) y no escribe estado", async () => {
  const repo = await checksRepo();
  try {
    const state = {
      repo: "owner/repo",
      prs: [
        { number: 404, status: "open" },
        { number: 405, status: "merged" },
        { number: 406, status: "closed" },
        { number: 404, status: "open" }, // duplicado: se consulta una sola vez
        { status: "open" }, // sin número: se descarta
      ],
    };
    await writeState(repo, state);
    const before = await readFile(join(repo, ".software-factory", "state.json"), "utf8");
    const runGh = fakeRunGh([
      { mergeable: "MERGEABLE", statusCheckRollup: [{ name: "test", conclusion: "SUCCESS" }] },
      new Error("could not find PR"),
    ]);
    const out = await collectPrChecks(repo, { runGh });
    assert.equal(out.ok, true);
    assert.equal(out.repo, "owner/repo");
    assert.deepEqual(out.prs.map((p) => p.number), [404], "solo el PR abierto 404");
    assert.equal(out.prs.length, 1);
    assert.equal(out.prs[0].checks[0].status, "pass");
    assert.equal(runGh.calls.length, 1);
    const after = await readFile(join(repo, ".software-factory", "state.json"), "utf8");
    assert.equal(after, before, "collectPrChecks no muta state.json");
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("#401 collectPrChecks sin estado devuelve error sin lanzar", async () => {
  const repo = await checksRepo();
  try {
    const runGh = fakeRunGh([]);
    const out = await collectPrChecks(repo, { runGh });
    assert.equal(out.ok, false);
    assert.match(out.error, /init/);
    assert.equal(runGh.calls.length, 0);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

// ── e2e del CLI: `node sf.mjs checks <repo>` con gh simulado ──
test("#401 CLI checks emite JSON válido de los PRs abiertos y no escribe estado", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sf-checks-cli-"));
  try {
    const repo = join(dir, "repo");
    await mkdir(join(repo, ".software-factory"), { recursive: true });
    await writeState(repo, {
      repo: "owner/repo",
      prs: [
        { number: 404, status: "open" },
        { number: 405, status: "merged" },
      ],
    });
    const statePath = join(repo, ".software-factory", "state.json");
    const before = await readFile(statePath, "utf8");
    const { stdout } = await execFileAsync(
      process.execPath,
      [runnerPath, "checks", repo],
      {
        env: {
          ...process.env,
          NODE_OPTIONS: `--import=${pathToFileURL(fakeGhPreload).href}`,
          SF_TEST_FAKE_GH_CHECKS: JSON.stringify({
            "404": {
              mergeable: "MERGEABLE",
              statusCheckRollup: [
                { __typename: "CheckRun", name: "test", conclusion: "SUCCESS" },
                { __typename: "CheckRun", name: "lint", conclusion: "FAILURE" },
              ],
            },
          }),
        },
      },
    );
    const out = JSON.parse(stdout);
    assert.equal(out.ok, true);
    assert.equal(out.repo, "owner/repo");
    assert.equal(out.prs.length, 1, "solo el PR abierto");
    assert.equal(out.prs[0].number, 404);
    assert.equal(out.prs[0].mergeable, "MERGEABLE");
    assert.deepEqual(out.prs[0].checks, [
      { name: "test", status: "pass" },
      { name: "lint", status: "fail" },
    ]);
    const after = await readFile(statePath, "utf8");
    assert.equal(after, before, "checks es de solo lectura");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("#401 CLI checks sobrevive a rate limit transitorio (retry dentro del preload)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sf-checks-cli-"));
  try {
    const repo = join(dir, "repo");
    await mkdir(join(repo, ".software-factory"), { recursive: true });
    await writeState(repo, { repo: "owner/repo", prs: [{ number: 404, status: "open" }] });
    const { stdout } = await execFileAsync(
      process.execPath,
      [runnerPath, "checks", repo],
      {
        env: {
          ...process.env,
          NODE_OPTIONS: `--import=${pathToFileURL(fakeGhPreload).href}`,
          SF_TEST_FAKE_GH_CHECKS_MODE: "rate-limit",
          SF_TEST_FAKE_GH_COUNTER: join(dir, "gh-counter"),
        },
      },
    );
    const out = JSON.parse(stdout);
    assert.equal(out.ok, true);
    assert.equal(out.prs.length, 1);
    assert.equal(out.prs[0].error, undefined, "el reintento resolvió el rate limit");
    assert.deepEqual(out.prs[0].checks, [{ name: "test", status: "pass" }]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("#401 CLI checks rechaza --dry (no está en DRY_COMMANDS)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sf-checks-cli-"));
  try {
    const repo = join(dir, "repo");
    await mkdir(join(repo, ".software-factory"), { recursive: true });
    await writeState(repo, { repo: "owner/repo", prs: [] });
    await assert.rejects(
      () =>
        execFileAsync(process.execPath, [runnerPath, "checks", repo, "--dry"], {
          env: process.env,
        }),
      (err) => err.code === 2 && /--dry/.test(err.stderr),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});