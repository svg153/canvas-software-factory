import { createInitPayload, renderGithub, renderState, routeWithRepo, renderArchitectureInspection, renderEvidenceArtifact } from "/ui.mjs";

const params = new URLSearchParams(location.search);
let repo = params.get("repo") || "";
// Carpeta resuelta por el servidor cuando la URL no trae ?repo= (cwd de la sesión o
// --repo). Se usa solo para el aviso pre-flight; las peticiones siguen sin parámetro.
let serverRepoPath = "";
let events = null;
let sseDown = false;
let loadSeq = 0;
let repoSeq = 0;
let lastState = null;
let lastGithub = null;
let lastArchitecture = null;
let renderedArchitecture;
const LOG_CAP = 200;
const STORE_PREFIX = "sf.";
// Vistas principales (Pipeline/Ideas) + paneles del dock. selectTab conmuta todos.
const TAB_NAMES = ["pipeline", "ideas", "board", "graph", "order", "github", "intake", "log"];
const DOCK_TABS = new Set(["board", "graph", "order", "github", "intake", "log"]);
// Estado del dock: se declara arriba porque renderAll() (definido abajo) lo consulta
// para recalcular el alto disponible del panel expandido.
let dockOpen = false;
let activeTabName = "pipeline";

// Persistencia defensiva: sin localStorage (modo privado, tests) todo es no-op.
function storeGet(key) {
  try {
    return localStorage.getItem(STORE_PREFIX + key) ?? "";
  } catch {
    return "";
  }
}
function storeSet(key, value) {
  try {
    localStorage.setItem(STORE_PREFIX + key, String(value));
  } catch {
    /* sin almacenamiento */
  }
}

// Números de issue conocidos por el state que ya NO están entre las abiertas de
// GitHub: alimentan la columna Done del tablero (solo si hay lectura reciente).
function closedNumbers(state) {
  if (!lastGithub || !Array.isArray(lastGithub.issues) || !state?.issues) return null;
  const open = new Set(lastGithub.issues.map((i) => Number(i.number)));
  const closed = new Set();
  for (const i of state.issues) {
    const n = Number(i.number);
    if (Number.isFinite(n) && !open.has(n)) closed.add(n);
  }
  return closed;
}

function renderAll() {
  // Escala/robustez: un estado con un campo mal formado (p. ej. `depends_on`
  // escalar) puede hacer fallar una vista. Antes el panel quedaba en blanco sin
  // ningún aviso; ahora se pinta un banner accionable y se conserva el resto.
  // El foco se preserva entre renders (click o tick SSE): sin esto, un usuario
  // de teclado lo perdía en cada actualización.
  const focusKey = focusKeyOf(document.activeElement);
  try {
    renderState(lastState, document, closedNumbers(lastState));
    const mode = document.getElementById("architectureMode");
    if (mode) mode.textContent = lastState?.architecture_required === true ? "Modo dirigido por arquitectura · round " + Number(lastState.round) : "Modo opcional (puede estar habilitado también por el controlador).";
    if (lastArchitecture && (!lastState || lastArchitecture.round !== lastState.round || lastArchitecture.phase !== lastState.phase)) lastArchitecture = null;
    if (renderedArchitecture !== lastArchitecture) {
      renderArchitectureInspection(lastArchitecture, document);
      renderedArchitecture = lastArchitecture;
    }
    clearRenderError();
  } catch (error) {
    showRenderError(error);
  } finally {
    restoreFocusKey(focusKey);
    // El alto disponible del dock depende del layout (drawer de ajustes, pestaña
    // principal oculta, resize): se recalcula tras cada render para que el panel
    // expandido no quede anclado a una medida antigua.
    if (dockOpen) syncDockTop();
  }
}

// Clave estable de un elemento enfocable: `data-focus-key` (preferida) o su id.
function focusKeyOf(el) {
  if (!el || el === document.body) return null;
  const key = el.getAttribute?.("data-focus-key");
  if (key) return { type: "attr", key };
  return el.id ? { type: "id", key: el.id } : null;
}

