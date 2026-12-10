import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createServer } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { deriveBoard, graphLayout, mergeOrder } from "./graph.mjs";

// Token aleatorio por instancia. GET / ya no lo incrusta: la UI lo pide a /token (mismo origen,
// tras validar Host/Origin) y lo envía en `x-sf-token` en /state, /events y POST.
export const ACTION_TOKEN_HEADER = "x-sf-token";
const LOOPBACK_HOSTS = ["127.0.0.1", "localhost", "[::1]"];

export function hostnameOf(hostHeader) {
  if (typeof hostHeader !== "string" || !hostHeader) return null;
  const m = hostHeader.toLowerCase().match(/^(\[[0-9a-f:]+\]|[a-z0-9.-]+)(?::(\d{1,5}))?$/);
  return m ? m[1] : null;
}

export const MAX_BODY_BYTES = 64 * 1024;

class HttpError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

async function readJsonBody(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, "sf_body_demasiado_grande");
    chunks.push(chunk);
  }
  const data = Buffer.concat(chunks).toString("utf8");
  try {
    return data ? JSON.parse(data) : {};
  } catch {
    throw new HttpError(400, "sf_json_invalido");
  }
}

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
};

// #188: CSP con nonce por request en script-src (ya no 'unsafe-inline').
// style-src conserva 'unsafe-inline' JUSTIFICADO por escrito: index.html usa
// atributos inline style="" (2 ocurrencias); moverlos a styles.css es trabajo
// de una issue aparte. frame-ancestors restringido a 'self' (antes *): el
// canvas no debe poder incrustarse en otros orígenes.
// #375: fuentes self-hosted — fuera fonts.googleapis.com/fonts.gstatic.com;
// font-src queda 'self' (fonts.css + assets/fonts/*.woff2 servidos por el runner).
// El canvas ya no hace ninguna petición a la red externa.
const buildCsp = (nonce) =>
  `default-src 'self'; script-src 'self' 'nonce-${nonce}'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'self'`;

// #188: asigna el nonce del request a los scripts inline (sin src). Los
// externos (src=...) quedan cubiertos por 'self'; los que ya traen nonce
// explícito no se tocan. La regex tolera '>' dentro de valores entrecomillados
// y no toca <script/> autocerrados; el salto por atributo ancla el nombre real
// (data-src=... NO cuenta como src=).
const nonceInlineScripts = (html, nonce) =>
  html.replace(/<script\b((?:"[^"]*"|'[^']*'|[^>'"])*)>/gi, (m, attrs) =>
    attrs.trimEnd().endsWith("/") || /(?:^|\s)(?:src|nonce)\s*=/i.test(attrs)
      ? m
      : `<script${attrs} nonce="${nonce}">`,
  );

