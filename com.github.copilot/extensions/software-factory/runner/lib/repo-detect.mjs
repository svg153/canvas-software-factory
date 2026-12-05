// Auto-detección del repo del canvas (#121).
// Lógica pura y sin dependencias del SDK: extension.mjs inyecta authorize/isGitWorkspace/log
// para que este módulo sea unit-testable con node --test. No toca el allowlist (#132).

// Devuelve la ruta del repo a usar, o "" si no se puede auto-detectar (la UI muestra aviso).
// Orden de precedencia:
//   1. input.repo explícito (si el allowlist lo autoriza).
//   2. sessionCtx.workingDirectory, PERO solo si es un workspace git real.
// El gate de "workspace git" se aplica SIEMPRE al workingDirectory: sin él, un host de
// extensiones cuyo cwd es un directorio cualquiera lo adoptaría como repo (bug #121).
export function detectRepo({
  inputRepo,
  workingDirectory,
  workspacePath,
  authorize,
  isGitWorkspace,
  log,
} = {}) {
  // 1. Repo explícito del input del canvas (serialización de open_canvas no siempre fiable).
  if (inputRepo) {
    try {
      return authorize(inputRepo);
    } catch {
      /* fuera del allowlist: seguimos con la auto-detección */
    }
  }

  // 2. Fallback: el workingDirectory de la sesión asociada al panel.
  if (workingDirectory) {
    // Un directorio de trabajo solo es un repo válido si contiene .git (dir o archivo en worktrees).
    if (!isGitWorkspace(workingDirectory)) {
      // Si además hay un workspacePath de sesión, el workingDirectory apunta a otro sitio: útil avisar.
      // Si no hay workspacePath (host de extensiones), simplemente no adoptamos el directorio.
      if (workspacePath) {
        log?.(`workingDirectory fuera de workspace: ${workingDirectory}`, { level: "warning" });
      }
      return "";
    }
    try {
      return authorize(workingDirectory);
    } catch {
      /* no autorizable: UI mostrará el aviso de "sin repo" */
    }
  }

  return "";
}
