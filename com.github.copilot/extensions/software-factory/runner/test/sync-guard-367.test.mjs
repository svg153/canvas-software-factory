// Tests para #367: guards de syncMainCheckout contra commits locales no pusheados
// y divergencia de rama. Repos git temporales con remotos bare: nada toca la red.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { promisify } from "node:util";

import { syncMainCheckout } from "../lib/git.mjs";

const execFileAsync = promisify(execFile);
const RM_OPTS = { recursive: true, force: true, maxRetries: 4, retryDelay: 150 };

const git = (dir, ...args) =>
  execFileAsync(
    "git",
    ["-c", "user.name=SF Test", "-c", "user.email=sf@example.com", "-C", dir, ...args],
    { windowsHide: true },
  );
const sha = async (dir, ref = "HEAD") => (await git(dir, "rev-parse", ref)).stdout.trim();
const branches = async (dir) => (await git(dir, "branch", "--list")).stdout;

// Fixture base: origin bare (main) + clone al dia de v1 + remote adelantado a v2.
async function fixture(t) {
  const base = await mkdtemp(join(tmpdir(), "sf-367-"));
  t.after(() => rm(base, RM_OPTS));
  const origin = join(base, "origin.git");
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
  const remote = await sha(seed, "main");
  return { base, origin, repo, remote };
}

test("#367(a) rama actual != target: omite el reset, avisa y no pierde trabajo", async (t) => {
  const { repo, remote } = await fixture(t);
  await git(repo, "fetch", "origin");
  // El trabajo vivo esta en otra rama: el sync jams debe resetearla a origin/main.
  await git(repo, "checkout", "-b", "feature-x");
  await writeFile(join(repo, "local-work.txt"), "trabajo de la feature\n");
  await git(repo, "add", ".");
  await git(repo, "commit", "-m", "wip feature");
  const headBefore = await sha(repo);
  assert.notEqual(headBefore, remote);
  const logs = [];
  const res = await syncMainCheckout(repo, { log: (m) => logs.push(m) });
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.equal(res.current, "feature-x");
  assert.equal(res.branch, "main");
  assert.match(res.warnings.join(" "), /rama actual feature-x != main/);
  // HEAD intacto: ni reset, ni stash.
  assert.equal(await sha(repo), headBefore);
  assert.equal(res.stashed, false);
  assert.equal(
    (await branches(repo)).includes("rescue/"),
    false,
    "sin rama de rescate en branch mismatch",
  );
});

test("#367(a) HEAD detached: omite el reset con warning", async (t) => {
  const { repo } = await fixture(t);
  await git(repo, "fetch", "origin");
  const headBefore = await sha(repo);
  await git(repo, "checkout", "--detach", headBefore);
  const res = await syncMainCheckout(repo);
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.equal(res.current, "");
  assert.match(res.warnings.join(" "), /detached/);
  assert.equal(await sha(repo), headBefore);
});

test("#367(b) commits no pusheados: omite el reset, avisa y crea rama de rescate", async (t) => {
  const { repo, remote } = await fixture(t);
  await git(repo, "fetch", "origin"); // origin/main en v2, HEAD local tambien en v1 (behind)
  // Deja un commit local por delante de origin/main (ahead=1) sobre la rama target.
  await writeFile(join(repo, "unpushed.txt"), "commiteo local sin pushear\n");
  await git(repo, "add", ".");
  await git(repo, "commit", "-m", "unpushed");
  const headBefore = await sha(repo);
  const res = await syncMainCheckout(repo);
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.equal(res.ahead, 1, JSON.stringify(res));
  assert.match(res.warnings.join(" "), /1 commit\(s\) local\(es\) sin pushear/);
  // El trabajo local sobrevive: HEAD no se mueve.
  assert.equal(await sha(repo), headBefore, "el reset no debe borrar el commit local");
  assert.notEqual(await sha(repo), remote);
  // Rama de rescate creada apuntando al mismo HEAD.
  assert.ok(res.rescue.startsWith("rescue/sync-"), JSON.stringify(res));
  assert.match(await branches(repo), /rescue\/sync-/);
  assert.equal(await sha(repo, res.rescue), headBefore);
});

test("#367(b) rescue:false: avisa y omite el reset sin crear rama de rescate", async (t) => {
  const { repo } = await fixture(t);
  await git(repo, "fetch", "origin");
  await writeFile(join(repo, "unpushed.txt"), "x\n");
  await git(repo, "add", ".");
  await git(repo, "commit", "-m", "unpushed");
  const headBefore = await sha(repo);
  const res = await syncMainCheckout(repo, { rescue: false });
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.equal(res.ahead, 1);
  assert.equal(res.rescue, "");
  assert.match(res.warnings.join(" "), /sin pushear: reset omitido para no perder trabajo/);
  assert.equal(await sha(repo), headBefore);
  assert.equal((await branches(repo)).includes("rescue/"), false);
});

test("#367 camino feliz: rama=target y sin ahead conserva el reset intacto", async (t) => {
  const { repo, remote } = await fixture(t);
  const before = await sha(repo);
  assert.notEqual(before, remote, "el checkout debe llegar atrasado al sync");
  const res = await syncMainCheckout(repo);
  // Atrasado (behind) no es ahead: el happy path resetea normal.
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.ahead, 0);
  assert.equal(res.current, "main");
  assert.equal(res.branch, "main");
  assert.equal(await sha(repo), remote);
});