export function createFactoryServer({
  extensionDir,
  defaultRepo,
  resolveRepo = (requested) => {
    if (requested) throw new HttpError(400, "sf_repo_no_permitido");
    return defaultRepo();
  },
  readState,
  ensureWatch,
  applyAction,
  subscribe,
  allowHosts = [],
}) {
  const allowed = new Set([...LOOPBACK_HOSTS, ...allowHosts.map((h) => h.toLowerCase())]);
  // Host sin puerto (proxy/port-forward que reescribe cabeceras): el control real es la
  // allowlist de hostname, asi que el puerto solo se exige cuando el cliente lo envia.
  const hostAllowed = (hostHeader, port) => {
    const m = typeof hostHeader === "string" ? hostHeader.match(/:(\d{1,5})$/) : null;
    return allowed.has(hostnameOf(hostHeader)) && (m === null || Number(m[1]) === port);
  };
  const originAllowed = (origin, port) => {
    try {
      const u = new URL(origin);
      // Mismo criterio que hostAllowed: Origin sin puerto (default :80 tras proxy) vale por hostname.
      return (
        u.protocol === "http:" &&
        allowed.has(u.hostname.toLowerCase()) &&
        (u.port === "" || Number(u.port) === port)
      );
    } catch {
      return false;
    }
  };
  const deny = (res, status, error) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error }));
  };
  const actionToken = randomBytes(24).toString("hex");
  const tokenOk = (header) => {
    if (typeof header !== "string" || header.length !== actionToken.length) return false;
    return timingSafeEqual(Buffer.from(header, "utf8"), Buffer.from(actionToken, "utf8"));
  };
  const server = createServer(async (req, res) => {
    // #188: nonce por request, distinto en cada respuesta HTML.
    const cspNonce = randomBytes(16).toString("base64");
    const writeHead = res.writeHead.bind(res);
    res.writeHead = (status, ...rest) => {
      for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
      res.setHeader("Content-Security-Policy", buildCsp(cspNonce));
      return writeHead(status, ...rest);
    };
    try {
      const serverPort = req.socket.localPort;
      if (!hostAllowed(req.headers.host, serverPort)) return deny(res, 403, "sf_host_no_permitido");
      if (req.headers.origin && !originAllowed(req.headers.origin, serverPort))
        return deny(res, 403, "sf_origen_no_permitido");
      const requestUrl = new URL(req.url, "http://127.0.0.1");
      const path = requestUrl.pathname;
      let repoDir;
      // R3 (#105): /board, /graph y /order derivan del mismo estado que /state y
      // exigen el mismo token (son GET de lectura, mismo privilegio que /state).
      const statePaths = new Set(["/state", "/events", "/action", "/board", "/graph", "/order"]);
      if (statePaths.has(path)) {
        try {
          repoDir = resolveRepo(requestUrl.searchParams.get("repo") || "");
        } catch {
          throw new HttpError(400, "sf_repo_no_permitido");
        }
      }

      if (req.method === "GET" && path === "/") {
        const html = await readFile(join(extensionDir, "index.html"), "utf8");
        // #188: scripts inline reciben el nonce del request; los externos van con 'self'.
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(nonceInlineScripts(html, cspNonce));
        return;
      }
      if (req.method === "GET" && path === "/token") {
        const fetchSite = req.headers["sec-fetch-site"];
        const ua = String(req.headers["user-agent"] || "");
        const looksLikeBrowser = /Mozilla\/5\.0/.test(ua) && /(Chrome|Safari|Firefox)\//.test(ua);
        // Defensa en profundidad: un navegador real envia Sec-Fetch-Site; si falta y parece
        // navegador, solo se acepta con Origin valido (validado arriba). Contrato: clientes
        // sin Sec-Fetch-Site (webviews antiguos, proxies que recortan cabeceras) deben enviar
        // Origin valido o no parecer navegador; la UA es falsificable, esto no es la frontera.
        if (fetchSite === "cross-site") return deny(res, 403, "sf_origen_no_permitido");
        if (!fetchSite && looksLikeBrowser && !req.headers.origin)
          return deny(res, 403, "sf_origen_no_permitido");
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        res.end(JSON.stringify({ token: actionToken }));
        return;
      }
      const needsToken = statePaths.has(path);
      if (needsToken) {
        // /events lo consume EventSource, que no puede enviar cabeceras: acepta ?token=.
        // Riesgo aceptado: solo localhost, Host/Origin validados y el token puede quedar en historial/logs locales.
        const supplied =
          req.headers[ACTION_TOKEN_HEADER] ??
          (path === "/events" ? requestUrl.searchParams.get("token") : undefined);
        if (!tokenOk(supplied))
          return deny(res, path === "/action" ? 403 : 401, "sf_csrf_token_invalido");
      }
      if (req.method === "GET" && (path === "/ui.mjs" || path === "/app.mjs")) {
        res.writeHead(200, {
          "Content-Type": "text/javascript; charset=utf-8",
          // Mismo criterio que graph.mjs/views.mjs/styles.css: la UI cambia con
          // cada versión y el navegador no debe quedarse con un ui.mjs cacheado.
          "Cache-Control": "no-store",
        });
        res.end(await readFile(join(extensionDir, path.slice(1))));
        return;
      }
      // R3 (#105): la UI (ui.mjs) importa runner/lib/graph.mjs como módulo puro.
      // Ruta fija (sin interpolación de user input): mismo criterio que /ui.mjs.
      if (req.method === "GET" && path === "/runner/lib/graph.mjs") {
        res.writeHead(200, {
          "Content-Type": "text/javascript; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end(await readFile(join(extensionDir, "runner", "lib", "graph.mjs"), "utf8"));
        return;
      }
      // #169: graph.mjs importa sub-issues.mjs (isContainerType) como módulo puro. Se
      // sirve con la misma ruta fija y criterio de mínimo privilegio que graph.mjs.
      if (req.method === "GET" && path === "/runner/lib/sub-issues.mjs") {
        res.writeHead(200, {
          "Content-Type": "text/javascript; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end(await readFile(join(extensionDir, "runner", "lib", "sub-issues.mjs"), "utf8"));
        return;
      }
      // #179: ui.mjs importa views.mjs (árbol, camino crítico, próxima acción).
      // Misma ruta fija y mínimo privilegio; views.mjs importa graph.mjs, ya servido.
      if (req.method === "GET" && path === "/runner/lib/views.mjs") {
        res.writeHead(200, {
          "Content-Type": "text/javascript; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end(await readFile(join(extensionDir, "runner", "lib", "views.mjs"), "utf8"));
        return;
      }
      // #350: ui.mjs importa audit.mjs (ledger/cobertura/convergencia) para no
      // duplicar la derivación en el navegador. Misma ruta fija y criterio.
      if (req.method === "GET" && path === "/runner/lib/audit.mjs") {
        res.writeHead(200, {
          "Content-Type": "text/javascript; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end(await readFile(join(extensionDir, "runner", "lib", "audit.mjs"), "utf8"));
        return;
      }
      // R1: hoja de estilos externa (antes CSS inline en index.html). Solo este archivo:
      // ninguna otra ruta de assets se sirve (mismo criterio de mínimo privilegio que /ui.mjs).
      if (req.method === "GET" && path === "/styles.css") {
        res.writeHead(200, {
          "Content-Type": "text/css; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end(await readFile(join(extensionDir, "styles.css"), "utf8"));
        return;
      }
      // #375: fuentes self-hosted. Hoja @font-face local (sustituye a los <link> de
      // Google Fonts) y binarios woff2 bajo /assets/fonts/. La regex ancla el nombre
      // exacto (sin path traversal, sin subdirectorios, extensión fija) — mismo
      // criterio de mínimo privilegio que las rutas fijas de arriba.
      if (req.method === "GET" && path === "/fonts.css") {
        res.writeHead(200, {
          "Content-Type": "text/css; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end(await readFile(join(extensionDir, "fonts.css"), "utf8"));
        return;
      }
      if (req.method === "GET" && /^\/assets\/fonts\/[a-z0-9-]+\.woff2$/.test(path)) {
        const fontFile = path.slice("/assets/fonts/".length);
        res.writeHead(200, {
          "Content-Type": "font/woff2",
          // Woff2 inmutable por versión del binario: cache largo es seguro.
          "Cache-Control": "public, max-age=31536000, immutable",
        });
        res.end(await readFile(join(extensionDir, "assets", "fonts", fontFile)));
        return;
      }
      if (req.method === "GET" && path === "/state") {
        ensureWatch(repoDir);
        const state = await readState(repoDir);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(state || { status: "missing", repo: repoDir }));
        return;
      }
      // R3 (#105): derivaciones server-side sobre el mismo estado (fuente canónica
      // graph.mjs). GET de lectura: mismo token que /state.
      if (req.method === "GET" && (path === "/board" || path === "/graph" || path === "/order")) {
        ensureWatch(repoDir);
        const state = (await readState(repoDir)) || {};
        let payload;
        if (path === "/board") {
          const closedRaw = requestUrl.searchParams.get("closed") || "";
          const closed = new Set(
            closedRaw
              .split(",")
              .map((s) => Number(s.trim()))
              .filter((n) => Number.isFinite(n)),
          );
          payload = deriveBoard(state, closed.size ? closed : undefined);
        } else if (path === "/graph") {
          payload = graphLayout(state);
        } else {
          payload = mergeOrder(state);
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(payload));
        return;
      }
      if (req.method === "GET" && path === "/events") {
        ensureWatch(repoDir);
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        const state = await readState(repoDir);
        res.write(`data: ${JSON.stringify(state || { status: "missing" })}\n\n`);
        subscribe(repoDir, res, req);
        return;
      }
      if (req.method === "POST" && path === "/action") {
        // Defensa en profundidad (main): un POST cross-site nunca debe actuar, aunque lleve token.
        if (req.headers["sec-fetch-site"] === "cross-site")
          return deny(res, 403, "sf_origen_no_permitido");
        const body = await readJsonBody(req);
        const result = await applyAction(repoDir, body.actionName, body.input || {});
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(result));
        return;
      }
      res.writeHead(404);
      res.end();
    } catch (error) {
      if (!(error instanceof HttpError)) console.error("[software-factory] request failed:", error);
      const status = error instanceof HttpError ? error.status : 400;
      // #88: errores intencionales (HttpError/ActionError) difunden código y mensaje;
      // los errores crudos (p. ej. ENOENT/EACCES de fs) NO exponen ni el código ni el
      // mensaje para no filtrar rutas internas. La marca `ownCode` es explícita: un
      // error de Node con `.code` string (fs) ya no se confunde con uno del canvas.
      const ownCode = !(error instanceof HttpError) && error?.ownCode === true;
      const code = error instanceof HttpError || ownCode ? error.code : "sf_solicitud_fallida";
      if (res.headersSent) {
        res.end();
        return;
      }
      res.writeHead(status, { "Content-Type": "application/json" });
      const message = ownCode ? String(error?.message || "").slice(0, 300) : "";
      res.end(
        JSON.stringify(message && message !== code ? { error: code, message } : { error: code }),
      );
    }
  });
  return server;
}
