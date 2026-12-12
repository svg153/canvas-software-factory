// Software Factory runner — state machine shared by the CLI and the canvas.
// Lives in <repo>/.software-factory/
import {
  mkdir,
  readFile,
  writeFile,
  appendFile,
  readdir,
  rename,
  unlink,
  stat,
  chmod,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { normTitle } from "./graph.mjs";
import { CURRENT_SCHEMA } from "./state-migration.mjs";
import { emptyAudit } from "./audit.mjs";
import { applyNotesPolicy } from "./notes-policy.mjs";

export const SF_DIR = ".software-factory";
export const PHASES = ["discover", "plan", "grill", "issues", "implement", "review"];

export function paths(repoPath) {
  const root = join(repoPath, SF_DIR);
  return {
    root,
    state: join(root, "state.json"),
    pending: join(root, "pending"),
    results: join(root, "results"),
    // Claims locales exclusivas (#171): un fichero JSON por clave (issue-N /
    // task-<id>) con dueño + token de intento. Canvas, runner y headless.
    claims: join(root, "claims"),
    log: join(root, "events.log"),
    plan: join(root, "plan.md"),
    draft: join(root, "issues-draft.json"),
  };
}

export { HARNESS_IDS as HARNESSES } from "./harnesses.mjs";

export const nowIso = () => new Date().toISOString();

export function defaultState(repoPath, opts = {}) {
  return {
    // Un estado nuevo ya nace en el esquema vigente: `sf migrate` no tiene nada
    // que hacer y no emite avisos engañosos en un repo recién inicializado.
    schema_version: CURRENT_SCHEMA,
    repo: opts.repo || "",
    repo_path: repoPath,
    project_id: opts.project || "",
    project_owner: opts.projectOwner || opts.repo?.split("/")[0] || "",
    harness: opts.harness || "",
    model: opts.model || "",
    status: "idle", // idle | running | paused | done
    round: 1,
    max_rounds: Number(opts.rounds ?? 3),
    phase: "discover",
    notes: "",
    tasks: [],
    issues: [],
    // PRs abiertas por la fábrica, registradas con `sf pr <repo> <taskId> <url>`:
    // { number, url, round, task_id, recorded_at }. alimenta el work order de
    // feedback de la fase implement (un pase por PR y round; vacio = fase auto-skip).
    prs: [],
    // Ideas del usuario ("vocal ideas"): cada una es una semilla que la próxima
    // fase plan descompone en 1+ issues. Ciclo: new -> planned (al salir de plan)
    // -> triaged (al salir de grill). Status lo mueve la máquina de fases, no el agente.
    seeds: [],
    // Ingesta del repo: snapshot mecánico (gh) del trabajo YA abierto — issues y PRs
    // abiertas y items del Project — para que un repo "a medias" continúe de forma
    // autónoma. Lo rellena `sf.mjs intake`; null = aún sin ingesta.
    inventory: null,
    // Ledger de auditoría (#350): huellas de hallazgos ya vistos + presupuesto y
    // señal de convergencia. Lo alimenta `sf audit record`; la UI solo lo lee.
    audit: emptyAudit(),
    // #349: override del presupuesto de hallazgos por round (init --audit-budget);
    // null = curva decreciente automática. converged/converge_reason los fija
    // `advance` cuando la fábrica para por rendimientos decrecientes.
    audit_budget: opts.auditBudget ?? null,
    converged: false,
    converge_reason: null,
    updated_at: nowIso(),
  };
}

// Semillas pendientes de materializar: las que aún no ha visto ninguna fase plan.
export function newSeeds(state) {
  return (state.seeds || []).filter((s) => s.status === "new");
}

export async function loadState(repoPath) {
  const p = paths(repoPath);
  try {
    return JSON.parse(await readFile(p.state, "utf8"));
  } catch {
    return null;
  }
}

// #223: nombre del temporal de atomicWrite -> `${file}.${pid}.${rand}.tmp`.
// Extrae el pid embebido; null si no es reconocible (tmp ajeno o con formato distinto).
function parseTmpPid(name) {
  if (!name.endsWith(".tmp")) return null;
  const parts = name.slice(0, -".tmp".length).split(".");
  if (parts.length < 2) return null;
  const pid = Number(parts[parts.length - 2]);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

// Un pid está vivo si process.kill(pid, 0) no lanza ESRCH; EPERM significa que existe
// pero no tenemos permiso para señalizarlo (lo tratamos como vivo para no borrar su tmp).
function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

// #223: limpia los .tmp huérfanos de atomicWrite en un directorio. Son restos de un crash
// entre writeFile y rename que conservan contenido pre-rename (en prompt_file puede estar
// sin redactar). Reglas:
//  - Se conserva el tmp cuyo pid embebido está vivo Y es reciente (escritura en curso: la
//    ventana writeFile->rename es de milisegundos) y el del propio proceso.
//  - Se borra el tmp cuyo pid ya no existe (crash confirmado).
//  - Un tmp con pid vivo pero DEMASIADO viejo es un pid reciclado por otro proceso: no
//    puede ser una escritura nuestra, así que se barre (backstop de edad).
//  - Un tmp sin pid reconocible se borra solo si es claramente viejo (maxAgeMs).
// Nunca lanza: la limpieza es heurística y best-effort.
export async function cleanupStaleTmp(dir, maxAgeMs = 60_000) {
  let entries;
  try {
    entries = await readdir(dir);
  } catch {
    return;
  }
  const now = Date.now();
  await Promise.all(
    entries
      .filter((f) => f.endsWith(".tmp"))
      .map(async (f) => {
        const full = join(dir, f);
        const pid = parseTmpPid(f);
        if (pid === process.pid) return;
        // pid muerto confirmable -> huérfano, se borra sin más.
        if (pid !== null && !isPidAlive(pid)) {
          await unlink(full).catch(() => {});
          return;
        }
        // pid vivo (o sin pid): se conserva solo si es reciente. Un tmp viejo con pid vivo
        // es un pid reciclado; sin pid reconocible, viejo = resto abandonado.
        let st = null;
        try {
          st = await stat(full);
        } catch {
          return; // desapareció o sin permiso: nada que borrar
        }
        if (now - st.mtimeMs <= maxAgeMs) return;
        await unlink(full).catch(() => {});
      }),
  );
}

// Escritura atómica compartida: tmp único (pid+aleatorio) + rename. Un crash a mitad
// deja el fichero anterior íntegro, nunca a medias.
// #223: el tmp se crea con modo 0o600 (sin permisos de grupo/otros) y se refuerza con
// chmod explícito, porque state.json/events.log/pending/*.md pueden contener datos
// sensibles (prompt_file incluso sin redactar si el crash es previo al rename). En POSIX
// el chmod deja el fichero definitivo en 0600 tras el rename. En Windows los bits de modo
// POSIX no son vinculantes (los permisos los manda el ACL de NTFS) y chmod solo puede
// marcar/desmarcar lectura: ahí el modo es una cortesía, no una garantía; el límite está
// documentado en docs/logging.md. También se limpian los .tmp huérfanos del directorio.
async function atomicWrite(file, data) {
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    await writeFile(tmp, data, { mode: 0o600 });
    await chmod(tmp, 0o600).catch(() => {});
    await rename(tmp, file);
  } catch (e) {
    await unlink(tmp).catch(() => {});
    throw e;
  }
  await cleanupStaleTmp(dirname(file));
}

const LOCK_STALE_MS = 30_000;
// #audit: el deadline debe superar al umbral de lock huérfano; si no, la
// recuperación es inalcanzable (antes 15s < 30s) y un crash bloqueaba el estado.
const LOCK_TIMEOUT_MS = 45_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Recupera un lock huérfano con re-validación anti-TOCTOU: solo se borra si el
// mtime no cambió y el contenido sigue siendo el mismo entre dos lecturas (mismo
// patrón endurecido que claim.mjs). Devuelve true si se eliminó.
async function recoverStaleLock(lock) {
  try {
    const before = await stat(lock);
    if (Date.now() - before.mtimeMs <= LOCK_STALE_MS) return false;
    const content = await readFile(lock, "utf8").catch(() => null);
    const after = await stat(lock);
    if (
      content !== null &&
      after.mtimeMs === before.mtimeMs &&
      after.size === before.size &&
      (await readFile(lock, "utf8").catch(() => null)) === content
    ) {
      await unlink(lock);
      return true;
    }
  } catch {
    /* ya eliminado o sin permiso: se reintenta en la siguiente vuelta */
  }
  return false;
}

// Lock de fichero (state.json.lock, creación exclusiva) entre procesos: canvas y runner.
export async function withStateLock(repoPath, fn) {
  const p = paths(repoPath);
  await mkdir(p.pending, { recursive: true });
  await mkdir(p.results, { recursive: true });
  // #223: al abrir el estado también se barrerán los .tmp huérfanos del directorio raíz
  // (restos de un crash previo), además de la limpieza que hace cada atomicWrite.
  await cleanupStaleTmp(p.root).catch(() => {});
  const lock = `${p.state}.lock`;
  const owner = String(process.pid);
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (let wait = 5; ; wait = Math.min(wait * 2, 100)) {
    try {
      await writeFile(lock, owner, { flag: "wx", mode: 0o600 });
      break;
    } catch (e) {
      if (e.code !== "EEXIST" && e.code !== "EPERM" && e.code !== "EACCES") throw e;
      await recoverStaleLock(lock);
      if (Date.now() > deadline)
        throw new Error(`state.json bloqueado (${lock}); borra el lock si ningún proceso lo usa`);
      await sleep(wait);
    }
  }
  try {
    return await fn();
  } finally {
    // Solo se borra el lock si sigue siendo el nuestro: si fue recuperado como
    // huérfano y otro proceso creó uno nuevo, no se pisa.
    try {
      if ((await readFile(lock, "utf8")) === owner) await unlink(lock);
    } catch {
      /* lock ausente o ya sustituido */
    }
  }
}

// #209: embudo forzado — redacta secretos en TODA cadena de state.json antes
// de escribir a disco. Todos los writers (addNote en gh.mjs, sync_project en
// service.mjs, sf-run.mjs) pasan por aquí; nadie necesita redactar por su
// cuenta. El recorrido cubre valores Y claves sin importar la forma (string,
// array u objeto anidado): notes, seeds[*].text, títulos de tasks/issues/
// inventory y las claves de issue_failures (indexadas por título).
function redactStateSecrets(state) {
  // Deep-clone vía JSON primero: conserva la semántica de serialización de
  // JSON.stringify(state) (undefined/funciones se pierden, Date → ISO) y no
  // muta el estado en memoria del caller.
  const clone = JSON.parse(JSON.stringify(state));
  const walk = (value) => {
    if (typeof value === "string") return redactSecrets(value);
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === "object") {
      const out = {};
      for (const [k, v] of Object.entries(value)) out[redactSecrets(k)] = walk(v);
      return out;
    }
    return value;
  };
  return walk(clone);
}