function restoreFocusKey(marker) {
  if (!marker) return;
  try {
    const el =
      marker.type === "id"
        ? document.getElementById(marker.key)
        : document.querySelector(`[data-focus-key="${marker.key}"]`);
    // Solo se restaura si seguía perdido el foco (no se roba a otra interacción).
    if (el && document.activeElement === document.body) el.focus?.();
  } catch {
    /* el foco es una mejora: nunca debe romper el render */
  }
}

// Banner de error de renderizado (idempotente): usa el elemento estático de
// index.html; si faltara (test/entorno raro) crea uno mínimo. Solo textContent.
function renderErrorHost() {
  let host = document.getElementById("renderError");
  if (!host) {
    host = document.createElement("div");
    host.id = "renderError";
    host.className = "render-error";
    host.setAttribute("role", "alert");
    document.body.appendChild(host);
  }
  return host;
}

function showRenderError(error) {
  const host = renderErrorHost();
  host.hidden = false;
  host.textContent =
    `No se pudo pintar el panel: ${error?.message || error}. ` +
    "El estado puede tener un campo mal formado; ejecuta «sf migrate <repo> --dry» para ver el plan " +
    "o revisa .software-factory/state.json.";
}

function clearRenderError() {
  const host = document.getElementById("renderError");
  if (host) {
    host.hidden = true;
    host.textContent = "";
  }
}

function relTime(ts) {
  const s = Math.floor((Date.now() - ts) / 1000);
  if (s < 45) return "ahora";
  if (s < 90) return "hace 1 min";
  if (s < 5400) return `hace ${Math.round(s / 60)} min`;
  if (s < 86400) return `hace ${Math.round(s / 3600)} h`;
  return new Date(ts).toLocaleDateString();
}

function refreshLogTimes(element) {
  for (const line of element.children) {
    if (line._ts && line.children?.[0]) line.children[0].textContent = relTime(line._ts);
  }
}

function log(message) {
  const element = document.getElementById("log");
  // Auto-scroll solo si el usuario estaba en el fondo: subir a releer no debe rebotarte abajo.
  const atBottom = element.scrollHeight - element.scrollTop - (element.clientHeight ?? 0) <= 40;
  const row = document.createElement("div");
  row.className = "line" + (/^⚠|^error/.test(message) ? " err" : /^✔/.test(message) ? " ok" : "");
  const ts = document.createElement("span");
  ts.className = "ts";
  ts.textContent = "ahora";
  const body = document.createElement("span");
  body.className = "msg";
  body.textContent = message;
  row._ts = Date.now();
  row.appendChild(ts);
  row.appendChild(body);
  element.appendChild(row);
  while (element.children.length > LOG_CAP) element.removeChild(element.firstChild);
  refreshLogTimes(element);
  if (atBottom) element.scrollTop = element.scrollHeight;
}

// Banner de error inline: la página ya está abierta, el registro no es el canal de corrección.
// Se autocierra a los 8 s (salvo problemas de token, que requieren acción del usuario) y
// siempre lleva botón ✕: el setter de textContent borra los hijos, así que se re-acopla.
let errorClose = null;
function showError(message) {
  const el = document.getElementById("actionError");
  el.textContent = message;
  if (!errorClose) {
    errorClose = document.createElement("button");
    errorClose.className = "errclose";
    errorClose.title = "Cerrar aviso";
    errorClose.textContent = "✕";
    errorClose.onclick = () => clearError();
  }
  el.appendChild(errorClose);
  el.hidden = false;
  if (!/csrf|token/.test(message)) {
    const timer = setTimeout(clearError, 8000);
    timer.unref?.(); // no mantiene vivo el proceso en tests Node
  }
}

function clearError() {
  document.getElementById("actionError").hidden = true;
}

// Toast de éxito efímero: feedback rápido sin interrumpir (el banner sigue siendo
// el canal de corrección para errores). Se autocierra a los 6 s y lleva botón ✕.
function toast(message, kind = "ok") {
  const host = document.getElementById("toasts");
  if (!host?.appendChild) return;
  const el = document.createElement("div");
  el.className = `toast ${kind}`;
  el.textContent = message;
  const close = document.createElement("button");
  close.className = "toast-close";
  close.title = "Cerrar aviso";
  close.textContent = "✕";
  close.onclick = () => el.remove?.();
  el.appendChild(close);
  host.appendChild(el);
  const timer = setTimeout(() => el.remove?.(), 6000);
  timer.unref?.();
}

