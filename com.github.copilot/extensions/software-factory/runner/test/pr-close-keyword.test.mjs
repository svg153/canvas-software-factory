// Tests de la issue svg153/copilot-model-router#369: el runner (cmdPr) debe detectar
// cuando el body del PR no contiene ningun keyword de cierre valido para GitHub
// ("Closes|Fixes|Resolves" + "#N" / "owner/repo#N" / URL del issue). Los dos fallos que
// motivaron la issue (round 4): un placeholder "Closes #" sin numero y un verbo no
// reconocido "Implements ...", que dejaron issues abiertas que hubo que cerrar a mano.
// Cubre el helper puro (lib/mapping.mjs), el warning no-bloqueo por defecto y el modo
// estricto --require-close-keyword.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import test from "node:test";

import {
  analyzeClosingKeywords,
  closingKeywordWarning,
  hasValidClosingKeyword,
} from "../lib/mapping.mjs";
import { feedbackPrompt } from "../lib/prompts.mjs";
import { loadState, newTask, saveState } from "../lib/state.mjs";

const execFileAsync = promisify(execFile);
const runnerPath = resolve(dirname(fileURLToPath(import.meta.url)), "..", "sf.mjs");
const prBodyPreload = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "test-support",
  "fake-gh-pr-body.mjs",
);

function envWithBody(tempDir, body) {
  return {
    ...process.env,
    NODE_OPTIONS: `--import=${pathToFileURL(prBodyPreload).href}`,
    SF_TEST_FAKE_GH_PR_BODY: body,
  };
}

// ── Helper puro: clasificacion de keywords de cierre ─────────────────────────
test("#369 keyword valido en la forma misma-repo #N", () => {
  assert.equal(hasValidClosingKeyword("Cuerpo.\n\nCloses #306"), true);
  assert.equal(hasValidClosingKeyword("Fixes #12 and #13"), true);
  assert.equal(hasValidClosingKeyword("Resolves: #5"), true);
  assert.equal(hasValidClosingKeyword("closed #7"), true);
  assert.equal(hasValidClosingKeyword("texto\nFixed by the patch. Closes #9"), true);
});

test("#369 keyword valido en forma cualificada cross-repo o URL", () => {
  assert.equal(hasValidClosingKeyword("Closes svg153/canvas-software-factory#252"), true);
  assert.equal(hasValidClosingKeyword("Fixes org/repo#1."), true);
  assert.equal(hasValidClosingKeyword("Resolves https://github.com/org/repo/issues/77"), true);
  assert.deepEqual(analyzeClosingKeywords("Closes org/repo#252").valid, ["org/repo#252"]);
});

test("#369 placeholder 'Closes #' sin numero NO cuenta (fallo csf#252)", () => {
  const body = "## Summary\n\nCloses #\n\n## Gates\n";
  assert.equal(hasValidClosingKeyword(body), false);
  assert.deepEqual(analyzeClosingKeywords(body).placeholder, ["#"]);
  const warning = closingKeywordWarning(body);
  assert.ok(warning, "hay aviso");
  assert.match(warning, /placeholder/i);
  assert.match(warning, /Closes\|Fixes\|Resolves/, "el aviso explica el formato valido");
});

test("#369 placeholder con referencia cualificada sin numero tampoco cuenta", () => {
  assert.equal(hasValidClosingKeyword("Closes owner/repo#"), false);
  assert.deepEqual(analyzeClosingKeywords("Closes owner/repo#").placeholder, ["owner/repo#"]);
});

