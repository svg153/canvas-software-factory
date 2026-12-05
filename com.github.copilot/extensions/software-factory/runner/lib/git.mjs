// Derivación del identificador GitHub (owner/repo) desde el remote origin (#82).
import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

// Acepta https://[user@]github.com/o/r(.git)[/], ssh://git@github.com/o/r(.git) y
// la forma scp git@github.com:o/r(.git). Devuelve "" para cualquier otra cosa.
export function parseRemoteUrl(url) {
  const s = String(url || "")
    .trim()
    .replace(/\/+$/, "")
    .replace(/\.git$/, "");
  const m =
    /^git@github\.com:(.+)$/i.exec(s) ||
    /^ssh:\/\/git@github\.com\/(.+)$/i.exec(s) ||
    /^https?:\/\/(?:[^/@]+@)?github\.com\/(.+)$/i.exec(s);
  if (!m) return "";
  const slug = m[1];
  return /^[\w.-]+\/[\w.-]+$/.test(slug) && !slug.split("/")[1].startsWith("-") ? slug : "";
}

export async function deriveGithubRepo(repoDir, { exec = run } = {}) {
  try {
    const { stdout } = await exec("git", ["-C", repoDir, "remote", "get-url", "origin"], {
      windowsHide: true,
    });
    return parseRemoteUrl(stdout);
  } catch {
    return "";
  }
}

// ---- Protección del checkout local (#171, GF-15) --------------------------------
// Todo lo de aquí abajo es de SOLO LECTURA sobre git: la fábrica jamás stash,
// reset --hard ni borra trabajo ajeno para "limpiar" un checkout. Si el
// checkout del usuario no es seguro para trabajar directamente, se recomienda
// otro worktree/rama o se rechaza ejecutar. Un worktree no es un sandbox:
// preserva el trabajo del usuario, no aísla procesos.

// Estado del checkout: rama actual o HEAD detached, ficheros sucios seguidos y
// sin seguir. soft: si git falla (no es repo, git ausente) devuelve ok:false
// con motivo, nunca lanza.
export async function inspectCheckout(repoDir, { exec = run } = {}) {
  let status;
  try {
    status = await exec("git", ["-C", repoDir, "status", "--porcelain=v1", "-uall"], {
      windowsHide: true,
    });
  } catch (e) {
    return { ok: false, reason: `git status falló: ${String(e.message || e).slice(0, 160)}` };
  }
  const lines = String(status.stdout || "")
    .split(/\r?\n/)
    .filter((l) => l.trim() !== "");
  const untracked = lines.filter((l) => l.startsWith("?? ")).map((l) => l.slice(3));
  const tracked = lines.filter((l) => !l.startsWith("?? ")).map((l) => l.slice(3));
  let branch = "";
  let detached = false;
  try {
    const r = await exec("git", ["-C", repoDir, "symbolic-ref", "--short", "HEAD"], {
      windowsHide: true,
    });
    branch = String(r.stdout || "").trim();
  } catch {
    detached = true; // symbolic-ref falla exactamente cuando HEAD está detached
  }
  return {
    ok: true,
    branch,
    detached,
    dirty_tracked: tracked,
    dirty_untracked: untracked,
    dirty: tracked.length + untracked.length > 0,
  };
}

// Normalizar ruta para comparaciones cross-plataforma: git worktree list
// emite forward-slashes en Windows, pero path.join produce backslashes;
// además las rutas de unidad son case-insensitive (C: = c:).
export function normPath(p) {
  const s = String(p).replace(/\\/g, "/");
  // drive-letter case-insensitive en Windows: C:/ == c:/
  return s.replace(/^([A-Za-z]):\//, (_m, d) => `${d.toUpperCase()}:/`);
}

// Mapa rama -> path del worktree que la ocupa (git worktree list --porcelain).
// Una rama solo puede estar checked-out en un worktree a la vez: aquí se
// detectan los conflictos de rama ANTES de intentar crear nada.
// Las rutas se normalizan (backslash → slash + drive-letter uppercase) para
// que la comparación funcione en Windows donde git emite C:/ mientras join
// produce C:\.
export async function worktreeBranches(repoDir, { exec = run } = {}) {
  let out;
  try {
    out = await exec("git", ["-C", repoDir, "worktree", "list", "--porcelain"], {
      windowsHide: true,
    });
  } catch (e) {
    return {
      ok: false,
      reason: `git worktree list falló: ${String(e.message || e).slice(0, 160)}`,
      byBranch: new Map(),
    };
  }
  const byBranch = new Map();
  let current = null;
  for (const line of String(out.stdout || "").split(/\r?\n/)) {
    if (line.startsWith("worktree ")) {
      current = normPath(line.slice("worktree ".length).trim());
    } else if (line.startsWith("branch refs/heads/") && current) {
      byBranch.set(line.slice("branch refs/heads/".length), current);
      current = null;
    } else if (line === "detached") current = null;
  }
  return { ok: true, byBranch };
}

export const defaultWorktreeBranch = (issueNumber) => `sf/issue-${Number(issueNumber)}`;

// Decisión de workspace seguro para ejecutar una issue. NO crea nada ni toca
// el repo: devuelve el plan para que runner/headless lo ejecuten (otro
// worktree) o rechacen la ejecución.
//   { mode: "direct", cwd }                              checkout limpio en rama
//   { mode: "worktree", path, branch, branch_conflict }  checkout sucio/detached
//   { mode: "refuse", reasons }                          git ilegible
// branch_conflict = la rama propuesta ya está checked-out en otro worktree:
// el llamador debe elegir otro nombre, no forcear.
// Cambios que NO pertenecen al usuario: los artefactos propios de la fábrica
// (.software-factory/…) se escriben en cada operación y jamás pueden hacer
// ilegible el checkout; los untracked no se pierden editando/creando ficheros,
// solo se reportan (informativo en `info`).
const isFactoryArtifact = (p) =>
  /^\.?[/\\]?\.software-factory[/\\]/.test(p.replace(/\\/g, "/")) ||
  p.startsWith(".software-factory/");
export async function planSafeWorkspace(repoDir, issueNumber, { exec = run, branch } = {}) {
  const info = await inspectCheckout(repoDir, { exec });
  if (!info.ok) return { mode: "refuse", reasons: [info.reason] };
  const reasons = [];
  const userTracked = info.ok
    ? (info.dirty_tracked || []).filter((p) => !isFactoryArtifact(p))
    : [];
  if (userTracked.length) {
    reasons.push(`checkout sucio: ${userTracked.length} seguido(s) modificado(s) por el usuario`);
  }
  if (info.detached) reasons.push("HEAD detached");
  if (!reasons.length) return { mode: "direct", cwd: repoDir, info };
  const n = Number(issueNumber);
  if (!Number.isInteger(n) || n < 1) {
    return {
      mode: "refuse",
      reasons: [...reasons, "sin número de issue no se puede planificar una rama aislada"],
    };
  }
  const target = branch || defaultWorktreeBranch(n);
  const wt = await worktreeBranches(repoDir, { exec });
  const proposedPath = normPath(join(repoDir, ".software-factory", "worktrees", `issue-${n}`));
    const occupied = wt.ok ? wt.byBranch.get(target) || null : null;
    return {
    mode: "worktree",
      path: join(repoDir, ".software-factory", "worktrees", `issue-${n}`),
    branch: target,
      branch_conflict: Boolean(occupied) && normPath(occupied) !== proposedPath,
      occupied_worktree: occupied,
    reasons,
    info,
  };
}