function setStartCard(collapsed) {
  document.getElementById("startCard").hidden = collapsed;
  const toggle = document.getElementById("configToggle");
  toggle.textContent = collapsed ? "Ajustes" : "Ocultar ajustes";
  toggle.ariaExpanded = String(!collapsed);
  storeSet("startCard", collapsed ? "1" : "0");
  // El drawer empuja la fila de pestañas: el dock anclado debe recalcular su alto.
  syncDockTop();
}

function roundsOrDefault(raw) {
  const parsed = Number(raw);
  if (raw === "" || !Number.isFinite(parsed)) return 3;
  return Math.min(10, Math.max(1, Math.round(parsed)));
}

function parseRounds(raw) {
  const parsed = Number(raw);
  if (raw === "" || !Number.isFinite(parsed)) return 3;
  const fixed = Math.min(10, Math.max(1, Math.round(parsed)));
  if (fixed !== parsed) {
    log(`⚠ rounds fuera de rango (${raw}): se usa ${fixed}. Válido: 1 a 10.`);
  }
  return fixed;
}

function updatePreFlight() {
  const el = document.getElementById("preFlight");
  // Sin ?repo= el servidor resuelve la carpeta (cwd de la sesión o --repo) y la
  // devuelve en state.repo_path. Antes el aviso seguía pidiendo una carpeta ya
  // asignada; ahora refleja la ruta realmente en uso.
  if (!repo && !serverRepoPath) {
    el.textContent = "Asigna la carpeta del workspace para habilitar el arranque de la fábrica.";
    return;
  }
  const ghrepo = document.getElementById("ghrepo").value.trim();
  const rounds = roundsOrDefault(document.getElementById("rounds").value.trim());
  el.textContent = `Al arrancar se crearán issues y PRs en ${ghrepo || "el repo configurado"}, hasta ${rounds} rounds. Puedes pausar en cualquier momento.`;
}

// El token se obtiene de /token (mismo origen); no va incrustado en el HTML.
// Si /token falla (server caído) el panel sigue cargando y lo muestra en el log.
let actionToken = "";

// #392: el runner regenera el actionToken en cada arranque (runner/lib/http.mjs), así
// que el token pedido en el boot del canvas queda obsoleto tras un reinicio: /state y
// las rutas autenticadas responden 401 y el canvas quedaba mudo hasta recargar a mano.
// Ante 401 se vuelve a pedir /token y se reintenta una sola vez (misma política
// acotada que el reconnect de /events de #381: un reintento, sin bucles).
async function refreshActionToken() {
  actionToken = (await (await fetch("/token")).json()).token || "";
  return actionToken;
}

async function authFetch(url, opts = {}, retried = false) {
  const response = await fetch(url, {
    ...opts,
    headers: { ...(opts.headers || {}), "x-sf-token": actionToken },
  });
  if (response.status === 401 && !retried) {
    log("token obsoleto (¿runner reiniciado?): pidiendo uno nuevo…");
    try {
      await refreshActionToken();
    } catch {
      return response; // server caído: el llamador gestiona el error como siempre
    }
    return authFetch(url, opts, true);
  }
  return response;
}

try {
  await refreshActionToken();
} catch (error) {
  log(`error: ${error.message}`);
}

async function action(actionName, input = {}, btn) {
  if (btn) {
    btn.disabled = true;
    btn.classList?.add("busy"); // spinner CSS en .btn.busy (respeta prefers-reduced-motion)
  }
  clearError();
  try {
    const response = await authFetch(routeWithRepo("/action", repo), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ actionName, input }),
    });
    const result = await response.json();
    if (result.error) {
      log(`⚠ ${result.error}${result.message ? `: ${result.message}` : ""}`);
      showError(
        `«${actionName}» falló: ${result.error}. Corrige la configuración e inténtalo de nuevo.`,
      );
    } else {
      log(`✔ ${result.status || JSON.stringify(result).slice(0, 120)}`);
      toast(`✔ ${result.status || "hecho"}`);
      if (result.needs_force)
        log(
          `el repo ya tiene estado: marca «Forzar reinicio» y vuelve a pulsar Init solo si quieres perder el progreso`,
        );
      if (actionName === "play" || actionName === "init") setStartCard(true);
    }
    return result;
  } catch (error) {
    log(`error: ${error.message}`);
    showError(
      `El runner no respondió: ${error.message}. Revisa que la extensión sigue activa e inténtalo de nuevo.`,
    );
    return null;
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.classList?.remove("busy");
    }
  }
}

