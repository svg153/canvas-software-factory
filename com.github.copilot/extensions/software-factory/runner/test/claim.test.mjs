// #171 (GF-15): claims locales exclusivos por repo — exclusión mutua, takeover
// de huérfanas con intento nuevo, tokens, y rechazo de trabajadores obsoletos.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const claimPath = join(here, "..", "lib", "claim.mjs");
const sfPath = join(here, "..", "sf.mjs");

import {
  acquireClaim,
  renewClaim,
  renewClaimWithRetry,
  releaseClaim,
  currentClaim,
  listClaims,
  assertClaimCurrent,
  isStale,
  issueClaimKey,
  taskClaimKey,
  claimKeyForTask,
  DEFAULT_CLAIM_TTL_MS,
} from "../lib/claim.mjs";

async function repo(t) {
  const dir = await mkdtemp(join(tmpdir(), "sf-claim-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const claimFile = (repoDir, key) => join(repoDir, ".software-factory", "claims", `${key}.json`);

// --- claves ------------------------------------------------------------------

test("claves: issue-<n>, task-<id> y forma canónica por fase", async () => {
  assert.equal(issueClaimKey("42"), "issue-42");
  assert.throws(() => issueClaimKey(0), /inválido/);
  assert.throws(() => issueClaimKey("x"), /inválido/);
  assert.equal(taskClaimKey("r1-implement-07"), "task-r1-implement-07");
  assert.equal(taskClaimKey("a b/c").includes("/"), false, "caracteres de ruta neutralizados");
  // implement+issue se excluye POR ISSUE (identidad compartida canvas/runner/headless)
  assert.equal(
    claimKeyForTask({ id: "x", phase: "implement", issue: { number: 171 } }),
    "issue-171",
  );
  assert.equal(claimKeyForTask({ id: "x", phase: "review", issue: { number: 171 } }), "task-x");
  assert.equal(claimKeyForTask({ id: "x", phase: "implement" }), "task-x");
  // claves con forma de ruta rechazadas en la API
  await assert.rejects(acquireClaim("C:\\nonexistent", "../evil", {}), /clave de claim inválida/);
});

// --- robustez de claves (#241) -------------------------------------------------

test("claimKeyForTask sin id ni issue: clave determinista, nunca lanza", () => {
  const t1 = { phase: "review", title: "Tarea con espaços e unicode ñ 🚀", round: 2 };
  const t2 = { phase: "review", title: "Tarea con espaços e unicode ñ 🚀", round: 2 };
  const k1 = claimKeyForTask(t1);
  const k2 = claimKeyForTask(t2);
  assert.equal(k1, k2, "determinista: la misma tarea produce la misma clave");
  assert.match(k1, /^task-noid-[0-9a-f]{16}$/);
  // tareas vacías o mal formadas tampoco tumban el runner
  assert.match(claimKeyForTask({}), /^task-noid-[0-9a-f]{16}$/);
  assert.match(claimKeyForTask(null), /^task-noid-[0-9a-f]{16}$/);
  assert.match(claimKeyForTask(undefined), /^task-noid-[0-9a-f]{16}$/);
  // tareas distintas -> claves distintas
  assert.notEqual(
    claimKeyForTask({ phase: "review", title: "A" }),
    claimKeyForTask({ phase: "review", title: "B" }),
  );
});

test("claimKeyForTask: id con espacios, unicode y separadores se sanea sin lanzar", () => {
  const key = claimKeyForTask({ id: "C:\\Users\\sergio mi repo\\issue 241", phase: "plan" });
  assert.match(key, /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/);
  assert.equal(key.includes(" "), false, "sin espacios");
  assert.equal(key.includes("\\"), false, "sin backslashes");
  assert.equal(key.includes("/"), false, "sin separadores de ruta");
  // determinista y usable como clave de claim
  assert.equal(claimKeyForTask({ id: "C:\\Users\\sergio mi repo\\issue 241", phase: "plan" }), key);
});

// --- ciclo de vida -------------------------------------------------------------

test("adquirir es exclusivo; holder visible sin lanzar", async (t) => {
  const dir = await repo(t);
  const a = await acquireClaim(dir, "issue-1", { owner: "A" });
  assert.equal(a.acquired, true);
  assert.equal(a.attempt, 1);
  assert.equal(a.took_over_stale, false);
  assert.match(a.token, /^[0-9a-f]{32}$/);
  const b = await acquireClaim(dir, "issue-1", { owner: "B" });
  assert.equal(b.acquired, false);
  assert.equal(b.reason, "held");
  assert.equal(b.holder.owner, "A");
  assert.equal(b.holder.stale, false);
  // claves distintas no interfieren
  const c = await acquireClaim(dir, "issue-2", { owner: "B" });
  assert.equal(c.acquired, true);
});

test("renew/release solo con el token actual", async (t) => {
  const dir = await repo(t);
  const a = await acquireClaim(dir, "issue-3", { owner: "A" });
  assert.equal((await renewClaim(dir, "issue-3", "deadbeef")).renewed, false);
  const r = await renewClaim(dir, "issue-3", a.token);
  assert.equal(r.renewed, true);
  assert.equal(r.attempt, 1);
  assert.equal((await releaseClaim(dir, "issue-3", "deadbeef")).released, false);
  assert.ok(await currentClaim(dir, "issue-3"), "un token ajeno no destruye el claim");
  const rel = await releaseClaim(dir, "issue-3", a.token);
  assert.equal(rel.released, true);
  assert.equal(await currentClaim(dir, "issue-3"), null);
  assert.equal((await releaseClaim(dir, "issue-3", a.token)).reason, "no-claim");
});

test("claim huérfano: takeover incrementa intento e invalida el token viejo", async (t) => {
  const dir = await repo(t);
  const a = await acquireClaim(dir, "issue-4", { owner: "A", ttlMs: 50 });
  // congelamos renewed_at en el pasado (equivalente a un dueño muerto hace > TTL)
  const file = claimFile(dir, "issue-4");
  const cur = JSON.parse(await readFile(file, "utf8"));
  cur.renewed_at = new Date(Date.now() - 60_000).toISOString();
  await writeFile(file, JSON.stringify(cur));
  assert.equal(isStale(cur), true);
  const b = await acquireClaim(dir, "issue-4", { owner: "B" });
  assert.equal(b.acquired, true);
  assert.equal(b.attempt, 2);
  assert.equal(b.took_over_stale, true);
  assert.notEqual(b.token, a.token);
  // el trabajador obsoleto no puede renovar, liberar ni completar
  assert.equal((await renewClaim(dir, "issue-4", a.token)).reason, "token-mismatch");
  assert.equal((await releaseClaim(dir, "issue-4", a.token)).reason, "token-mismatch");
  await assert.rejects(assertClaimCurrent(dir, "issue-4", a.token), /stale worker/);
  const ok = await assertClaimCurrent(dir, "issue-4", b.token);
  assert.equal(ok.attempt, 2);
});

test("assertClaimCurrent: sin claim y claim caduco también fallan", async (t) => {
  const dir = await repo(t);
  await assert.rejects(assertClaimCurrent(dir, "issue-5", "x"), /no existe/);
  const a = await acquireClaim(dir, "issue-5", { ttlMs: 1 });
  await new Promise((r) => setTimeout(r, 30));
  await assert.rejects(assertClaimCurrent(dir, "issue-5", a.token), /caducado/);
});

test("isStale: claim nulo o sin fecha válida cuenta como caduco", () => {
  assert.equal(isStale(null), true);
  assert.equal(isStale({}), true);
  assert.equal(isStale({ renewed_at: "no-date" }), true);
  assert.equal(
    isStale({ renewed_at: new Date().toISOString(), ttl_ms: DEFAULT_CLAIM_TTL_MS }),
    false,
  );
});

test("claim corrupto en disco no bloquea: se adquiere de nuevo", async (t) => {
  const dir = await repo(t);
  const a = await acquireClaim(dir, "issue-6", { owner: "A" });
  await writeFile(claimFile(dir, "issue-6"), "{no-es-json");
  const b = await acquireClaim(dir, "issue-6", { owner: "B" });
  assert.equal(b.acquired, true);
  assert.ok(a.token);
});

test("listClaims ordenado con bandera stale", async (t) => {
  const dir = await repo(t);
  assert.deepEqual(await listClaims(dir), [], "sin claims (incluso sin dir)");
  await acquireClaim(dir, "task-b", { owner: "x" });
  await acquireClaim(dir, "issue-1", { owner: "y", ttlMs: 1 });
  await new Promise((r) => setTimeout(r, 20));
  const all = await listClaims(dir);
  assert.deepEqual(
    all.map((c) => c.key),
    ["issue-1", "task-b"],
  );
  assert.equal(all[0].stale, true);
  assert.equal(all[1].stale, false);
});

// --- concurrencia real ----------------------------------------------------------

test("exclusión mutua entre DOS PROCESOS: exactamente un dueño", async (t) => {
  const dir = await repo(t);
  const child = `
    import(${JSON.stringify(pathToFileURL(claimPath).href)}).then(async (m) => {
      const r = await m.acquireClaim(${JSON.stringify(dir)}, "issue-9", { owner: "child" });
      console.log(JSON.stringify({ acquired: r.acquired, attempt: r.attempt }));
    }).catch((e) => { console.log(JSON.stringify({ error: String(e.message) })); });
  `;
  const two = await Promise.all([
    execFileAsync(process.execPath, ["-e", child]),
    execFileAsync(process.execPath, ["-e", child]),
  ]);
  const results = two.map((r) => JSON.parse(r.stdout.trim()));
  assert.equal(
    results.some((r) => r.error),
    false,
    JSON.stringify(results),
  );
  assert.equal(
    results.filter((r) => r.acquired).length,
    1,
    "uno adquiere, el otro ve el claim vivo",
  );
});

test("ciclos concurrentes acquire/renew/release no dejan basura ni JSON roto", async (t) => {
  const dir = await repo(t);
  const cycles = Array.from({ length: 24 }, async (_, i) => {
    const c = await acquireClaim(dir, "issue-10", { owner: `w${i}`, ttlMs: 5000 });
    if (!c.acquired) return "skipped";
    await renewClaim(dir, "issue-10", c.token).catch(() => {});
    // lector paralelo: el fichero siempre debe ser JSON válido
    try {
      JSON.parse(await readFile(claimFile(dir, "issue-10"), "utf8"));
    } catch {
      return "corrupt";
    }
    await releaseClaim(dir, "issue-10", c.token);
    return "ok";
  });
  const out = await Promise.all(cycles);
  assert.equal(out.includes("corrupt"), false, "nunca se lee un JSON a medias (tmp+rename)");
  assert.ok(out.includes("ok"));
  assert.deepEqual(await listClaims(dir), []);
  const leftovers = (await readdir(join(dir, ".software-factory", "claims"))).filter(
    (f) => f.endsWith(".lock") || f.endsWith(".tmp"),
  );
  assert.deepEqual(leftovers, [], "sin lock ni tmp huérfanos");
});

// --- CLI sf.mjs --------------------------------------------------------------

const sf = (...args) => execFileAsync(process.execPath, [sfPath, ...args]);

test("CLI: claim/claims/release con códigos de salida y --dry sin escribir", async (t) => {
  const dir = await repo(t);
  const dry = JSON.parse((await sf("claim", dir, "issue-1", "--dry")).stdout);
  assert.equal(dry.dry_run, true);
  assert.equal(dry.would_acquire, true);
  assert.equal(existsSync(join(dir, ".software-factory", "claims")), false, "--dry no escribe");
  const c = JSON.parse((await sf("claim", dir, "issue-1", "--owner", "cliA")).stdout);
  assert.equal(c.acquired, true);
  assert.match(c.token, /^[0-9a-f]{32}$/);
  await assert.rejects(sf("claim", dir, "issue-1"), (e) => {
    assert.equal(e.code, 3, "claim vivo de otro -> exit 3");
    const held = JSON.parse(e.stdout);
    assert.equal(held.acquired, false);
    assert.equal(held.holder.owner, "cliA");
    return true;
  });
  const listed = JSON.parse((await sf("claims", dir)).stdout);
  assert.deepEqual(
    listed.claims.map((x) => x.key),
    ["issue-1"],
  );
  await assert.rejects(sf("release", dir, "issue-1", "--attempt", "nope"), (e) => e.code === 3);
  const rel = JSON.parse((await sf("release", dir, "issue-1", "--attempt", c.token)).stdout);
  assert.equal(rel.released, true);
  assert.deepEqual(JSON.parse((await sf("claims", dir)).stdout).claims, []);
});

test("CLI: renew exige token; bad key no acquista", async (t) => {
  const dir = await repo(t);
  const c = JSON.parse((await sf("claim", dir, "issue-2")).stdout);
  assert.equal(
    JSON.parse((await sf("renew", dir, "issue-2", "--attempt", c.token)).stdout).renewed,
    true,
  );
  await assert.rejects(sf("renew", dir, "issue-2", "--attempt", "x"), (e) => e.code === 3);
  await assert.rejects(
    sf("claim", dir, "../escape"),
    (e) => /inválida|invalid/.test(e.stderr) || e.code === 1,
  );
});

async function initRepoWithTask(t, makeTask) {
  const dir = await repo(t);
  const task = makeTask(dir);
  await sf("init", dir, "--repo", "o/r");
  await sf("start", dir);
  const p = join(dir, ".software-factory", "state.json");
  const st = JSON.parse(await readFile(p, "utf8"));
  st.phase = "implement";
  st.tasks = [task];
  await writeFile(p, JSON.stringify(st));
  return { dir, statePath: p };
}

test("complete --attempt rechaza al trabajador obsoleto y no toca el estado", async (t) => {
  const { dir, statePath } = await initRepoWithTask(t, (d) => ({
    id: "r1-implement-01",
    phase: "implement",
    round: 1,
    status: "awaiting_agent",
    issue: { number: 7 },
    title: "x",
    result_file: join(d, ".software-factory", "results", "r.md"),
  }));
  const a = await acquireClaim(dir, "issue-7", { owner: "old" });
  // takeover: otro proceso encuentra el claim caduco y lo sustituye
  const file = claimFile(dir, "issue-7");
  const cur = JSON.parse(await readFile(file, "utf8"));
  cur.renewed_at = new Date(Date.now() - DEFAULT_CLAIM_TTL_MS - 1000).toISOString();
  await writeFile(file, JSON.stringify(cur));
  const b = await acquireClaim(dir, "issue-7", { owner: "new" });
  await assert.rejects(
    sf("complete", dir, "r1-implement-01", "--fail", "--attempt", a.token),
    (e) => {
      assert.equal(e.code, 1);
      assert.match(e.stderr, /complete rechazado/);
      return true;
    },
  );
  const st = JSON.parse(await readFile(statePath, "utf8"));
  assert.equal(st.tasks[0].status, "awaiting_agent", "el stale no escribe estado");
  assert.ok(await stat(file), "el claim del intento nuevo sobrevive");
  // el dueño actual sí puede cerrar, y la clausura libera el claim
  const done = await sf("complete", dir, "r1-implement-01", "--fail", "--attempt", b.token);
  assert.match(done.stdout, /"claim_released": "issue-7"/);
  assert.equal(await currentClaim(dir, "issue-7"), null);
  const st2 = JSON.parse(await readFile(statePath, "utf8"));
  assert.equal(st2.tasks[0].status, "failed");
});

test("complete sin --attempt sigue igual (compatibilidad)", async (t) => {
  const { dir, statePath } = await initRepoWithTask(t, (d) => ({
    id: "r1-implement-02",
    phase: "implement",
    round: 1,
    status: "awaiting_agent",
    issue: { number: 8 },
    title: "y",
    result_file: join(d, ".software-factory", "results", "r2.md"),
  }));
  const done = await sf("complete", dir, "r1-implement-02", "--fail");
  assert.match(done.stdout, /"ok": true/);
  assert.equal(JSON.parse(await readFile(statePath, "utf8")).tasks[0].status, "failed");
  await assert.rejects(
    sf("complete", dir, "r1-implement-02", "--fail", "--attempt", "bogus"),
    (e) => e.code === 1,
  );
});

// --- heartbeat con reintento (#241) -------------------------------------------

test("renewClaimWithRetry: renueva OK sin reintentos", async (t) => {
  const dir = await repo(t);
  const a = await acquireClaim(dir, "issue-20", { owner: "A" });
  const r = await renewClaimWithRetry(dir, "issue-20", a.token, { attempts: 3, baseDelayMs: 1 });
  assert.equal(r.renewed, true);
  assert.equal(r.attempts, 1, "sin reintentos necesarios");
  await releaseClaim(dir, "issue-20", a.token);
});

test("renewClaimWithRetry: token-mismatch no reintenta (intento perdido)", async (t) => {
  const dir = await repo(t);
  await acquireClaim(dir, "issue-21", { owner: "A" });
  // token incorrecto → no es transitorio, no reintenta
  const r = await renewClaimWithRetry(dir, "issue-21", "wrong-token", {
    attempts: 3,
    baseDelayMs: 1,
  });
  assert.equal(r.renewed, false);
  assert.equal(r.reason, "token-mismatch");
  assert.equal(r.attempts, 1, "token-mismatch se reporta de inmediato");
});

test("renewClaimWithRetry: no-claim no reintenta (claim ya liberado)", async (t) => {
  const dir = await repo(t);
  const r = await renewClaimWithRetry(dir, "issue-22", "tok", { attempts: 3, baseDelayMs: 1 });
  assert.equal(r.renewed, false);
  assert.equal(r.reason, "no-claim");
  assert.equal(r.attempts, 1);
});

test("renewClaimWithRetry: agota intentos y lanza con causa", async () => {
  // path inválido → mkdir falla → renewClaim lanza en cada intento
  const base = await mkdtemp(join(tmpdir(), "sf-hb-"));
  const blocking = join(base, ".software-factory");
  await writeFile(blocking, "no-es-dir");
  let threw = false;
  try {
    await renewClaimWithRetry(blocking, "issue-23", "tok", { attempts: 2, baseDelayMs: 1 });
  } catch (e) {
    threw = true;
    assert.match(e.message, /falló tras 2 intentos/);
    assert.ok(e.cause, "expone la causa original");
  }
  assert.ok(threw, "debe lanzar tras agotar los intentos");
  await rm(base, { recursive: true, force: true });
});

test("renewClaimWithRetry: onWarn captura avisos de intentos fallidos", async () => {
  const base = await mkdtemp(join(tmpdir(), "sf-hb2-"));
  const blocking = join(base, ".software-factory");
  await writeFile(blocking, "no-es-dir");
  const warns = [];
  let threw = false;
  try {
    await renewClaimWithRetry(blocking, "issue-24", "tok", {
      attempts: 2,
      baseDelayMs: 1,
      onWarn: (msg) => warns.push(msg),
    });
  } catch {
    threw = true;
  }
  assert.ok(threw);
  assert.ok(warns.length >= 2, "onWarn registra cada intento fallido");
  await rm(base, { recursive: true, force: true });
});
