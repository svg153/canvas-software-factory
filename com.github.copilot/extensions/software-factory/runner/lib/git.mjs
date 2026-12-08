// Derivación del identificador GitHub (owner/repo) desde el remote origin (#82).
import { execFile } from "node:child_process";
import { join, resolve } from "node:path";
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
  // #121: validar que el slug tenga exactamente dos segmentos (owner/repo) sin '-' inicial
  const parts = slug.split("/");
  if (parts.length !== 2) return "";
  const [owner, repo] = parts;
  if (!/^[\w.-]+$/.test(owner) || !/^[\w.-]+$/.test(repo)) return "";
  if (owner.startsWith("-") || repo.startsWith("-")) return "";
  return slug;
}

export async function deriveGithubRepo(repoDir, { exec = run, timeout = 5000 } = {}) {
  try {
    const { stdout } = await exec("git", ["-C", repoDir, "remote", "get-url", "origin"], {
      windowsHide: true,
      timeout,
    });
    return parseRemoteUrl(stdout);
  } catch {
    return "";
  }
}

// #325: al inicio de cada round, el runner deja el checkout PRINCIPAL del repo
// objetivo al día con su remote: fetch + reset --hard origin/<default>.
// Nunca lanza: repo ausente, sin origin, fallo de red o checkout bloqueado se
// devuelven como `warnings` para no abortar la fase discover.
// - Solo toca el worktree principal: un linked worktree (agentes) se detecta y se omite.
// - Estado sucio en fichas trackeadas -> `git stash push` con mensaje identificable
//   (los untracked, p.ej. .software-factory/, NO se stashean ni se borran).
// - #367 guard (a): si la rama actual (symbolic-ref HEAD) difiere del target, o hay
//   HEAD detached, se OMITE el reset con warning: un reset perderia el trabajo de otra rama.
// - #367 guard (b): si HEAD tiene commits no pusheados (rev-list origin/<target>..HEAD > 0),
//   se OMITE el reset con warning y se crea una rama `rescue/sync-<fecha>` (desactivable con
//   `rescue:false`) para no perder el trabajo local.
// - Log del SHA antes/despues via `log` y en el resultado.
export async function syncMainCheckout(
  repoDir,
  { exec = run, branch = "", log = () => {}, rescue = true } = {},
) {
  const res = {
    ok: false,
    before: "",
    after: "",
    branch: "",
    current: "",
    stashed: false,
    ahead: 0,
    rescue: "",
    warnings: [],
  };
  const git = async (args) => {
    const { stdout } = await exec("git", ["-C", repoDir, ...args], { windowsHide: true });
    return String(stdout || "").trim();
  };
  const warn = (msg) => {
    res.warnings.push(msg);
    log(`round sync: ${msg}`);
  };
  try {
    let inside = "";
    try {
      inside = await git(["rev-parse", "--is-inside-work-tree"]);
    } catch {
      inside = "";
    }
    if (inside !== "true") {
      warn(`${repoDir} no es un repo git: sync omitido`);
      return res;
    }
    // Worktree vinculado (los de los agentes): el reset jamas debe tocarlos.
    const norm = (p) =>
      resolve(repoDir, p)
        .replace(/[\\/]+$/, "")
        .toLowerCase();
    const gitDir = norm(await git(["rev-parse", "--absolute-git-dir"]));
    const commonDir = norm(await git(["rev-parse", "--git-common-dir"]));
    if (gitDir !== commonDir) {
      warn("el checkout es un worktree vinculado: sync omitido");
      return res;
    }
    try {
      await git(["remote", "get-url", "origin"]);
    } catch {
      warn("el repo no tiene remote origin: sync omitido");
      return res;
    }
    // Rama por defecto: la indicada, o origin/HEAD, o main como último recurso.
    let target = branch;
    if (!target) {
      try {
        target = (await git(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])).replace(
          /^origin\//,
          "",
        );
      } catch {
        target = "";
      }
    }
    if (!target) target = "main";
    res.branch = target;
    // #367 guard (a): la rama actual debe coincidir con el target antes de tocar nada.
    // Si diverge (o hay HEAD detached), un reset --hard origin/<target> perderia el
    // trabajo de OTRA rama: se omite el sync con warning, sin stashear ni resetear.
    let current = "";
    try {
      current = await git(["symbolic-ref", "--short", "HEAD"]);
    } catch {
      current = ""; // HEAD detached: no se puede comparar de forma segura con target
    }
    res.current = current;
    if (current !== target) {
      const shown = current || "(detached)";
      warn(`rama actual ${shown} != ${target}: reset omitido para no perder trabajo local`);
      return res;
    }
    try {
      res.before = await git(["rev-parse", "--verify", "-q", "HEAD"]);
    } catch {
      res.before = ""; // HEAD unborn: aun asi el reset puede traer el estado del remote
    }
    // Solo cambios trackeados: stashear untracked podria borrar .software-factory/.
    const dirty = await git(["status", "--porcelain", "--untracked-files=no"]);
    if (dirty) {
      try {
        await git([
          "stash",
          "push",
          "-m",
          `software-factory round-sync ${new Date().toISOString()}`,
        ]);
        res.stashed = true;
        warn("checkout sucio: cambios trackeados stasheados antes del reset");
      } catch (e) {
        warn(`no se pudo stashear el estado sucio: ${String(e?.message || e).slice(0, 160)}`);
        return res; // sin stash no hay reset: mejor quedarse atras que perder trabajo
      }
    }
    try {
      await git(["fetch", "origin", target]);
    } catch (e) {
      warn(
        `fetch origin/${target} fallo: ${String(e?.message || e).slice(0, 160)}; checkout sin actualizar`,
      );
      return res;
    }
    // #367 guard (b): commits locales no pusheados (ahead). Si HEAD supera a
    // origin/<target>, el reset --hard los borraria: se omite el reset, se avisa y
    // (si `rescue`) se planta una rama de rescate como ref de seguridad del trabajo.
    try {
      const count = await git(["rev-list", "--count", `origin/${target}..HEAD`]);
      res.ahead = Number.parseInt(count, 10) || 0;
    } catch {
      res.ahead = 0; // origin/<target> ausente o HEAD unborn: nada que preservar por ahead
    }
    if (res.ahead > 0) {
      if (rescue) {
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        const name = `rescue/sync-${stamp}`;
        try {
          await git(["branch", name, "HEAD"]);
          res.rescue = name;
          warn(
            `${res.ahead} commit(s) local(es) sin pushear: reset omitido; rama de rescate ${name} creada`,
          );
        } catch (e) {
          warn(
            `${res.ahead} commit(s) local(es) sin pushear: reset omitido; ` +
              `no se pudo crear la rama de rescate: ${String(e?.message || e).slice(0, 120)}`,
          );
        }
      } else {
        warn(`${res.ahead} commit(s) local(es) sin pushear: reset omitido para no perder trabajo`);
      }
      return res;
    }
    try {
      await git(["reset", "--hard", `origin/${target}`]);
    } catch (e) {
      warn(`reset --hard origin/${target} fallo: ${String(e?.message || e).slice(0, 160)}`);
      return res;
    }
    try {
      res.after = await git(["rev-parse", "--verify", "-q", "HEAD"]);
    } catch {
      res.after = "";
    }
    res.ok = true;
    log(
      `round sync: ${res.before.slice(0, 7) || "unborn"} -> ${res.after.slice(0, 7) || "?"} (origin/${target})`,
    );
    return res;
  } catch (e) {
    warn(`sync omitido: ${String(e?.message || e).slice(0, 160)}`);
    return res;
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

// #174 (GF-06): ¿el commit `sha` está integrado en la rama objetivo?
// Usa `git merge-base --is-ancestor`, que funciona igual con merge, squash y
// rebase (comprueba el commit aterrizado, no el head original del PR).
// Devuelve true (integrado), false (definitivamente no) o null (no verificable:
// repo ilegible, sha ausente, fallo de git distinto de "no es ancestro").
// Nunca lanza: el llamador decide fail-closed con null.
export async function isCommitInBase(
  repoDir,
  sha,
  base,
  { exec = run, remote = "origin", timeout = 8000 } = {},
) {
  const commit = String(sha || "").trim();
  const branch = String(base || "").trim();
  if (!/^[0-9a-f]{7,64}$/i.test(commit) || !branch) return null;
  const candidates = [`${remote}/${branch}`, branch];
  let sawError = false;
  for (const ref of candidates) {
    try {
      await exec("git", ["-C", repoDir, "merge-base", "--is-ancestor", commit, ref], {
        windowsHide: true,
        timeout,
      });
      return true;
    } catch (e) {
      // exit code 1 = no es ancestro (respuesta válida); cualquier otro = error
      // (p. ej. 128 si el ref no existe): se prueba el siguiente candidato.
      const code = Number(e?.code);
      if (code === 1) continue;
      sawError = true;
    }
  }
  return sawError ? null : false;
}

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