function applyConfig() {
  const ghrepo = document.getElementById("ghrepo").value.trim();
  if (ghrepo && !/^[\w.-]+\/[\w.-]+$/.test(ghrepo)) {
    log("⚠ owner/repo no válido: usa el formato owner/name (ej. svg153/mi-repo)");
    showError("El repositorio debe tener el formato owner/name (ej. svg153/mi-repo).");
    return undefined;
  }
  clearError();
  persistConfig();
  return action(
    "init",
    createInitPayload({
      repo: ghrepo,
      project: document.getElementById("project").value,
      projectOwner: document.getElementById("projectOwner").value,
      rounds: parseRounds(document.getElementById("rounds").value.trim()),
      force: document.getElementById("forceInit")?.checked,
    }),
    document.getElementById("initBtn"),
  );
}

document.getElementById("play").onclick = () => action("play", {}, document.getElementById("play"));
document.getElementById("pause").onclick = () =>
  action("pause", {}, document.getElementById("pause"));
document.getElementById("initBtn").onclick = applyConfig;
document.getElementById("configToggle").onclick = () =>
  setStartCard(!document.getElementById("startCard").hidden);
document.getElementById("drawerClose").onclick = () => setStartCard(true);
document.getElementById("detectBtn").onclick = () => autofill();
document.getElementById("ghBtn").onclick = () => refreshGithub();
document.getElementById("importBtn").onclick = () => importExisting();
// #414: carga local del artefacto de evidencia Projections (panel reviewer-first).
// El JSON se valida en ui.mjs; el HTML interactivo solo se enlaza externamente.
{
  const evidenceLoad = document.getElementById("evidenceLoad");
  const evidenceFile = document.getElementById("evidenceFile");
  if (evidenceLoad && evidenceFile) {
    evidenceLoad.onclick = () => evidenceFile.click();
    evidenceFile.onchange = async () => {
      const file = evidenceFile.files && evidenceFile.files[0];
      if (!file) return;
      const result = renderEvidenceArtifact(await file.text());
      if (result.ok) toast("Artefacto de evidencia validado: PR #" + (result.artifact.reviews[0]?.pr ?? "?"));
      else showError("Artefacto de evidencia no válido: " + result.error);
      evidenceFile.value = "";
    };
  }
}
document.getElementById("createBoardBtn").onclick = async () => {
  const result = await action("create_project");
  if (result && !result.error) {
    log(
      result.created
        ? `board creado: Project #${result.project_id}${result.url ? ` — ${result.url}` : ""}${(result.failures || []).length ? ` (avisos: ${result.failures.join("; ")})` : ""}`
        : `ya había board vinculado: #${result.project_id}`,
    );
    await loadRepo().catch(() => {}); // refresca state (project_id nuevo) sin perder SSE
  }
};
document.getElementById("syncBoardBtn").onclick = async () => {
  const result = await action("sync_project");
  if (result && !result.error)
    log(
      `sync board: ${result.updated} item(s) actualizados${result.failures ? `, ${result.failures} fallo(s)` : ""}`,
    );
};

// Pestañas: vistas principales (Pipeline/Ideas) + paneles del dock plegable.
const tabButtons = [...(document.getElementById("tabs")?.children || [])];
const dockButtons = [...(document.getElementById("docktabs")?.children || [])];

// El dock es un panel flotante anclado arriba por debajo de la fila de pestañas, así
// que su alto disponible depende del layout real y no de un valor fijo.
function syncDockTop() {
  const row = document.querySelector(".tabrow");
  const dock = document.getElementById("dock");
  if (!row || !dock?.style?.setProperty) return;
  const top = (row.offsetTop || 0) + (row.offsetHeight || 0) + 8;
  dock.style.setProperty("--dock-top", `${top}px`);
}

