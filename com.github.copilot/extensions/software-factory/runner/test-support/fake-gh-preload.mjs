// Preload EXCLUSIVO de pruebas (nunca importado por código de producción).
// Se activa solo cuando un test lanza el CLI con
// NODE_OPTIONS=--import=<este archivo>, y sustituye child_process.execFile en el
// proceso hijo para simular la CLI `gh` sin binario ni red:
//  - SF_TEST_FAKE_GH_LOG      archivo donde se registran las llamadas (JSON por línea)
//  - SF_TEST_FAKE_GH_COUNTER  archivo con el contador de números de issue (multi-proceso)
//  - SF_TEST_FAKE_GH_MODE     "fail" -> exit 1 con stderr de error; "garbage" -> stdout no-URL
//  - SF_TEST_FAKE_GH_PR_STATE     estado de `gh pr view` (OPEN|MERGED|CLOSED), default OPEN
//  - SF_TEST_FAKE_GH_PR_MERGED_AT mergedAt de `gh pr view`, default null
//  - SF_TEST_FAKE_GH_PR_HEAD      headRefName de `gh pr view`, default task/fake-pr
// Cualquier otro comando distinto de "gh" se delega al execFile real.
// El código de producción (lib/gh.mjs) no lee ninguna de estas variables: si se
// retira la simulación, no queda nada que "contamine" el estado, porque nunca
// existió un modo simulado en producción.
import { createRequire, syncBuiltinESMExports } from "node:module";
import { promisify } from "node:util";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";

const require = createRequire(import.meta.url);
const cp = require("node:child_process");
const originalExecFile = cp.execFile; // referencia estable, no afecta el parche
const originalPromisified = promisify(originalExecFile);

const LOG = process.env.SF_TEST_FAKE_GH_LOG;
const COUNTER = process.env.SF_TEST_FAKE_GH_COUNTER;
const MODE = process.env.SF_TEST_FAKE_GH_MODE;
// #174: evidencia de entrega simulada. JSON { "<issue>": { pr, prState, mergedAt,
// baseRefName, mergeCommit, stateReason } }. Sin fichero, toda issue está abierta
// y sin PR vinculado (el runner la clasifica "implemented" y no libera).
const DELIVERY = process.env.SF_TEST_FAKE_GH_DELIVERY;
const FLAKY = COUNTER ? `${COUNTER}.flaky` : null;

function readDelivery() {
  try {
    return DELIVERY && existsSync(DELIVERY) ? JSON.parse(readFileSync(DELIVERY, "utf8")) : {};
  } catch {
    return {};
  }
}

// Modo flaky-502: la PRIMERA creacion por titulo falla con un 502 transitorio y las
// sucesivas tienen exito (el marcador vive en un archivo para sobrevivir procesos).
function flakySeenBefore(title) {
  let m = {};
  try {
    if (FLAKY) m = JSON.parse(readFileSync(FLAKY, "utf8"));
  } catch {
    /* primera vez */
  }
  const seen = !!m[title];
  if (FLAKY) {
    m[title] = 1;
    writeFileSync(FLAKY, JSON.stringify(m));
  }
  return seen;
}

function transientError(args) {
  const err = new Error(`Command failed: gh ${args.join(" ")}`);
  err.code = 1;
  err.stderr = "HTTP 502 Bad Gateway: the service is temporarily unavailable";
  return { err, stdout: "", stderr: err.stderr };
}

function nextIssueNumber() {
  let n = COUNTER && existsSync(COUNTER) ? Number(readFileSync(COUNTER, "utf8")) : 0;
  n += 1;
  if (COUNTER) writeFileSync(COUNTER, String(n));
  return n;
}