test("#369 verbo no reconocido ni referencia suelta NO cierran (fallo csf#256)", () => {
  assert.equal(hasValidClosingKeyword("Implements svg153/canvas-software-factory#325"), false);
  assert.equal(hasValidClosingKeyword("Sin keywords, solo #99 suelto"), false);
  assert.equal(hasValidClosingKeyword("Related: #306"), false);
  const warning = closingKeywordWarning("Implements svg153/canvas-software-factory#325");
  assert.match(warning, /svg153\/canvas-software-factory#325/, "cita la referencia suelta");
  assert.match(
    warning,
    /Closes svg153\/canvas-software-factory#325/,
    "sugiere la correccion concreta",
  );
});

test("#369 body sin keyword ni issues: aviso generico", () => {
  const warning = closingKeywordWarning("Solo descripcion del cambio, sin referencias.");
  assert.ok(warning);
  assert.match(warning, /ningun keyword de cierre valido/);
  assert.match(warning, /no menciona ninguna issue/);
});

test("#369 sin body utilizable no se afirma nada (best-effort)", () => {
  assert.equal(hasValidClosingKeyword(""), false);
  assert.equal(hasValidClosingKeyword(null), false);
  assert.equal(hasValidClosingKeyword(undefined), false);
  // Pero closingKeywordWarning devuelve null: sin contenido no se puede concluir que
  // falte el keyword (puede que gh no respondiera). Convencion identica a #324.
  assert.equal(closingKeywordWarning(""), null);
  assert.equal(closingKeywordWarning("   "), null);
  assert.equal(closingKeywordWarning(null), null);
});

test("#369 keyword con referencias mixtas: basta una valida", () => {
  const res = analyzeClosingKeywords("Closes #\nRelacionado owner/repo#10\nFixes org/repo#11");
  assert.deepEqual(res.valid, ["org/repo#11"]);
  assert.deepEqual(res.placeholder, ["#"]);
  assert.equal(closingKeywordWarning("Closes #\nFixes org/repo#11"), null);
});

test("#369 el mapeo #324 (solo mismo-repo) no se ve afectado por la forma cualificada", () => {
  // "Closes owner/repo#11" cierra de verdad, pero no aporta un numero del repo local.
  const res = analyzeClosingKeywords("Closes org/repo#11");
  assert.equal(res.valid.length, 1);
});

// ── El work order de feedback propaga el aviso de keyword ───────────────────
test("#369 feedbackPrompt incluye el aviso de cierre solo cuando pr.close_keyword_warning existe", () => {
  const state = { repo_path: "/repo", repo: "org/repo", round: 1 };
  const task = { id: "r1-feedback-01", round: 1, result_file: "/repo/results/x.md" };
  const clean = feedbackPrompt(state, task, { number: 42, url: "u" });
  assert.doesNotMatch(clean, /keyword de cierre/, "sin aviso no debe aparecer");
  const warned = feedbackPrompt(state, task, {
    number: 42,
    url: "u",
    close_keyword_warning: "El PR no tiene ningun keyword de cierre valido en su body.",
  });
  assert.match(warned, /keyword de cierre/i, "el aviso queda visible en el work order");
  assert.match(warned, /gh pr edit 42 --repo org\/repo --body-file/, "indica como corregirlo");
});

// ── e2e: sf pr avisa, persiste y (con flag) bloquea ─────────────────────────
async function setupImplementTask(t, prefix = "sf-369-") {
  const tempDir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const repo = join(tempDir, "repo");
  await mkdir(repo);
  await execFileAsync(
    process.execPath,
    [runnerPath, "init", repo, "--repo", "org/repo", "--rounds", "1"],
    {
      env: envWithBody(tempDir, ""),
    },
  );
  const state = await loadState(repo);
  state.status = "running";
  state.phase = "implement";
  state.round = 1;
  const impl = newTask(state, "implement", "Implementar #306 Demo");
  impl.issue = { number: 306, title: "Demo" };
  impl.status = "awaiting_agent";
  await saveState(repo, state);
  return { repo, tempDir, impl };
}

test("#369 sf pr: PR con keyword valido se registra sin aviso", async (t) => {
  const { repo, tempDir, impl } = await setupImplementTask(t);
  const run = (...args) =>
    execFileAsync(process.execPath, [runnerPath, ...args], {
      env: envWithBody(tempDir, "Implementa X\n\nCloses #306"),
    });
  const out = JSON.parse(
    (await run("pr", repo, impl.id, "https://github.com/org/repo/pull/314")).stdout,
  );
  assert.equal(out.ok, true);
  assert.equal(out.notice, undefined, "keyword valido: sin notice");
  const st = await loadState(repo);
  assert.equal(st.prs[0].close_keyword_warning, undefined, "no se persiste aviso");
  const events = await readFile(join(repo, ".software-factory", "events.log"), "utf8");
  assert.doesNotMatch(events, /keyword de cierre valido/);
});

test("#369 sf pr: placeholder 'Closes #' produce notice, se persiste y se loguea (sin bloquear)", async (t) => {
  const { repo, tempDir, impl } = await setupImplementTask(t);
  const run = (...args) =>
    execFileAsync(process.execPath, [runnerPath, ...args], {
      env: envWithBody(tempDir, "## Summary\n\nCloses #\n"),
    });
  const out = JSON.parse(
    (await run("pr", repo, impl.id, "https://github.com/org/repo/pull/320")).stdout,
  );
  assert.equal(out.ok, true, "por defecto no se bloquea el alta del PR");
  assert.ok(out.notice, "hay notice");
  assert.match(out.notice, /placeholder/i);

  const st = await loadState(repo);
  assert.match(st.prs[0].close_keyword_warning, /keyword de cierre/i, "queda persistido en el PR");
  const events = await readFile(join(repo, ".software-factory", "events.log"), "utf8");
  assert.match(events, /AVISO: PR #320 sin keyword de cierre valido/, "queda en events.log");

  // El work order de feedback arrastra el aviso.
  await run("complete", repo, impl.id, "--force");
  const next = JSON.parse((await run("next", repo)).stdout);
  const fb = (next.tasks || []).find((x) => /Feedback PR #320/.test(x.title));
  assert.ok(fb, "se emite el work order de feedback del PR");
  const stFb = await loadState(repo);
  const order = await readFile(stFb.tasks.find((x) => x.id === fb.id).prompt_file, "utf8");
  assert.match(order, /keyword de cierre/i, "el work order muestra el aviso");
});

test("#369 sf pr: 'Implements owner/repo#N' sin keyword tambien avisa (fallo csf#256)", async (t) => {
  const { repo, tempDir, impl } = await setupImplementTask(t);
  const run = (...args) =>
    execFileAsync(process.execPath, [runnerPath, ...args], {
      env: envWithBody(tempDir, "Implementa la mejora.\n\nImplements org/repo#306"),
    });
  const out = JSON.parse(
    (await run("pr", repo, impl.id, "https://github.com/org/repo/pull/321")).stdout,
  );
  assert.match(out.notice, /Closes org\/repo#306/, "propone la correccion concreta");
  const st = await loadState(repo);
  assert.ok(st.prs[0].close_keyword_warning);
});

test("#369 sf pr: keyword cross-repo valido no avisa y no interfiere con #324", async (t) => {
  const { repo, tempDir, impl } = await setupImplementTask(t);
  const run = (...args) =>
    execFileAsync(process.execPath, [runnerPath, ...args], {
      env: envWithBody(tempDir, "Closes other/repo#77"),
    });
  const out = JSON.parse(
    (await run("pr", repo, impl.id, "https://github.com/org/repo/pull/322")).stdout,
  );
  assert.equal(out.notice, undefined, "cross-repo es un cierre valido para #369");
  const st = await loadState(repo);
  assert.equal(st.prs[0].close_keyword_warning, undefined);
  assert.equal(st.prs[0].mapping_warning, undefined, "#324 solo mira referencias del mismo repo");
});

test("#369 sf pr: sin body legible no se avisa (best-effort)", async (t) => {
  const { repo, tempDir, impl } = await setupImplementTask(t);
  const run = (...args) =>
    execFileAsync(process.execPath, [runnerPath, ...args], { env: envWithBody(tempDir, "") });
  const out = JSON.parse(
    (await run("pr", repo, impl.id, "https://github.com/org/repo/pull/500")).stdout,
  );
  assert.equal(out.notice, undefined);
  const st = await loadState(repo);
  assert.equal(st.prs[0].close_keyword_warning, undefined);
});

test("#369 sf pr --require-close-keyword: bloquea el alta y no deja rastro", async (t) => {
  const { repo, tempDir, impl } = await setupImplementTask(t);
  const body = "## Summary\n\nCloses #\n";
  const run = (...args) =>
    execFileAsync(process.execPath, [runnerPath, ...args], { env: envWithBody(tempDir, body) });
  let failed;
  try {
    await run(
      "pr",
      repo,
      impl.id,
      "https://github.com/org/repo/pull/330",
      "--require-close-keyword",
    );
  } catch (err) {
    failed = err;
  }
  assert.ok(failed, "el comando debe salir con error");
  assert.match(String(failed.stderr), /keyword de cierre/i, "el error es accionable");
  assert.match(String(failed.stderr), /gh pr edit 330/);
  const st = await loadState(repo);
  assert.equal(st.prs.length, 0, "un PR rechazado no deja rastro en state");
  const events = await readFile(join(repo, ".software-factory", "events.log"), "utf8");
  assert.doesNotMatch(events, /PR #330 registrado/);
});

test("#369 sf pr --require-close-keyword: no bloquea cuando el keyword es valido", async (t) => {
  const { repo, tempDir, impl } = await setupImplementTask(t);
  const run = (...args) =>
    execFileAsync(process.execPath, [runnerPath, ...args], {
      env: envWithBody(tempDir, "Fixes org/repo#306"),
    });
  const out = JSON.parse(
    (
      await run(
        "pr",
        repo,
        impl.id,
        "https://github.com/org/repo/pull/331",
        "--require-close-keyword",
      )
    ).stdout,
  );
  assert.equal(out.ok, true);
  const st = await loadState(repo);
  assert.equal(st.prs.length, 1);
  assert.equal(st.prs[0].close_keyword_warning, undefined);
});

test("#369 sf pr --require-close-keyword: sin body legible no bloquea", async (t) => {
  const { repo, tempDir, impl } = await setupImplementTask(t);
  const run = (...args) =>
    execFileAsync(process.execPath, [runnerPath, ...args], { env: envWithBody(tempDir, "") });
  const out = JSON.parse(
    (
      await run(
        "pr",
        repo,
        impl.id,
        "https://github.com/org/repo/pull/332",
        "--require-close-keyword",
      )
    ).stdout,
  );
  assert.equal(out.ok, true, "la ausencia de keyword no se confunde con la ausencia de body");
});