function setDock(open) {
  dockOpen = open;
  const dock = document.getElementById("dock");
  if (dock?.classList) {
    dock.classList.toggle("closed", !open);
    // Escala/UX: solo hay panel si la pestaña activa es del dock. Sin esto, abrir el
    // dock estando en «Centro» dejaba una caja vacía flotando sobre el contenido.
    const panel = open && DOCK_TABS.has(activeTabName);
    dock.classList.toggle("panel-open", panel);
    // Con una pestaña del dock activa la zona principal queda vacía: el panel ocupa
    // ese alto (antes se perdían ~380px y el contenido se limitaba a 60vh).
    dock.classList.toggle("expanded", panel);
  }
  if (dock?.style?.setProperty && open) syncDockTop();
  document.getElementById("dockToggle")?.setAttribute?.("aria-expanded", String(open));
}

document.getElementById("dockToggle").onclick = () => {
  // En una vista principal el dock no tiene panel propio: abrirlo cambia a su última
  // pestaña en vez de mostrar un hueco.
  if (!DOCK_TABS.has(activeTabName)) return selectTab(storeGet("docktab") || "order");
  setDock(!dockOpen);
};

if (typeof window !== "undefined" && window.addEventListener)
  window.addEventListener("resize", () => {
    if (dockOpen) syncDockTop();
  });

// #179: el árbol de épicas comparte panel con el DAG; el botón lo muestra/oculta.
{
  const treeToggle = document.getElementById("graphTreeToggle");
  const tree = document.getElementById("treeView");
  if (treeToggle && tree) {
    treeToggle.onclick = () => {
      const open = tree.hidden === true;
      tree.hidden = !open;
      treeToggle.setAttribute("aria-pressed", String(open));
    };
  }
}

function selectTab(name, { user = true } = {}) {
  activeTabName = name;
  for (const btn of [...tabButtons, ...dockButtons]) {
    const active = btn.dataset.tab === name;
    btn.classList.toggle("active", active);
    // Patrón ARIA Tabs: estado de selección + roving tabindex (solo la activa es
    // tabulable). Las llamadas son opcionales para no romper el DOM mínimo de tests.
    btn.setAttribute?.("aria-selected", String(active));
    btn.tabIndex = active ? 0 : -1;
  }
  for (const id of TAB_NAMES) {
    const section = document.getElementById(`tab-${id}`);
    if (section) section.hidden = id !== name;
  }
  const inDock = DOCK_TABS.has(name);
  // Sin pestaña principal activa el <main> quedaría vacío reservando su flex:1.
  const views = document.getElementById("views");
  if (views) views.hidden = inDock;
  if (inDock) {
    if (user) storeSet("docktab", name);
    setDock(true);
  } else setDock(dockOpen);
  if (user) {
    storeSet("tab", name);
    try {
      location.hash = `tab=${name}`;
    } catch {
      /* entorno sin hash */
    }
  }
}
for (const btn of [...tabButtons, ...dockButtons])
  btn.addEventListener("click", () => selectTab(btn.dataset.tab));

// ARIA Tabs (APG): ←/→ mueven y activan, Home/End van a los extremos. Sin esto el
// tabset solo era navegable con los atajos 1–5, que no se anuncian.
function wireTablistKeys(host) {
  if (!host?.addEventListener || typeof host.querySelectorAll !== "function") return;
  host.addEventListener("keydown", (event) => {
    const buttons = [...host.querySelectorAll('[role="tab"]')].filter((b) => !b.disabled);
    const index = buttons.indexOf(event.target);
    if (index < 0) return;
    let next = null;
    if (event.key === "Home") next = buttons[0];
    else if (event.key === "End") next = buttons[buttons.length - 1];
    else if (event.key === "ArrowRight") next = buttons[(index + 1) % buttons.length];
    else if (event.key === "ArrowLeft")
      next = buttons[(index - 1 + buttons.length) % buttons.length];
    if (!next) return;
    event.preventDefault?.();
    next.focus?.();
    selectTab(next.dataset.tab);
  });
}
wireTablistKeys(document.getElementById("tabs"));
wireTablistKeys(document.getElementById("docktabs"));

// Filtro compartido Tablero/Grafo/Orden: ui.mjs lee #tabFilter al renderizar.
document.getElementById("tabFilter").oninput = () => renderAll();

