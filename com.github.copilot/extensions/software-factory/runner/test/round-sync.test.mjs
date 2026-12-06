// Tests para #325: sync del checkout principal (fetch + reset) al inicio de cada round.
// Usa repos git temporales con remotos locales (bare): ningun test toca la red ni repos del usuario.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { promisify } from "node:util";

import { syncMainCheckout } from "../lib/git.mjs";
import { loadState, saveState } from "../lib/state.mjs";

const execFileAsync = promisify(execFile);
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../../");
const extensionDir = join(repoRoot, "com.github.copilot", "extensions", "software-factory");
const runnerPath = join(extensionDir, "runner", "sf.mjs");
const fakeGhPreload = join(extensionDir, "runner", "test-support", "fake-gh-preload.mjs");

const RM_OPTS = { recursive: true, force: true, maxRetries: 4, retryDelay: 150 };

// git con identidad fija: los runners de CI no siempre tienen user.name configurado.
const git = (dir, ...args) =>
  execFileAsync(
    "git",
    ["-c", "user.name=SF Test", "-c", "user.email=sf@example.com", "-C", dir, ...args],
    { windowsHide: true },
  );
const sha = async (dir, ref = "HEAD") => (await git(dir, "rev-parse", ref)).stdout.trim();

// Fixture: origin bare (main) + clone "repo" al dia de v1 + seed que deja el remoto por delante.
// dirty=true deja el working tree de repo con cambios trackeados sin commitear.
async function fixture(t) {
  const base = await mkdtemp(join(tmpdir(), "sf-325-"));
  t.after(() => rm(base, RM_OPTS));
  const origin = join(base, "origin.git");
  // -c safe.bareRepository=explicit: git de la maquina rechaza operar dentro de bare repos.
  await git(base, "init", "--bare", "-b", "main", origin);
  const repo = join(base, "repo");
  await git(base, "clone", origin, repo);
  await writeFile(join(repo, "file.txt"), "v1\n");
  await git(repo, "add", ".");
  await git(repo, "commit", "-m", "v1");
  await git(repo, "push", "-u", "origin", "main");
  await git(repo, "remote", "set-head", "origin", "--auto");
  const seed = join(base, "seed");
  await git(base, "clone", origin, seed);
  await writeFile(join(seed, "file.txt"), "v2\n");
  await git(seed, "add", ".");
  await git(seed, "commit", "-m", "v2");
  await git(seed, "push", "origin", "main");
  await git(repo, "fetch", "origin"); // refs remotos presentes sin stashear: testea el reset post-fetch
  // SHA del remoto tras el push del seed (evita entrar en el bare).
  const remote = await sha(seed, "main");
  return { base, origin, repo, remote };
}

// gh simulado también aquí: el avance de fase refresca el inventory (#267) y estos
// tests de sync no deben tocar la red ni depender del gh de la máquina.
const cli = (...args) =>
  execFileAsync(process.execPath, [runnerPath, ...args], {
    windowsHide: true,
    env: { ...process.env, NODE_OPTIONS: `--import=${pathToFileURL(fakeGhPreload).href}` },
  });

// Inicializa la fabrica sobre un repo existente y planta fase/round concretos.
async function seedState(repo, { phase, round = 1, status = "running" }) {
  await cli("init", repo, "--repo", "org/repo", "--rounds", "3");
  const state = await loadState(repo);
  Object.assign(state, { status, phase, round });
  await saveState(repo, state);
}

test("syncMainCheckout deja el checkout principal al dia con origin/main y loguea los SHAs", async (t) => {
  const { repo, remote } = await fixture(t);
  const before = await sha(repo);
  assert.notEqual(before, remote, "el checkout debe llegar atrasado al sync");
  const logs = [];
  const res = await syncMainCheckout(repo, { log: (m) => logs.push(m) });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.branch, "main");
  assert.equal(res.before, before);
  assert.equal(res.after, remote);
  assert.equal(await sha(repo), remote);
  assert.ok(
    logs.some((l) => l.includes(before.slice(0, 7)) && l.includes(remote.slice(0, 7))),
    `el log debe incluir SHA antes/despues: ${logs.join(" | ")}`,
  );
});

test("syncMainCheckout stashea el estado sucio en vez de perderlo y no crashea", async (t) => {
  const { repo, remote } = await fixture(t);
  await writeFile(join(repo, "file.txt"), "cambio local sin commitear\n");
  const res = await syncMainCheckout(repo);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.stashed, true);
  assert.equal(await sha(repo), remote);
  const stashList = await git(repo, "stash", "list");
  assert.match(
    stashList.stdout,
    /software-factory round-sync/,
    "el stash lleva mensaje identificable",
  );
});

test("syncMainCheckout avisa sin crash si el directorio no es un repo o no tiene origin", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "sf-325-plain-"));
  t.after(() => rm(base, RM_OPTS));
  const plain = join(base, "plain");
  await mkdir(plain);
  const r1 = await syncMainCheckout(plain);
  assert.equal(r1.ok, false);
  assert.match(r1.warnings.join(" "), /no es un repo git/);
  const noRemote = join(base, "no-remote");
  await mkdir(noRemote);
  await git(base, "init", noRemote);
  await git(noRemote, "symbolic-ref", "HEAD", "refs/heads/main");
  const r2 = await syncMainCheckout(noRemote);
  assert.equal(r2.ok, false);
  assert.match(r2.warnings.join(" "), /origin/);
});