async function writeStateUnlocked(repoPath, state) {
  state.updated_at = nowIso();
  // #362: notes acotadas en disco — dedupe de project-add + rotación que
  // preserva notas de bloqueo. Se aplica solo a la copia que se escribe; el
  // estado en memoria del caller no se muta (coherente con redactStateSecrets).
  const toWrite =
    typeof state.notes === "string" && state.notes.length > 0
      ? { ...state, notes: applyNotesPolicy(state.notes).notes }
      : state;
  // Embudo forzado: toda escritura a state.json pasa por redactStateSecrets.
  // El valor devuelto es también la copia redactada, de modo que el
  // broadcast/SSE de service.mjs no muestra en memoria lo que en disco está
  // redactado. La redacción previa de cmdIdea (sf.mjs) sigue siendo
  // necesaria: redacta antes del truncate a 80 chars.
  const safe = redactStateSecrets(toWrite);
  await atomicWrite(paths(repoPath).state, JSON.stringify(safe, null, 2));
  return safe;
}

export function saveState(repoPath, state) {
  return withStateLock(repoPath, () => writeStateUnlocked(repoPath, state));
}

// #358: cmdNext calcula la evidencia de entrega sobre un snapshot (state0) cargado
// ANTES de las llamadas gh lentas (syncPrStatuses / refreshDeliveryEvidence). Si ese
// snapshot se persiste con saveState, pisa escrituras concurrentes (p.ej. un `complete`
// que marcó una tarea done durante la ventana): la tarea vuelve a abrirse y `next` la
// re-emite. Este helper persiste como read-modify-write bajo lock: traslada SOLO los
// campos `delivery` calculados (match por issue number) y las notas añadidas en esta
// ejecución, nunca el snapshot completo.
export async function persistDeliveryEvidence(repoPath, stale, notesBefore = "") {
  const hasNotes = typeof stale.notes === "string";
  const fresh = hasNotes && stale.notes.startsWith(notesBefore);
  const added = fresh ? stale.notes.slice(notesBefore.length) : "";
  // #372: un writer concurrente modificó notes durante la ventana gh y el lote de
  // notas de delivery no puede trasladarse sin pisar escrituras ajenas. El descarte
  // conservador se conserva (no se escribe el lote rancio), pero ya no es silencioso:
  // queda una nota corta de descarte visible en `sf status`.
  const discarded = hasNotes && !fresh && stale.notes !== notesBefore;
  return updateState(repoPath, (cur) => {
    const byNum = new Map((cur.issues || []).map((it) => [Number(it.number), it]));
    let applied = false;
    for (const src of stale.issues || []) {
      const target = byNum.get(Number(src.number));
      if (target && src.delivery) {
        target.delivery = src.delivery;
        applied = true;
      }
    }
    if (added && !(cur.notes || "").includes(added)) cur.notes = (cur.notes || "") + added;
    if (discarded) {
      // Semántica de addNote (gh.mjs): append a notes bajo el mismo lock.
      const note = "\ndelivery: lote de notas descartado (notes concurrentes)";
      if (!(cur.notes || "").includes(note)) cur.notes = (cur.notes || "") + note;
    }
    return applied || added || discarded ? cur : false;
  });
}