// Vaciar el feed sin recargar el panel.
document.getElementById("clearLogBtn").onclick = () => {
  document.getElementById("log").replaceChildren();
};

// #90: ver el estado real del repo en GitHub (issues/PRs abiertos) y poder continuar
// trabajo existente en lugar de empezar siempre de cero.
async function refreshGithub() {
  const result = await action("github_status");
  if (!result || result.error) return result;
  renderGithub(result);
  lastGithub = result;
  renderAll();
  log(
    `github${result.slug ? ` (${result.slug})` : ""}: ${result.issues?.length ?? 0} issues abiertas, ${result.pulls?.length ?? 0} PRs${result.note ? ` — ${result.note}` : ""}`,
  );
  return result;
}

// Vincula las issues abiertas al run: la fase issues no las duplicará al crear.
// Conserva la estructura del repo (épicas/sub-issues) y, si el run no tiene Project
// pero el repo ya tiene uno vinculado, lo adopta para continuar donde lo dejó.
async function importExisting() {
  const result = await action("import_issues");
  if (!result || result.error) return result;
  const parts = [`vinculadas ${result.imported} de ${result.open} issues abiertas`];
  if (result.epics) parts.push(`${result.epics} épicas`);
  if (result.linked) parts.push(`${result.linked} bajo épica`);
  log(`${parts.join(", ")} (no se duplicarán al crear)`);
  if (result.project?.adopted)
    log(`Project adoptado: #${result.project.adopted.number} «${result.project.adopted.title}»`);
  else if (result.project?.available?.length)
    log(
      `varios Projects vinculados al repo: ${result.project.available
        .map((p) => `#${p.number} ${p.title}`)
        .join(", ")} — escribe el nº que quieras usar en Init`,
    );
  return result;
}

// #82/#83: rellena owner/repo desde el remote origin y el Project vinculado al repo.
async function autofill() {
  const result = await action("autofill");
  if (!result || result.error) return result;
  if (result.github_repo) {
    document.getElementById("ghrepo").value = result.github_repo;
    log(`owner/repo detectado: ${result.github_repo}`);
  } else {
    log(`owner/repo: ${result.note || "sin detectar"} — escríbelo a mano si hace falta`);
  }
  const projects = result.projects || [];
  if (projects.length === 1) {
    document.getElementById("project").value = String(projects[0].number);
    document.getElementById("projectOwner").value = projects[0].owner || "";
    log(`Project detectado: #${projects[0].number} «${projects[0].title}»`);
  } else if (projects.length > 1) {
    log(
      `varios Projects: ${projects.map((p) => `#${p.number} ${p.title}`).join(", ")} — escribe el nº que quieras usar`,
    );
  } else if (result.github_repo) {
    log(
      result.note
        ? `Project sin detectar: ${result.note}`
        : "el repo no tiene ningún Project vinculado; deja el campo vacío",
    );
  }
  return result;
}

document.getElementById("ideaBtn").onclick = async () => {
  const input = document.getElementById("ideaText");
  const idea = input.value.trim();
  if (!idea) {
    log("⚠ escribe una idea antes de pulsar Añadir idea");
    return;
  }
  const result = await action("add_idea", { idea });
  if (result && !result.error) input.value = "";
};

document.getElementById("intakeBtn").onclick = () => action("run_intake");
// #347: "Copiar continuación" — manifiesto determinista listo para pegar como
// bootstrap de una sesión nueva tras un handoff (solo lectura, sin mutar estado).
document.getElementById("resumeBtn").onclick = async () => {
  const result = await action("resume");
  const text = result?.text;
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    log("Manifiesto de continuación copiado al portapapeles: pégalo como bootstrap del /goal de la sesión que retome el repo.");
  } catch {
    // Portapapeles bloqueado (permisos/contexto no seguro): muestra el manifiesto en el log.
    log(text);
  }
};
document.getElementById("architectureInspect").onclick = async () => {
  const requested = repo;
  const seq = loadSeq;
  const result = await action("architecture_inspect", {}, document.getElementById("architectureInspect"));
  if (requested !== repo || seq !== loadSeq || result?.error) return;
  lastArchitecture = result?.inspection || null;
  renderAll();
};

