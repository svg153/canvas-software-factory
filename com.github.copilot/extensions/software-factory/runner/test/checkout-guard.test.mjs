// #171 (GF-15): protección del checkout local — inspección read-only del
// workspace, plan de worktree seguro y preflight de sf-run (claim + guardas).
// Nunca stash/reset/limpia: estos tests verifican además que los ficheros del
// usuario sobreviven intactos a la inspección.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

import {
  inspectCheckout,
  worktreeBranches,
  defaultWorktreeBranch,
  planSafeWorkspace,
  normPath,
} from "../lib/git.mjs";
import { preflightTaskRun, releaseActiveClaimSync } from "../sf-run.mjs";
import { currentClaim, releaseClaim } from "../lib/claim.mjs";

const git = (dir, ...args) => execFileAsync("git", ["-C", dir, ...args]);

async function gitRepo(t) {
  const base = await mkdtemp(join(tmpdir(), "sf-guard-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const dir = join(base, "repo");
  await execFileAsync("git", ["init", "-q", "--initial-branch=main", dir]);
  await git(
    dir,
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@example.invalid",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "init",
  );
  return { base, dir };
}

test("checkout limpio en rama: direct, nada que proteger", async (t) => {
  const { dir } = await gitRepo(t);
  const info = await inspectCheckout(dir);
  assert.equal(info.ok, true);
  assert.equal(info.branch, "main");
  assert.equal(info.detached, false);
  assert.equal(info.dirty, false);
  const plan = await planSafeWorkspace(dir, 5);
  assert.equal(plan.mode, "direct");
  assert.equal(plan.cwd, dir);
});

test("tracked modificado: modo worktree propuesto y el fichero del usuario intacto", async (t) => {
  const { dir } = await gitRepo(t);
  await writeFile(join(dir, "a.txt"), "uno\n");
  await git(dir, "add", "a.txt");
  await git(
    dir,
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@example.invalid",
    "commit",
    "-q",
    "-m",
    "a",
  );
  await writeFile(join(dir, "a.txt"), "cambio local del usuario\n");
  await writeFile(join(dir, "nuevo.txt"), "sin seguir\n");
  const info = await inspectCheckout(dir);
  assert.deepEqual(info.dirty_tracked, ["a.txt"]);
  assert.deepEqual(info.dirty_untracked, ["nuevo.txt"]);
  const plan = await planSafeWorkspace(dir, 5);
  assert.equal(plan.mode, "worktree");
  assert.match(plan.path, /issue-5/);
  assert.equal(plan.branch, defaultWorktreeBranch(5));
  assert.equal(plan.branch_conflict, false);
  assert.match(plan.reasons.join(" "), /checkout sucio/);
  // inspección 100 % read-only: los cambios siguen ahí
  assert.equal(await readFile(join(dir, "a.txt"), "utf8"), "cambio local del usuario\n");
  assert.ok(existsSync(join(dir, "nuevo.txt")));
});

test("solo untracked y artefactos de la fábrica NO bloquean el modo direct", async (t) => {
  const { dir } = await gitRepo(t);
  await writeFile(join(dir, "suelestar.json"), "{}\n");
  const p1 = await planSafeWorkspace(dir, 6);
  assert.equal(p1.mode, "direct", "untracked no se pierde con ediciones: informativo");
  await writeFile(join(dir, ".gitignore"), "/out\n");
  await writeFile(join(dir, "fijo.txt"), "v1\n");
  await git(dir, "add", "fijo.txt");
  await git(
    dir,
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@example.invalid",
    "commit",
    "-q",
    "-m",
    "fijo",
  );
  await writeFile(join(dir, ".software-factory", "x.md"), "cambio del runner\n").catch(async () => {
    const { mkdir } = await import("node:fs/promises");
    await mkdir(join(dir, ".software-factory"), { recursive: true });
    await writeFile(join(dir, ".software-factory", "x.md"), "cambio del runner\n");
  });
  const p2 = await planSafeWorkspace(dir, 6);
  assert.equal(
    p2.mode,
    "direct",
    "lo escrito bajo .software-factory/ es de la fábrica, no del usuario",
  );
});

test("HEAD detached: se propone worktree (rama) aunque no haya cambios", async (t) => {
  const { dir } = await gitRepo(t);
  await git(dir, "checkout", "-q", "--detach");
  const info = await inspectCheckout(dir);
  assert.equal(info.detached, true);
  const plan = await planSafeWorkspace(dir, 9);
  assert.equal(plan.mode, "worktree");
  assert.match(plan.reasons.join(" "), /HEAD detached/);
});

test("sin número de issue y checkout sucio: refuse (no se puede planificar rama)", async (t) => {
  const { dir } = await gitRepo(t);
  await writeFile(join(dir, "a.txt"), "x\n");
  await git(dir, "add", "a.txt");
  await git(
    dir,
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@example.invalid",
    "commit",
    "-q",
    "-m",
    "a",
  );
  await writeFile(join(dir, "a.txt"), "dirty\n");
  const plan = await planSafeWorkspace(dir);
  assert.equal(plan.mode, "refuse");
  assert.match(plan.reasons.join(" "), /sin número de issue/);
});

test("conflicto de rama: la rama propuesta ya vive en otro worktree", async (t) => {
  const { base, dir } = await gitRepo(t);
  await writeFile(join(dir, "a.txt"), "x\n");
  await git(dir, "add", "a.txt");
  await git(
    dir,
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@example.invalid",
    "commit",
    "-q",
    "-m",
    "a",
  );
  const other = join(base, "other-wt");
  await git(dir, "worktree", "add", "-q", other, "-b", "sf/issue-3");
  const wt = await worktreeBranches(dir);
  assert.equal(wt.ok, true);
  assert.equal(
    wt.byBranch.get("sf/issue-3").replace(/[\\/]/g, "\\"),
    other.replace(/[\\/]/g, "\\"),
  );
  // ensuciar el repo principal para forzar el modo worktree
  await writeFile(join(dir, "a.txt"), "dirty\n");
  const plan = await planSafeWorkspace(dir, 3);
  assert.equal(plan.mode, "worktree");
  assert.equal(plan.branch_conflict, true, "sf/issue-3 ocupada: hay que renombrar, no forcear");
  assert.equal(plan.occupied_worktree.replace(/[\\/]/g, "\\"), other.replace(/[\\/]/g, "\\"));
});

test("no-es-repo / git ilegible: refuse suave, sin lanzar", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "sf-nogit-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const info = await inspectCheckout(dir);
  assert.equal(info.ok, false);
  const plan = await planSafeWorkspace(dir, 4);
  assert.equal(plan.mode, "refuse");
});

// --- preflight de sf-run -------------------------------------------------------

test("preflight: acquire claim, proceed en checkout limpio", async (t) => {
  const { dir } = await gitRepo(t);
  const task = { id: "r1-implement-01", phase: "implement", issue: { number: 12 } };
  const pf = await preflightTaskRun(dir, task);
  assert.equal(pf.proceed, true);
  assert.equal(pf.key, "issue-12");
  const cur = await currentClaim(dir, "issue-12");
  assert.match(cur.owner, /^sf-run:/);
  // segunda pasada: excluido
  const pf2 = await preflightTaskRun(dir, task);
  assert.equal(pf2.proceed, false);
  assert.match(pf2.reason, /claim issue-12 en poder/);
  await releaseClaim(dir, "issue-12", pf.token);
  releaseActiveClaimSync();
});

test("preflight implement sobre checkout sucio: rechaza, libera el claim, nada tocado", async (t) => {
  const { dir } = await gitRepo(t);
  await writeFile(join(dir, "a.txt"), "x\n");
  await git(dir, "add", "a.txt");
  await git(
    dir,
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@example.invalid",
    "commit",
    "-q",
    "-m",
    "a",
  );
  await writeFile(join(dir, "a.txt"), "trabajo del usuario\n");
  const task = { id: "r1-implement-02", phase: "implement", issue: { number: 13 } };
  const pf = await preflightTaskRun(dir, task);
  assert.equal(pf.proceed, false);
  assert.match(pf.reason, /worktree/);
  assert.match(pf.reason, /nada se ha modificado/);
  assert.equal(await currentClaim(dir, "issue-13"), null, "el claim se libera al no ejecutar");
  assert.match(await readFile(join(dir, "a.txt"), "utf8"), /trabajo del usuario/);
  // con el override explícito proceed (misma semántica que --allow-unsafe-checkout)
  const pf2 = await preflightTaskRun(dir, task, { allowUnsafeCheckout: true });
  assert.equal(pf2.proceed, true);
  await releaseClaim(dir, "issue-13", pf2.token);
  releaseActiveClaimSync();
});

test("preflight: fases de solo lectura no exigen checkout limpio", async (t) => {
  const { dir } = await gitRepo(t);
  await writeFile(join(dir, "apuntes.md"), "bosjo del usuario\n");
  const pf = await preflightTaskRun(dir, { id: "r1-plan-01", phase: "plan" });
  assert.equal(pf.proceed, true);
  assert.equal(pf.key, "task-r1-plan-01");
  await releaseClaim(dir, pf.key, pf.token);
  releaseActiveClaimSync();
});

test("releaseActiveClaimSync: solo borra el propio token", async (t) => {
  const { dir } = await gitRepo(t);
  const pf = await preflightTaskRun(dir, { id: "r1-discover-01", phase: "discover" });
  assert.equal(pf.proceed, true);
  // otro proceso toma el relevo (claim sustituido): el sync-release no debe borrarlo
  const file = join(dir, ".software-factory", "claims", `${pf.key}.json`);
  const cur = JSON.parse(await readFile(file, "utf8"));
  cur.token = "f".repeat(32);
  await writeFile(file, JSON.stringify(cur));
  assert.equal(releaseActiveClaimSync(), true);
  assert.ok(await currentClaim(dir, pf.key), "el intento ajeno permanece");
});

  // --- normalización de rutas Windows (#241) -------------------------------------

  test("normPath: backslash → slash, drive-letter case-insensitive", async () => {
    assert.equal(normPath("C:\\Users\\Sergio\\x"), "C:/Users/Sergio/x");
    assert.equal(normPath("c:/Users/x"), "C:/Users/x");
    assert.equal(normPath("/home/user/x"), "/home/user/x");
    assert.equal(normPath("C:\\A\\b\\\\C"), "C:/A/b//C");
    assert.equal(normPath("Mi Repo\\sub"), "Mi Repo/sub");
  });

  test("worktreeBranches: normaliza rutas con espacios y backslashes", async () => {
    // Git emite forward-slashes; el repositorio tiene backslashes en su path.
    const fakeExec = async (cmd, args) => {
      if (String(args).includes("worktree")) {
        // git worktree list --porcelain output
        const stdout = [
          "worktree C:/Users/Sergio Mi Repo/src",
          "HEAD abc123",
          "branch refs/heads/sf/issue-7",
          "",
          "worktree C:/Users/Sergio Mi Repo/other",
          "HEAD def456",
          "branch refs/heads/main",
          "",
        ].join("\n");
        return { stdout };
      }
      throw new Error("no esperado");
    };
    const wt = await worktreeBranches("C:\\Users\\Sergio Mi Repo\\src", { exec: fakeExec });
    assert.equal(wt.ok, true);
    // El path normalizado debe tener forward-slash (como lo emite git)
    assert.equal(wt.byBranch.get("sf/issue-7"), "C:/Users/Sergio Mi Repo/src");
    // espacio en la ruta no interfiere
    assert.ok(wt.byBranch.has("main"));
  });

  test("planSafeWorkspace: branch_conflict ignora separadores y case de unidad (#241)", async () => {
    const repoDir = "C:\\Users\\Sergio\\repo";
    const fakeExec = async (cmd, args) => {
      const a = args.join(" ");
      if (a.includes("status")) return { stdout: " M a.txt\n" };
      if (a.includes("symbolic-ref")) return { stdout: "main\n" };
      if (a.includes("worktree")) {
        // Git emite forward-slash; join produce backslash en Windows → normalizados iguales
        const proposedFs = `${repoDir.replace(/\\/g, "/")}/.software-factory/worktrees/issue-8`;
        return { stdout: `worktree ${proposedFs}\nHEAD x\nbranch refs/heads/sf/issue-8\n\n` };
      }
      throw new Error(`no esperado: ${a}`);
    };
    const plan = await planSafeWorkspace(repoDir, 8, { exec: fakeExec });
    assert.equal(plan.mode, "worktree");
    assert.equal(plan.branch_conflict, false, "mismo worktree en distinto formato no es conflicto");
    assert.ok(plan.occupied_worktree, "se reporta el worktree ocupado");
  });

  test("planSafeWorkspace: conflicto real detectado con rutas mixtas", async () => {
    const repoDir = "C:\\Users\\Sergio\\repo";
    // otro worktree diferente (otro path) → conflicto
    const fakeExec = async (cmd, args) => {
      const a = args.join(" ");
      if (a.includes("status")) return { stdout: " M a.txt\n" };
      if (a.includes("symbolic-ref")) return { stdout: "main\n" };
      if (a.includes("worktree")) {
        // otro worktree (diferente del propuesto), con forward-slash
        return { stdout: "worktree D:/other-worktree\nHEAD x\nbranch refs/heads/sf/issue-8\n\n" };
      }
      throw new Error(`no esperado: ${a}`);
    };
    const plan = await planSafeWorkspace(repoDir, 8, { exec: fakeExec });
    assert.equal(plan.mode, "worktree");
    assert.equal(plan.branch_conflict, true, "worktree distinto es conflicto real");
    assert.ok(plan.occupied_worktree);
  });
