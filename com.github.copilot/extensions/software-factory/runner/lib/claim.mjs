// Software Factory runner — claims locales exclusivas por repo (#171, GF-15).
// Serie Graph-first round 4. Adaptador de capacidades: #168 (dependencia).
//
// Qué es: un fichero por claim bajo <repo>/.software-factory/claims/<key>.json,
// con dueño (owner) + token de intento. Canvas, runner CLI (sf.mjs) y ejecutor
// headless (sf-run.mjs) comparten ESTE módulo: dos procesos locales no pueden
// ejecutar la misma issue a la vez.
//
// Protocolo obligatorio: claim -> release -> act. La sección crítica dura
// milisegundos (leer + escribir un JSON pequeño bajo un lock transitorio);
// NUNCA se mantiene lock alguno durante llamadas al LLM/harness ni trabajo
// lento. Quien ejecuta renueva (heartbeat) si su trabajo puede superar el TTL.
//
// Recuperación de claims huérfanas: si el dueño murió (crash) el claim caduca
// tras ttl_ms desde su último renewed_at y otro proceso puede tomarlo: el
// intento se incrementa y el token anterior queda invalidado, de modo que un
// trabajador obsoleto NO puede completar (assertClaimCurrent falla) sobre un
// intento nuevo.
//
// Alcance documentado (AC de #171):
// - Single-machine: la exclusión solo cubre procesos en la MISMA máquina que
//   comparten el sistema de ficheros del repo. No hay locks distribuidos ni
//   base de datos: el estado es local y file-based, coherente con
//   .software-factory/state.json.
// - Un worktree NO es un sandbox: protege el checkout del usuario del trabajo
//   de la fábrica, pero no aísla procesos ni credenciales. Para proteger un
//   checkout sucio/detached se usa otro worktree/rama (o se rechaza ejecutar);
//   este módulo jamás stashea, resetea ni borra trabajo ajeno.
import { mkdir, readFile, writeFile, rename, unlink, stat, readdir } from "node:fs/promises";
import { randomBytes, createHash } from "node:crypto";
import { join } from "node:path";
import { paths, nowIso } from "./state.mjs";

export const DEFAULT_CLAIM_TTL_MS = 15 * 60 * 1000; // 15 min sin renew = huérfana

// Lock transitorio del fichero de claim: sección crítica de milisegundos, así
// que el umbral de lock huérfano es corto (10 s).
const CLAIM_LOCK_STALE_MS = 10_000;
const CLAIM_LOCK_TIMEOUT_MS = 10_000;

// Claves: issue-<n> (ejecución de una issue) o task-<id> (cualquier tarea con
// id de la fábrica). Forma estricta: sin separadores de ruta ni "..".
const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

export function issueClaimKey(number) {
  const n = Number(number);
  if (!Number.isInteger(n) || n < 1)
    throw new Error(`número de issue inválido: ${JSON.stringify(number)}`);
  return `issue-${n}`;
}

export function taskClaimKey(taskId) {
  const key = `task-${String(taskId ?? "").replace(/[^A-Za-z0-9._-]/g, "-")}`;
  if (!KEY_RE.test(key) || key === "task-")
    throw new Error(`id de tarea inválida: ${JSON.stringify(taskId)}`);
  return key;
}

// Clave canónica de una tarea de la fábrica: las de implement con issue
// conocida se excluyen POR ISSUE (es la identidad que comparten canvas,
// runner y headless); el resto, por id de tarea.
// Robustez (#241): si falta id y número de issue, degrada a una clave
// determinista derivada de los campos identificadores disponibles (título,
// prompt, fase) en vez de lanzar: preflightTaskRun no debe tumbar runFactory
// por una tarea mal formada. Claves deterministas: la misma tarea produce la
// misma clave entre procesos, así que la exclusión mutua sigue funcionando.
export function claimKeyForTask(task) {
  const n = Number(task?.issue?.number);
  if (task?.phase === "implement" && Number.isInteger(n) && n > 0) return issueClaimKey(n);
  const id = task?.id;
  if (id !== undefined && id !== null && String(id).trim() !== "") {
    return taskClaimKey(id);
  }
  // Sin id: derivar clave estable de los campos identificadores presentes.
  const seed = JSON.stringify([
    task?.phase ?? "",
    task?.title ?? "",
    task?.round ?? "",
    task?.issue?.number ?? "",
    (task?.prompt ?? "").slice(0, 400),
  ]);
  const hash = createHash("sha256").update(seed).digest("hex").slice(0, 16);
  return `task-noid-${hash}`;
}

function assertKey(key) {
  if (typeof key !== "string" || !KEY_RE.test(key)) {
    throw new Error(`clave de claim inválida: ${JSON.stringify(key)}`);
  }
  return key;
}

function newToken() {
  return randomBytes(16).toString("hex");
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function claimFile(repoPath, key) {
  assertKey(key);
  return join(paths(repoPath).claims, `${key}.json`);
}

async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch {
    return null;
  }
}