function showRepoPath(text) {
  const repoPathEl = document.getElementById("repopath");
  if (!repoPathEl) return;
  // #122: sin ?repo= el servidor resuelve el repo por defecto (cwd de la sesión).
  // Priorizamos state.repo_path (la carpeta de state.json); si aún no hay state,
  // el fallback `missing` devuelve la ruta resuelta en state.repo; si todo falla,
  // el parámetro repo de la URL (que puede venir vacío).
  repoPathEl.textContent = text
    ? `Carpeta local: ${text}`
    : "Sin carpeta asignada: escribe la ruta de tu workspace git en «Arrancar la fábrica» y pulsa «Usar carpeta».";
}

// #381: EventSource no puede enviar cabeceras, así que el token de instancia ya no viaja en
// la query string de /events: se pide un ticket de corta vida a POST /events-ticket
// (autenticado con x-sf-token, como el resto de rutas de estado) y se pasa en ?ticket=.
async function fetchEventTicket() {
  const res = await authFetch("/events-ticket", { method: "POST" });
  if (!res.ok) throw new Error("no se pudo emitir el ticket de eventos");
  const data = await res.json();
  if (!data || typeof data.ticket !== "string") throw new Error("ticket de eventos inválido");
  return data.ticket;
}

// #381: si el ticket expira, EventSource queda en CLOSED y no reintenta solo: relanza
// loadRepo (que pide un ticket nuevo). Errores transitorios los gestiona EventSource.
let sseReconnectTimer = null;
function scheduleSseReconnect() {
  if (sseReconnectTimer) return;
  sseReconnectTimer = setTimeout(async () => {
    sseReconnectTimer = null;
    try {
      await loadRepo();
      if (!events) scheduleSseReconnect();
    } catch {
      scheduleSseReconnect();
    }
  }, 3000);
}

async function loadRepo() {
  const seq = ++loadSeq;
  lastArchitecture = null;
  if (events) events.close?.();
  events = null;
  const state = await (await authFetch(routeWithRepo("/state", repo))).json();
  if (seq !== loadSeq) return null;
  if (state.error) throw new Error(state.error);
  serverRepoPath = state.repo_path || state.repo || "";
  showRepoPath(state.repo_path || state.repo || repo);
  updatePreFlight();
  const current = state.status === "missing" ? null : state;
  lastState = current;
  renderAll();
  if (current) setStartCard(true);
  let ticket = null;
  try {
    ticket = await fetchEventTicket();
  } catch {
    log("no se pudo emitir el ticket de eventos; se reintentará");
  }
  // #381: pedir el ticket es un punto de interleaving: si otra loadRepo comenzó
  // mientras tanto, esta invocación queda obsoleta y no debe crear el EventSource
  // (evita conexiones SSE huérfanas que puenten estado de otra repo).
  if (seq !== loadSeq) return null;
  if (ticket) {
    events = new EventSource(
      `${routeWithRepo("/events", repo)}${repo ? "&" : "?"}ticket=${encodeURIComponent(ticket)}`,
    );
    events.onmessage = (event) => {
      if (sseDown) {
        sseDown = false;
        log("conexión SSE recuperada");
      }
      lastState = JSON.parse(event.data);
      renderAll();
    };
    events.onerror = () => {
      sseDown = true;
      log("conexión SSE perdida, reintentando…");
      const statusEl = document.getElementById("status");
      statusEl.textContent = "desconectado";
      statusEl.className = "status off";
      document.getElementById("live").className = "live off";
      // 2 === CLOSED: ticket expirado o servidor ya no reintenta; pedir uno nuevo.
      if (events?.readyState === 2) scheduleSseReconnect();
    };
  } else {
    scheduleSseReconnect();
  }
}

async function applyRepoPath() {
  const value = document.getElementById("repoInput").value.trim();
  if (!value) {
    log("escribe primero la ruta absoluta del repo");
    return;
  }
  const seq = ++repoSeq;
  const prev = repo;
  // #130: al cambiar de repo se descarta la última lectura de GitHub. closedNumbers
  // cruza las issues del state con las abiertas de lastGithub; si conservamos la del
  // repo anterior, las issues cerradas viejas se pintan en Done dentro del repo nuevo.
  if (value !== prev) lastGithub = null;
  repo = value;
  try {
    await loadRepo();
    if (seq !== repoSeq) return;
    log(`repo asignado: ${value}`);
    await autofillOnSet();
    clearError();
    updatePreFlight();
  } catch (error) {
    if (seq !== repoSeq) return;
    repo = prev;
    log(`error: ${error.message}`);
    showError(
      `No se pudo usar la carpeta «${value}»: ${error.message}. Verifica la ruta e inténtalo de nuevo.`,
    );
  }
}

