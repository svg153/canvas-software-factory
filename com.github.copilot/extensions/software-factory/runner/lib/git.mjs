// Derivación del identificador GitHub (owner/repo) desde el remote origin (#82).
import { execFile } from "node:child_process";
import { resolve } from "node:path";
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