// Read-modify-write bajo lock: ninguna mutación concurrente se pierde.
// mutate recibe el estado actual (o null) y puede devolver otro objeto; si devuelve
// false no se escribe.
export function updateState(repoPath, mutate) {
  return withStateLock(repoPath, async () => {
    const current = await loadState(repoPath);
    const result = await mutate(current);
    if (result === false) return current;
    return writeStateUnlocked(repoPath, result ?? current);
  });
}
// Redacción de secretos (defensa en profundidad, #119): events.log no debe contener
// tokens ni credenciales. El runner no loggea secretos por diseño (gh CLI gestiona su
// propia auth; gh.mjs y service.mjs no escriben en events.log), pero dos puntos de
// entrada reciben texto libre: semillas de ideas (sf.mjs idea) y notas de fallo del
// adaptador (sf-run.mjs). logEvent es el único embudo de escritura de events.log, así
// que redacta ahí los patrones conocidos antes de appendear.
// Los delimitadores usan lookbehind en vez de \b: \b pierde el token cuando va
// pegado a caracteres como < o "token=xyz", y el lookbehind solo excluye
// caracteres de palabra (verdadera concatenación) para no dar falsos positivos.
const SECRET_PATTERNS = [
  /(?<![A-Za-z0-9_])gh[posru]_[A-Za-z0-9]{36,}/g, // GitHub PAT clásico / OAuth / user-to-server / server-to-server / refresh
  /(?<![A-Za-z0-9_])github_pat_[A-Za-z0-9]{22,}_[A-Za-z0-9]{22,}/g, // GitHub fine-grained PAT
  /(?<![A-Za-z0-9_])xox[a-z]-[A-Za-z0-9-]{10,}/g, // Slack tokens (xoxb/xoxp/xoxa/xoxr/xoxs/xoxe...)
  /(?<![A-Za-z0-9_])AKIA[0-9A-Z]{16,}/g, // AWS access key ID
  /(?<![A-Za-z0-9_])AIza[0-9A-Za-z_-]{35,}/g, // Google API key
  /(?<![A-Za-z0-9_])sk-ant-[A-Za-z0-9_-]{20,}/g, // Anthropic API key (va antes que el sk- genérico)
  /(?<![A-Za-z0-9_])sk-[A-Za-z0-9_-]{20,}/g, // OpenAI y derivados (sk-proj-...)
  /(?<![A-Za-z0-9_])npm_[A-Za-z0-9]{36,}/g, // npm automation tokens
  // Issue #225: tokens con prefijo de proveedor fuera del listados clásico.
  // Stripe (sk_live_/sk_test_/rk_*/pk_*), GitLab PAT (glpat-), HuggingFace
  // (hf_), PyPI (pypi-), Slack app-level (xapp-), Linear (lin_api_), SendGrid
  // (SG.), HashiCorp Vault (hvs.). Longitudes mínimas por formato oficial.
  /(?<![A-Za-z0-9_])(?:sk_(?:live|test)_[A-Za-z0-9]{16,}|rk_(?:live|test)_[A-Za-z0-9]{16,}|pk_(?:live|test)_[A-Za-z0-9]{16,}|glpat-[A-Za-z0-9_-]{20,}|hf_[A-Za-z0-9]{20,}|pypi-[A-Za-z0-9_-]{20,}|xapp-[A-Za-z0-9-]{10,}|lin_api_[A-Za-z0-9]{20,}|SG\.[A-Za-z0-9_-]{20,}|hvs\.[A-Za-z0-9_-]{20,})/g,
  // Issue #225: Azure SAS token — firma en query string (sig=…), base64url con
  // % encoding. El lookbehind evita casar dentro de otra palabra.
  /(?<![A-Za-z0-9_])sig=[A-Za-z0-9%+/]{16,}={0,2}/gi,
  // Issue #225: Authorization Basic header — credencial user:pass en base64.
  // Conserva el nombre del header para legibilidad del log ($1[REDACTED]).
  [/(Authorization:\s*Basic\s+)[A-Za-z0-9+/=]{8,}/gi, "$1[REDACTED]"],
  // Issue #225: credenciales en DSN/URL de conexión (postgres://, mysql://,
  // redis://, DATABASE_URL, …): scheme://user:password@host. El lookbehind
  // conserva el scheme; user puede ser vacío (redis://:token@host); password
  // mínimo 4 chars. URLs sin credenciales (https://host/path) NO casan.
  /(?<=[a-z][a-z0-9+.-]*:\/\/)[^\s/@:'"]*:[^\s@'"]{4,}@/g,
  // JWT: tres segmentos base64url con prefijo eyJ (= '{"'), lo bastante distintivo
  // como para no necesitar lookbehind.
  /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  /(?<![A-Za-z0-9_])Bearer\s+[A-Za-z0-9._~+/-]{16,}={0,2}/gi, // Authorization Bearer header
  // Clave privada PEM: bloque completo BEGIN..END (el header solo no redacta
  // nada: el secreto está en el cuerpo). Si el END se truncó, se redacta hasta
  // el final del mensaje para no dejar el cuerpo en claro.
  /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----|$)/g,
  // Pares clave=valor con prefijo/sufijo (x_password=, db_secret:, client_secret:…).
  // Issue #190: complementa al kv genérico de abajo — este conserva el nombre de la
  // clave y el separador ($1$2[REDACTED]) y admite valores entre comillas (aunque
  // sean cortos) o sin comillas de >=6 chars. Va ANTES del kv genérico para que la
  // variante con prefijo gane; el genérico sigue cubriendo términos desnudos.
  // Issue #210: usa negative lookbehind (?<![A-Za-z0-9]) en vez de \b para exigir
  // frontera de palabra real y evitar falsos positivos como bypass= o compass:.
  // Entrada [regex, replacement]: conserva clave y separador ($1$2).
  // Fix #210: reestructurado para que la keyword aparezca al inicio del match,
  // no como substring en cualquier parte (evita que "bypass" case "pass").
  // Issue #225: la clave admite una comilla de cierre opcional antes del
  // separador (["']? tras [A-Za-z0-9_-]*) para cubrir JSON kv {"password": "…"}
  // — antes la comilla de cierre bloqueaba el match — y se añade api[-_]?secret
  // a la alternancia (cubre claves pegadas como apisecret= / api_secret=).
  [
    /(?<![A-Za-z0-9])((?:pass(?:word|wd)?|pwd|secret|token|api[-_]?key|apikey|api[-_]?secret|access[-_]?key|accesskey|private[-_]?key|privatekey|client[-_]?secret|credential)[A-Za-z0-9_-]*["']?)([ \t]*[=:][ \t]*)(?:"[^"\n]*"|'[^'\n]*'|[^\s"',;]{6,})/gi,
    "$1$2[REDACTED]",
  ],
  // Par clave-valor genérico: "api_key=...", "access_token: ...", "password=..."
  // El lookahead evita re-redactar el valor "[REDACTED]" que ya produjo el kv
  // con prefijo de #190 cuando va seguido de >=12 chars sin espacio.
  // Issue #210: alinea el anclaje con el kv de prefijo usando (?<![A-Za-z0-9]) en
  // vez de \b, para que un término tras "_" o "-" (p. ej. db_secret=) ancle igual
  // que en el patrón de prefijo. OJO: este cambio NO arregla bypass=/compass: —esos
  // falsos positivos venía del kv de prefijo (ningún término genérico aparece en
  // esas palabras); aquí el cambio es una ampliación menor, no una corrección de FP.
  /(?<![A-Za-z0-9])(api[_-]?key|access[_-]?token|auth[_-]?token|secret|password|passwd|pwd)\s*[=:]\s*(?!\[REDACTED\])\S{12,}/gi,
  // Blobs base64 largos (heurística; límite documentado en docs/logging.md).
  // Issue #190: NO decodifica: detecta por longitud (>=64) + charset [A-Za-z0-9+/]
  // para no confundir con hashes hex puros. El borde izquierdo excluye
  // [A-Za-z0-9+/] (no empezar a mitad de blob) pero NO excluye "=", de modo que la
  // forma KEY=<blob> sin espacio también se detecta.
  // Issue #210: el lookahead exige + o = (antes aceptaba también /) para evitar que
  // URLs largas sin esos chars se redacten enteras. Consecuencia deliberada: un blob
  // base64 cuyo único char específico es "/" ya no se detecta (límite ampliado; ver
  // docs/logging.md). Los tokens base64 reales suelen llevar + o = (padding).
  // El gap se volvió a cubrir en #225 con el patrón complementario de abajo
  // (blobs cuyo único char distintivo es "/").
  /(?<![A-Za-z0-9+/])(?=[A-Za-z0-9+/]*[+=])[A-Za-z0-9+/]{64,}={0,2}(?![A-Za-z0-9+/=])/g,
  // Issue #225: blobs base64 cuyo único carácter distintivo es "/" — el
  // narrowing de #210 (lookahead [+=]) los dejaba fuera. Heurística
  // complementaria: exige "/" dentro del blob, NINGÚN + o = delante (esos los
  // cubre el patrón anterior) y excluye contexto URL en el borde izquierdo
  // (precedido de ".", ":" o "/": scheme, host o continuación de path) para no
  // reintroducir el falso positivo de URLs largas que motivó #210.
  // Consecuencia aceptada y documentada en docs/logging.md: un path largo con
  // ≥64 chars entre [A-Za-z0-9+/] (sin "." ni "-") y al menos un "/" también se
  // redacta. Los hashes hex puros (sin +, = ni /) siguen excluidos por diseño.
  /(?<![A-Za-z0-9+/.:])(?=[A-Za-z0-9+/]*\/)(?![A-Za-z0-9+/]*[+=])[A-Za-z0-9+/]{64,}={0,2}(?![A-Za-z0-9+/=])/g,
];

