import { realpathSync, statSync } from "node:fs";
import { delimiter, isAbsolute, relative, sep } from "node:path";

const CASE_INSENSITIVE = process.platform === "win32" || process.platform === "darwin";

export class RepoNotAllowedError extends Error {
  constructor() {
    super("sf_repo_no_permitido");
    this.code = "sf_repo_no_permitido";
  }
}

// #132: una raíz de unidad (C:\, D:/, share UNC, /) jamás es un repo legítimo y, si entrase
// en la allowlist, convertiría toda la unidad en raíz autorizada. Se rechaza en canonicalDir
// para que authorize/resolve/SF_ALLOWED_ROOTS fallen cerrados ante la "forma drive C:".
function isDriveRoot(p) {
  if (process.platform === "win32") {
    return /^[a-z]:[\\/]?$/i.test(p) || /^\\\\[?.]\\[a-z]:\\?$/i.test(p) || /^\\\\[^\\]+\\[^\\]+\\?$/.test(p);
  }
  return p === "/";
}

function canonicalDir(value) {
  if (typeof value !== "string" || !value || value.includes("\0") || !isAbsolute(value)) return null;
  try {
    const real = realpathSync.native(value);
    if (isDriveRoot(real) || isDriveRoot(value)) return null;
    return statSync(real).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

function within(root, dir) {
  const norm = (p) => (CASE_INSENSITIVE ? p.toLowerCase() : p);
  const rel = relative(norm(root), norm(dir));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel) && !rel.startsWith(`..${sep}`));
}

// Raíces permitidas: workspace de la sesión + las autorizadas explícitamente
// (apertura del canvas con input.repo o SF_ALLOWED_ROOTS). Todo se compara con realpath.
export function createRepoAllowlist({ defaultRepo, env = process.env }) {
  const extra = new Set();
  for (const root of String(env.SF_ALLOWED_ROOTS || "").split(delimiter)) {
    const real = canonicalDir(root.trim());
    if (real) extra.add(real);
  }
  const roots = () => {
    const base = canonicalDir(defaultRepo());
    return base ? [base, ...extra] : [...extra];
  };
  return {
    // #132: authorize() solo se invoca desde el contexto de sesión/instancia del canvas
    // (open/detectRepo con input.repo o workingDirectory de la sesión). Registra la raíz;
    // ya no hay ningún otro camino para ampliar el allowlist, y las raíces de unidad se
    // rechazan (fail-closed).
    authorize(dir) {
      const real = canonicalDir(dir);
      if (!real) throw new RepoNotAllowedError();
      extra.add(real);
      return real;
    },
    resolve(requested) {
      if (requested === undefined || requested === null || requested === "") return defaultRepo();
      const real = canonicalDir(requested);
      if (!real || !roots().some((root) => within(root, real))) throw new RepoNotAllowedError();
      return real;
    },
  };
}
