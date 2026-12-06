// Preload EXCLUSIVO de pruebas para #324: sustituye execFile y responde a
// `gh pr view --json body` con el cuerpo del PR que define SF_TEST_FAKE_GH_PR_BODY
// (texto plano). Todo lo demás devuelve "{}" como el fake-gh-preload estándar.
// Permite probar el path de cmdPr que valida el keyword "Closes #N" sin red real.
// #370: SF_TEST_FAKE_GH_PR_BODY_FAIL=1 simula fallo transitorio de gh (salida con
// error) para que cmdPr no interprete la ausencia de body como mapeo correcto.
import { createRequire, syncBuiltinESMExports } from "node:module";
import { promisify } from "node:util";

const require = createRequire(import.meta.url);
const cp = require("node:child_process");
const originalExecFile = cp.execFile;
const originalPromisified = promisify(originalExecFile);

const PR_BODY = process.env.SF_TEST_FAKE_GH_PR_BODY;
const PR_BODY_FAIL = process.env.SF_TEST_FAKE_GH_PR_BODY_FAIL === "1";

function simulateGh(args) {
  if (args[0] === "pr" && args[1] === "view") {
    if (PR_BODY_FAIL) {
      const err = new Error("gh: simulated transient failure");
      return { err, stdout: "", stderr: "gh: failure" };
    }
    return { err: null, stdout: JSON.stringify({ body: PR_BODY ?? "" }), stderr: "" };
  }
  return { err: null, stdout: "{}\n", stderr: "" };
}

function patchedExecFile(file, args, options, callback) {
  if (file !== "gh") return originalExecFile(file, args, options, callback);
  const cb = typeof options === "function" ? options : callback;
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