export function redactSecrets(msg) {
  let out = String(msg ?? "");
  for (const entry of SECRET_PATTERNS) {
    // Cada patrón puede ser un regex (reemplazo fijo "[REDACTED]") o un par
    // [regex, replacement] para conservar grupos de la clave (#190 kv).
    const [re, replacement] = Array.isArray(entry) ? entry : [entry, "[REDACTED]"];
    out = out.replace(re, replacement);
  }
  return out;
}

export async function logEvent(repoPath, msg) {
  const p = paths(repoPath);
  await mkdir(p.root, { recursive: true });
  // #223: events.log se crea en 0600. appendFile solo fija el mode al crear, así que se
  // refuerza con chmod para cubrir logs preexistentes creados con el umask (0644) antes de
  // este fix (en Windows chmod es no-op para permisos de usuario; límite en docs/logging.md).
  await appendFile(p.log, `[${nowIso()}] ${redactSecrets(msg)}\n`, { mode: 0o600 });
  await chmod(p.log, 0o600).catch(() => {});
}

export function taskById(state, id) {
  return state.tasks.find((t) => t.id === id);
}

export function openTasks(state, phase = state.phase) {
  // done y failed cierran la tarea: si no, una task fallida se re-clamaría para siempre.
  // El fallo se hace visible aparte (notes/status/output), no se oculta.
  return state.tasks.filter(
    (t) => t.phase === phase && t.status !== "done" && t.status !== "failed",
  );
}