// Escritura atómica: tmp único + rename (en Windows rename sustituye el
// destino de forma atómica en el mismo volumen). Un crash a mitad deja el
// claim anterior íntegro, nunca un JSON a medias.
async function atomicWriteJson(file, data) {
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(data, null, 2));
    await rename(tmp, file);
  } catch (e) {
    await unlink(tmp).catch(() => {});
    throw e;
  }
}

// Lock del fichero de claim (claims/<key>.json.lock, creación exclusiva wx).
// Recuperación de lock huérfano endurecida (lección de #29): antes de borrar
// un lock caducado se re-valida que sigue caducado y que su contenido (token
// del dueño del lock) no cambió; si cambió, otro reclamante lo recreó y hay
// que retroceder y reintentar, no borrarlo.
async function withClaimLock(repoPath, key, fn) {
  const file = claimFile(repoPath, key);
  await mkdir(paths(repoPath).claims, { recursive: true });
  const lock = `${file}.lock`;
  const deadline = Date.now() + CLAIM_LOCK_TIMEOUT_MS;
  for (let wait = 2; ; wait = Math.min(wait * 2, 50)) {
    try {
      await writeFile(lock, JSON.stringify({ pid: process.pid, token: newToken() }), {
        flag: "wx",
      });
      break;
    } catch (e) {
      if (e.code !== "EEXIST" && e.code !== "EPERM" && e.code !== "EACCES") throw e;
      let removed = false;
      try {
        const st = await stat(lock);
        if (Date.now() - st.mtimeMs > CLAIM_LOCK_STALE_MS) {
          // Re-validar identidad antes de borrar (anti doble-unlink TOCTOU).
          const content = await readJson(lock);
          const st2 = await stat(lock);
          if (
            content &&
            typeof content.token === "string" &&
            Date.now() - st2.mtimeMs > CLAIM_LOCK_STALE_MS &&
            st2.mtimeMs === st.mtimeMs
          ) {
            await unlink(lock);
            removed = true;
          }
        }
      } catch {
        /* ya desapareció o sin permiso: seguimos al timeout/reintento */
      }
      if (!removed && Date.now() > deadline)
        throw new Error(`claim bloqueado (${lock}); borra el lock si ningún proceso lo usa`);
      await sleep(wait);
    }
  }
  try {
    return await fn();
  } finally {
    await unlink(lock).catch(() => {});
  }
}

export function isStale(claim, nowMs = Date.now()) {
  if (!claim) return true;
  const renewed = Date.parse(claim.renewed_at || claim.acquired_at || "");
  if (Number.isNaN(renewed)) return true;
  const ttl =
    Number.isFinite(claim.ttl_ms) && claim.ttl_ms > 0 ? claim.ttl_ms : DEFAULT_CLAIM_TTL_MS;
  return nowMs - renewed > ttl;
}

function publicView(claim, nowMs = Date.now()) {
  return {
    key: claim.key,
    owner: claim.owner,
    pid: claim.pid,
    attempt: claim.attempt,
    acquired_at: claim.acquired_at,
    renewed_at: claim.renewed_at,
    ttl_ms: claim.ttl_ms,
    stale: isStale(claim, nowMs),
  };
}

// Adquirir (o tomar una huérfana). Devuelve SIEMPRE un resultado, sin lanzar
// por conflicto: { acquired: true, token, attempt, took_over_stale } cuando el
// llamador pasa a ser dueño; { acquired: false, reason: "held", holder } cuando
// hay un claim vivo de otro proceso. El token es obligatorio para renew/release.
export async function acquireClaim(
  repoPath,
  key,
  { owner = "", ttlMs = DEFAULT_CLAIM_TTL_MS, meta = null } = {},
) {
  const file = claimFile(repoPath, key);
  const ttl = Number(ttlMs);
  if (!Number.isFinite(ttl) || ttl < 1)
    throw new Error(`ttl_ms inválido: ${JSON.stringify(ttlMs)}`);
  return withClaimLock(repoPath, key, async () => {
    const cur = await readJson(file);
    const nowMs = Date.now();
    if (cur && !isStale(cur, nowMs)) {
      return { acquired: false, reason: "held", holder: publicView(cur, nowMs) };
    }
    const tookOver = Boolean(cur);
    const claim = {
      key,
      owner: String(owner).slice(0, 200),
      pid: process.pid,
      attempt: (Number(cur?.attempt) || 0) + 1,
      token: newToken(),
      acquired_at: nowIso(),
      renewed_at: nowIso(),
      ttl_ms: ttl,
      meta: meta ?? cur?.meta ?? null,
    };
    if (tookOver) {
      claim.recovered_from = { owner: cur.owner, attempt: cur.attempt, renewed_at: cur.renewed_at };
    }
    await atomicWriteJson(file, claim);
    return {
      acquired: true,
      token: claim.token,
      attempt: claim.attempt,
      took_over_stale: tookOver,
      claim: publicView(claim),
    };
  });
}