test("syncMainCheckout avisa y no toca el checkout si el fetch falla", async (t) => {
  const { repo, origin } = await fixture(t);
  const before = await sha(repo);
  await rm(origin, RM_OPTS); // remoto inaccesible: cae el fetch y el reset no debe ejecutarse
  const res = await syncMainCheckout(repo);
  assert.equal(res.ok, false);
  assert.match(res.warnings.join(" "), /fetch/);
  assert.equal(await sha(repo), before);
});

test("syncMainCheckout nunca toca un worktree vinculado", async (t) => {
  const { repo, base } = await fixture(t);
  const wt = join(base, "wt-agente");
  await git(repo, "worktree", "add", wt, "-b", "agent-branch");
  const before = await sha(wt);
  const res = await syncMainCheckout(wt);
  assert.equal(res.ok, false);
  assert.match(res.warnings.join(" "), /worktree/);
  assert.equal(await sha(wt), before);
});

test("advance --dry-run anuncia el sync pero no ejecuta git ni toca el checkout", async (t) => {
  const { repo } = await fixture(t);
  await seedState(repo, { phase: "review" });
  const stateFile = join(repo, ".software-factory", "state.json");
  const eventsFile = join(repo, ".software-factory", "events.log");
  const before = await sha(repo);
  const stateBefore = await readFile(stateFile, "utf8");
  const eventsBefore = existsSync(eventsFile) ? await readFile(eventsFile, "utf8") : "";
  const out = JSON.parse((await cli("advance", repo, "--dry-run")).stdout);
  assert.equal(out.dryRun, true);
  assert.equal(out.round, 2, "la preview muestra el round que iniciaria");
  assert.equal(out.sync?.planned, true, "dry-run anuncia el sync sin ejecutarlo");
  assert.equal(await sha(repo), before, "dry-run no mueve el HEAD del checkout");
  assert.equal(await readFile(stateFile, "utf8"), stateBefore, "dry-run no escribe state.json");
  const eventsAfter = existsSync(eventsFile) ? await readFile(eventsFile, "utf8") : "";
  assert.equal(eventsAfter, eventsBefore, "dry-run no escribe events.log");
});

test("advance al cerrar round sincroniza el checkout, conserva los untracked y loguea el resultado", async (t) => {
  const { repo, remote } = await fixture(t);
  const before = await sha(repo);
  await seedState(repo, { phase: "review" });
  const out = JSON.parse((await cli("advance", repo)).stdout);
  assert.equal(out.sync?.ok, true, JSON.stringify(out.sync));
  assert.equal(out.sync.before, before);
  assert.equal(out.sync.after, remote);
  assert.equal(await sha(repo), remote);
  assert.ok(
    existsSync(join(repo, ".software-factory", "state.json")),
    "el reset no borra .software-factory/",
  );
  const events = await readFile(join(repo, ".software-factory", "events.log"), "utf8");
  assert.match(events, /round 2 iniciado; sync checkout:/);
  assert.ok(
    events.includes(`${before.slice(0, 7)}->${remote.slice(0, 7)}`),
    `SHA antes/despues registrados: ${events}`,
  );
  const state = await loadState(repo);
  assert.equal(state.phase, "discover");
  assert.equal(state.round, 2);
});

test("advance no aborta la fase discover si el fetch falla", async (t) => {
  const { repo, origin } = await fixture(t);
  const before = await sha(repo);
  await seedState(repo, { phase: "review" });
  await rm(origin, RM_OPTS); // red/remoto caido: la maquina de fases debe seguir
  const out = JSON.parse((await cli("advance", repo)).stdout);
  assert.equal(out.sync?.ok, false);
  assert.equal(out.advanced, true);
  assert.equal(out.to, "discover");
  assert.equal(out.round, 2);
  assert.equal(await sha(repo), before, "el checkout no se toca si el fetch falla");
  const state = await loadState(repo);
  assert.equal(state.phase, "discover");
  const events = await readFile(join(repo, ".software-factory", "events.log"), "utf8");
  assert.match(events, /sync checkout: aviso:.*fetch/);
});

test("syncMainCheckout omite reset si la rama actual difiere del target (no pierde trabajo)", async (t) => {
  const { repo, remote } = await fixture(t);
  await git(repo, "fetch", "origin");
  // El trabajo vivo esta en otra rama: el sync jams debe resetearla a origin/main.
  await git(repo, "checkout", "-b", "feature-divergent");
  await writeFile(join(repo, "local-work.txt"), "trabajo de la feature\n");
  await git(repo, "add", ".");
  await git(repo, "commit", "-m", "wip feature");
  const headBefore = await sha(repo);
  assert.notEqual(headBefore, remote);
  const logs = [];
  const res = await syncMainCheckout(repo, { log: (m) => logs.push(m) });
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.equal(res.current, "feature-divergent");
  assert.equal(res.branch, "main");
  assert.match(res.warnings.join(" "), /rama actual feature-divergent != main/);
  // HEAD intacto: ni reset, ni stash.
  assert.equal(await sha(repo), headBefore, "el reset no debe borrar commits de otra rama");
  assert.equal(res.stashed, false, "no se stashea cuando la rama diverge");
  assert.equal(res.ahead, 0, "ahead no aplica cuando la rama diverge");
});