export const CLOSED_PR_STATUSES = new Set(["merged", "closed"]);
export const isClosedPr = (pr) => !!pr && CLOSED_PR_STATUSES.has(String(pr.status ?? ""));

export function failedTasks(state, phase = state.phase, round = state.round) {
  return state.tasks.filter((t) => t.phase === phase && t.round === round && t.status === "failed");
}

export { normTitle } from "./graph.mjs";

// Identidad canónica: number/url; el título normalizado solo es fallback.
export function sameIssue(a, b) {
  if (!a || !b) return false;
  if (a.number && b.number) return Number(a.number) === Number(b.number);
  if (a.url && b.url && a.url !== "(dry-run)" && b.url !== "(dry-run)") return a.url === b.url;
  const ta = normTitle(a.title);
  return ta !== "" && ta === normTitle(b.title);
}

export { unclaimedIssues } from "./graph.mjs";
let seq = 0;
export function newTask(state, phase, title) {
  seq = state.tasks.length;
  const id = `r${state.round}-${phase}-${String(++seq).padStart(2, "0")}`;
  const p = paths(state.repo_path);
  const task = {
    id,
    round: state.round,
    phase,
    title,
    status: "pending", // pending | awaiting_agent | done | failed
    prompt_file: join(p.pending, `${id}.md`),
    result_file: join(p.results, `${id}.md`),
    created_at: nowIso(),
  };
  state.tasks.push(task);
  return task;
}

export async function writeWorkOrder(task, prompt) {
  await mkdir(join(task.prompt_file, ".."), { recursive: true });
  // #220: el prompt de la work order es texto libre generado del round (incluye
  // cuerpos de issue/PR inyectados) y se persiste en pending/*.md. Igual que
  // state.json y events.log, pasa por redactSecrets antes de escribir a disco.
  await atomicWrite(task.prompt_file, redactSecrets(prompt));
  task.status = "awaiting_agent";
}

export async function hasResult(task) {
  try {
    // Un archivo vacío o solo espacios no es un informe: complete sin --force
    // debe exigir contenido real (QA: antes bastaba tocar el archivo).
    const content = await readFile(task.result_file, "utf8");
    return content.trim().length > 0;
  } catch {
    return false;
  }
}

export async function listPendingFiles(dir) {
  try {
    return (await readdir(dir)).filter((f) => f.endsWith(".md"));
  } catch {
    return [];
  }
}