// Corazón del claim: renueva renewed_at. Solo el dueño del token actual.
export async function renewClaim(repoPath, key, token, { ttlMs } = {}) {
  const file = claimFile(repoPath, key);
  return withClaimLock(repoPath, key, async () => {
    const cur = await readJson(file);
    if (!cur) return { renewed: false, reason: "no-claim" };
    if (typeof token !== "string" || cur.token !== token) {
      return { renewed: false, reason: "token-mismatch", holder: publicView(cur) };
    }
    cur.renewed_at = nowIso();
    if (ttlMs !== undefined) {
      const ttl = Number(ttlMs);
      if (!Number.isFinite(ttl) || ttl < 1)
        throw new Error(`ttl_ms inválido: ${JSON.stringify(ttlMs)}`);
      cur.ttl_ms = ttl;
    }
    await atomicWriteJson(file, cur);
    return { renewed: true, attempt: cur.attempt, claim: publicView(cur) };
  });
}

// Heartbeat con reintento (#241): renueva el claim con backoff exponencial
// hasta N intentos; los fallos transitorios (lock ocupado, EBUSY, etc.) no
// deben tumbar la ejecución en silencio. Si el claim fue sustituido
// (token-mismatch) o ya no existe (no-claim), NO se reintenta: el intento se
// perdió y el llamador debe abortar, no reintentar.
export async function renewClaimWithRetry(
  repoPath,
  key,
  token,
  { attempts = 3, baseDelayMs = 500, ttlMs, onWarn = null } = {},
) {
  let lastErr = null;
  for (let i = 0; i < attempts; i++) {
    try {
      const r = await renewClaim(repoPath, key, token, { ttlMs });
      if (!r.renewed && r.reason !== "no-claim" && r.reason !== "token-mismatch") {
        // razón inesperada: tratar como transitorio
        if (typeof onWarn === "function") onWarn(r.reason);
        if (i < attempts - 1) {
          await sleep(baseDelayMs * 2 ** i);
          continue;
        }
      }
      return { ...r, attempts: i + 1 };
    } catch (e) {
      lastErr = e;
      if (typeof onWarn === "function") onWarn(String(e.message || e));
      if (i < attempts - 1) await sleep(baseDelayMs * 2 ** i);
    }
  }
  const err = new Error(
    `heartbeat ${key} falló tras ${attempts} intentos: ${String(lastErr?.message || lastErr)}`,
  );
  err.cause = lastErr;
  throw err;
}

// Liberar el claim. Solo el token actual puede liberar: un trabajador obsoleto
// que intente liberar el intento nuevo recibe token-mismatch y NO destruye el
// claim vigente.
export async function releaseClaim(repoPath, key, token) {
  const file = claimFile(repoPath, key);
  return withClaimLock(repoPath, key, async () => {
    const cur = await readJson(file);
    if (!cur) return { released: false, reason: "no-claim" };
    if (typeof token !== "string" || cur.token !== token) {
      return { released: false, reason: "token-mismatch", holder: publicView(cur) };
    }
    const view = publicView(cur);
    await unlink(file).catch(() => {});
    return { released: true, claim: view };
  });
}

// Leer el claim actual (o null), con bandera stale calculada.
export async function currentClaim(repoPath, key) {
  const cur = await readJson(claimFile(repoPath, key));
  return cur ? { ...publicView(cur), meta: cur.meta ?? null } : null;
}

export async function listClaims(repoPath) {
  let files = [];
  try {
    files = (await readdir(paths(repoPath).claims)).filter((f) => f.endsWith(".json"));
  } catch {
    return [];
  }
  const out = [];
  for (const f of files) {
    const cur = await readJson(join(paths(repoPath).claims, f));
    if (cur && cur.key) out.push({ ...publicView(cur), meta: cur.meta ?? null });
  }
  return out.sort((a, b) => (a.key < b.key ? -1 : 1));
}

// Puerta de cierre: lanza si el llamador ya NO es el dueño actual (claim
// ausente, caduco o sustituido por un intento nuevo). Es lo que impide que un
// trabajador obsoleto complete sobre un intento nuevo.
export async function assertClaimCurrent(repoPath, key, token) {
  const cur = await readJson(claimFile(repoPath, key));
  if (!cur)
    throw new Error(`claim ${key} no existe: imposible completar (intento perdido o ya liberado)`);
  if (typeof token !== "string" || cur.token !== token) {
    throw new Error(
      `claim ${key} sustituido: el token del intento ${cur.attempt} no es el actual (stale worker)`,
    );
  }
  if (isStale(cur)) {
    throw new Error(
      `claim ${key} caducado (ttl): renuévalo antes de completar o el resultado es sospechoso`,
    );
  }
  return { attempt: cur.attempt };
}