test("syncMainCheckout omite reset si HEAD tiene commits ahead de origin (no pusheados)", async (t) => {
  const { repo, remote } = await fixture(t);
  await git(repo, "fetch", "origin"); // origin/main en v2, HEAD local en v1 (behind)
  // Deja un commit local por delante de origin/main (ahead=1) sobre la rama target.
  await writeFile(join(repo, "unpushed-local.txt"), "commiteo local sin pushear\n");
  await git(repo, "add", ".");
  await git(repo, "commit", "-m", "unpushed local");
  const headBefore = await sha(repo);
  assert.notEqual(headBefore, remote);
  const res = await syncMainCheckout(repo);
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.equal(res.ahead, 1, "detecta 1 commit ahead de origin/main");
  assert.match(res.warnings.join(" "), /1 commit\(s\) local\(es\) sin pushear/);
  // El trabajo local sobrevive: HEAD no se mueve.
  assert.equal(await sha(repo), headBefore, "el reset no debe borrar el commit local");
  assert.notEqual(await sha(repo), remote, "HEAD no debe moverse a origin/main");
  assert.equal(res.stashed, false, "no stashea cuando hay commits ahead");
});

test("syncMainCheckout omite reset con HEAD detached (no pierde commits)", async (t) => {
  const { repo, remote } = await fixture(t);
  await git(repo, "fetch", "origin");
  const headBefore = await sha(repo);
  await git(repo, "checkout", "--detach", headBefore);
  let symbolicRefFails = false;
  try {
    await git(repo, "symbolic-ref", "--short", "HEAD");
  } catch {
    symbolicRefFails = true;
  }
  assert.ok(symbolicRefFails, "HEAD detached: symbolic-ref --short HEAD debe fallar");
  const res = await syncMainCheckout(repo);
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.equal(res.current, "", "current vacio cuando HEAD esta detached");
  assert.match(res.warnings.join(" "), /detached/);
  // HEAD intacto: el detach no se pierde.
  assert.equal(await sha(repo), headBefore, "el reset no debe mover HEAD detached");
  assert.equal(res.stashed, false, "no stashea con HEAD detached");
  assert.equal(res.ahead, 0, "ahead no aplica con HEAD detached");
});

test("bucle CLI completo: el round 2 arranca con el checkout al dia con origin", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "sf-325-loop-"));
  t.after(() => rm(tempDir, RM_OPTS));
  const origin = join(tempDir, "origin.git");
  await git(tempDir, "init", "--bare", "-b", "main", origin);
  const repo = join(tempDir, "repo");
  await git(tempDir, "clone", origin, repo);
  await writeFile(join(repo, "file.txt"), "v1\n");
  await git(repo, "add", ".");
  await git(repo, "commit", "-m", "v1");
  await git(repo, "push", "-u", "origin", "main");
  const run = (...args) =>
    execFileAsync(process.execPath, [runnerPath, ...args], {
      windowsHide: true,
      env: {
        ...process.env,
        NODE_OPTIONS: `--import=${pathToFileURL(fakeGhPreload).href}`,
        SF_TEST_FAKE_GH_LOG: join(tempDir, "gh-calls.log"),
        SF_TEST_FAKE_GH_COUNTER: join(tempDir, "gh-counter"),
      },
    });
  await run("init", repo, "--repo", "org/repo", "--rounds", "2");
  await run("start", repo);
  await writeFile(
    join(repo, ".software-factory", "issues-draft.json"),
    JSON.stringify({ issues: [{ title: "Alpha" }] }),
  );
  // El remoto se queda por delante del clone: exactamente el escenario de Round 15 de la issue.
  const seed = join(tempDir, "seed");
  await git(tempDir, "clone", origin, seed);
  await writeFile(join(seed, "late.txt"), "x\n");
  await git(seed, "add", ".");
  await git(seed, "commit", "-m", "late");
  await git(seed, "push", "origin", "main");
  const remote = await sha(seed, "main");
  let out = JSON.parse((await run("next", repo)).stdout);
  let iterations = 0;
  let sawSync = false;
  while (out.status === "running" && iterations++ < 80) {
    if (out.phase === "discover" && out.round === 2) {
      sawSync = true;
      assert.equal(await sha(repo), remote, "el round 2 debe arrancar con el checkout al dia");
      break;
    }
    for (const task of out.tasks || []) await run("complete", repo, task.id, "--force");
    out = JSON.parse((await run("next", repo)).stdout);
  }
  assert.ok(sawSync, "el bucle debe alcanzar el round 2");
  const events = await readFile(join(repo, ".software-factory", "events.log"), "utf8");
  assert.match(events, /round 2 iniciado; sync checkout:/);
});