// Devuelve { err, stdout, stderr } como lo haría execFile real.
function simulateGh(args) {
  if (LOG) appendFileSync(LOG, JSON.stringify(args) + "\n");
  if (args[0] === "issue" && args[1] === "create") {
    if (MODE === "fail") {
      const err = new Error(`Command failed: gh ${args.join(" ")}`);
      err.code = 1;
      err.stderr = "error: gh auth could not complete";
      return { err, stdout: "", stderr: err.stderr };
    }
    if (MODE === "transient") return transientError(args);
    if (MODE === "flaky-502" && !flakySeenBefore(args[args.indexOf("--title") + 1])) {
      return transientError(args);
    }
    const stdout =
      MODE === "garbage"
        ? "not a url at all\n"
        : `https://github.com/org/repo/issues/${nextIssueNumber()}\n`;
    // Ruido legítimo en stderr con exit 0: como gh real (regresión del heurístico regex).
    return {
      err: null,
      stdout,
      stderr: "warning: could not check for updates (harmless notice)\n",
    };
  }
  // #174: `gh issue view --json closedByPullRequestsReferences` — evidencia de
  // entrega. Sin entrada en DELIVERY la issue está abierta y sin PR vinculado.
  if (
    args[0] === "issue" &&
    args[1] === "view" &&
    args.some((a) => String(a).includes("closedByPullRequestsReferences"))
  ) {
    const n = Number(args[2]);
    const d = readDelivery()[String(n)];
    const payload = d
      ? {
          state: "CLOSED",
          stateReason: d.stateReason || "completed",
          closedByPullRequestsReferences: [{ number: Number(d.pr) || 100 + n }],
        }
      : { state: "OPEN", stateReason: null, closedByPullRequestsReferences: [] };
    return { err: null, stdout: `${JSON.stringify(payload)}\n`, stderr: "" };
  }
  // #401: `gh pr view --json statusCheckRollup,mergeable` — checks de CI del PR.
  // Configurable por env: SF_TEST_FAKE_GH_CHECKS = JSON { "<prNumber>": { mergeable,
  // statusCheckRollup } }; SF_TEST_FAKE_GH_CHECKS_MODE = "rate-limit" hace que la
  // PRIMERA llamada por PR falle con 403 (el marcador vive en un archivo).
  if (
    args[0] === "pr" &&
    args[1] === "view" &&
    args.some((a) => String(a).includes("statusCheckRollup"))
  ) {
    const n = Number(args[2]);
    const checks = (() => {
      const raw = process.env.SF_TEST_FAKE_GH_CHECKS || "";
      try {
        // Acepta JSON inline o la ruta de un fichero con el JSON.
        return JSON.parse(raw.trimStart().startsWith("{") ? raw : readFileSync(raw, "utf8"));
      } catch {
        return {};
      }
    })();
    if (process.env.SF_TEST_FAKE_GH_CHECKS_MODE === "rate-limit" && FLAKY) {
      const seen = flakySeenBefore(`checks-${n}`);
      if (!seen) {
        const err = new Error(`Command failed: gh ${args.join(" ")}`);
        err.code = 1;
        err.stderr = "gh: HTTP 403 rate limit exceeded";
        return { err, stdout: "", stderr: err.stderr };
      }
    }
    const payload = checks[String(n)] || {
      mergeable: "MERGEABLE",
      statusCheckRollup: [{ __typename: "CheckRun", name: "test", conclusion: "SUCCESS" }],
    };
    return { err: null, stdout: `${JSON.stringify(payload)}\n`, stderr: "" };
  }
  // #174: `gh pr view --json ...baseRefName...` — estado de merge del PR.
  if (
    args[0] === "pr" &&
    args[1] === "view" &&
    args.some((a) => String(a).includes("baseRefName"))
  ) {
    const n = Number(args[2]);
    const d = Object.values(readDelivery()).find((x) => Number(x?.pr) === n) || {};
    const payload = {
      number: n,
      state: d.prState || "OPEN",
      mergedAt: d.mergedAt || null,
      baseRefName: d.baseRefName || "main",
      mergeCommit: d.mergeCommit || null,
      headRefOid: null,
    };
    return { err: null, stdout: `${JSON.stringify(payload)}\n`, stderr: "" };
  }
  // #266: gh pr view con campos de status/head. El --json llega como un solo arg
  // ("state,mergedAt,headRefName"), por eso se comprueba con .includes en vez de
  // .includes exacto del elemento. Configurable por env para simular merges sin red.
  // getPrBody (--json body) no contiene "headRefName" y cae al fallback "{}".
  if (
    args[0] === "pr" &&
    args[1] === "view" &&
    args.some((a) => String(a).includes("headRefName"))
  ) {
    const payload = {
      state: process.env.SF_TEST_FAKE_GH_PR_STATE || "OPEN",
      mergedAt: process.env.SF_TEST_FAKE_GH_PR_MERGED_AT || null,
      headRefName: process.env.SF_TEST_FAKE_GH_PR_HEAD || "task/fake-pr",
    };
    return { err: null, stdout: `${JSON.stringify(payload)}\n`, stderr: "" };
  }
  return { err: null, stdout: "{}\n", stderr: "" };
}

function patchedExecFile(file, args, options, callback) {
  if (file !== "gh") return originalExecFile(file, args, options, callback);
  let cb = callback;
  if (typeof options === "function") {
    cb = options;
  }
  process.nextTick(() => {
    const { err, stdout, stderr } = simulateGh(args ?? []);
    if (err) {
      err.stdout = stdout;
      err.stderr = stderr;
      return cb(err);
    }
    cb(null, stdout, stderr);
  });
}

// util.promisify(execFile) resuelve a { stdout, stderr } vía su implementación
// custom; hay que replicarla para que el `run()` de lib/gh.mjs siga funcionando.
patchedExecFile[promisify.custom] = function (file, args, options) {
  if (file !== "gh") return originalPromisified(file, args, options);
  return new Promise((resolveP, rejectP) => {
    patchedExecFile(file, args, options ?? {}, (err, stdout, stderr) => {
      if (err) return rejectP(err);
      resolveP({ stdout, stderr });
    });
  });
};

cp.execFile = patchedExecFile;
syncBuiltinESMExports();