// Al asignar un repo, rellenar owner/repo (y Project) salvo que el usuario haya
// editado el campo a mano: solo sobrescribimos vacío o nuestro propio valor previo.
let autoFilledRepo = "";
async function autofillOnSet() {
  const gh = document.getElementById("ghrepo");
  if (gh.value && gh.value !== autoFilledRepo) return;
  const result = await autofill();
  if (result && result.github_repo) autoFilledRepo = result.github_repo;
}

// Persistencia de la configuración: se restaura al abrir el panel (campos vacíos).
const CONFIG_IDS = ["repoInput", "ghrepo", "project", "projectOwner", "rounds"];
function persistConfig() {
  for (const id of CONFIG_IDS) storeSet(id, document.getElementById(id).value);
}
function restoreConfig() {
  for (const id of CONFIG_IDS) {
    const el = document.getElementById(id);
    const saved = storeGet(id);
    if (saved && !el.value) el.value = saved;
  }
}

document.getElementById("setRepo").onclick = applyRepoPath;
document.getElementById("repoInput").onkeydown = (event) => {
  if (event.key === "Enter") return applyRepoPath();
  return undefined;
};
for (const id of ["ghrepo", "project", "projectOwner", "rounds"]) {
  const el = document.getElementById(id);
  el.oninput = () => {
    updatePreFlight();
    persistConfig();
  };
  el.onkeydown = (event) => {
    if (event.key === "Enter") return applyConfig();
    return undefined;
  };
}
document.getElementById("repoInput").oninput = persistConfig;

// Atajos de teclado globales: 1 Pipeline, 5 Ideas, 2-4 paneles del dock (abren el dock),
// G abre/cierra el dock, Ctrl+Enter acciona, Esc cierra ajustes.
const TAB_KEYS = { 1: "pipeline", 2: "board", 3: "graph", 4: "order", 5: "ideas" };
document.addEventListener?.("keydown", (event) => {
  const tag = String(event.target?.tagName || "").toLowerCase();
  const inField = tag === "input" || tag === "textarea" || tag === "select";
  if (event.ctrlKey && event.key === "Enter") {
    if (repo) action("play", {}, document.getElementById("play"));
    else applyConfig();
    return;
  }
  if (event.key === "Escape") {
    if (!document.getElementById("startCard").hidden) setStartCard(true);
    return;
  }
  if (inField || event.ctrlKey || event.metaKey || event.altKey) return;
  if (event.key === "g" || event.key === "G") {
    setDock(!dockOpen);
    return;
  }
  const name = TAB_KEYS[event.key];
  if (name) selectTab(name);
});

// Los tiempos relativos del log se refrescan solos (timer no bloquea el cierre en Node).
const tsTimer = setInterval(() => refreshLogTimes(document.getElementById("log")), 30000);
tsTimer.unref?.();

restoreConfig();
{
  const hashTab = /tab=(\w+)/.exec(location.hash || "")?.[1];
  const wanted = hashTab || storeGet("tab");
  // #179: el grafo es el espacio de trabajo primario del dock; el landing sigue
  // siendo «Centro» (los flujos de arranque/idea/intake viven ahí).
  selectTab(TAB_NAMES.includes(wanted) ? wanted : "pipeline", { user: false });
}
try {
  await loadRepo();
} catch (error) {
  log(`error: ${error.message}`);
  showError(
    `El panel no pudo leer el estado actual: ${error.message}. Asigna la carpeta en «Arrancar la fábrica» para reintentar.`,
  );
}
updatePreFlight();
if (!repo) {
  // Ruta guardada en otra sesión: se aplica sola para no volver a escribirla.
  if (document.getElementById("repoInput").value.trim()) await applyRepoPath();
} else if (!lastState && storeGet("startCard") === "1") {
  setStartCard(true);
}
