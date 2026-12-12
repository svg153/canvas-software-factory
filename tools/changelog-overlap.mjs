#!/usr/bin/env node
// Reporte informativo (issue #383): detecta PRs abiertos que tocan los MISMOS
// anchors de CHANGELOG.md dentro de la región [Unreleased] que el PR actual,
// para avisar del riesgo de conflicto en el mismo hunk antes del merge.
// Origen: #376 documentó la convención de anchors canónicos del CHANGELOG
// (### Added / Changed / Fixed / Security / Tests bajo ## [Unreleased]) pero
// no había detección automática; en el round 7 se verificó que los PRs de las
// issues #358/#371/#372 insertan bullets en el mismo anchor "### Fixed".
//
// Este script NO bloquea nada: lo consume
// .github/workflows/changelog-overlap.yml, que publica (o actualiza) un único
// comentario informativo en el PR mediante un marker de idempotencia.
//
// Las funciones puras (parseBaseSections, changedOldLinesFromPatch,
// unreleasedAnchors, findOverlaps, buildCommentBody) son testeables sin red;
// main() usa la REST API de GitHub con token inyectable para los tests.
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const API = "https://api.github.com";
const MARKER = "<!-- changelog-overlap-report -->";
// Límite defensivo de PRs abiertos analizados por ejecución (evita desbordes
// de llamadas en repos con cientos de PRs; se anota en el log si se trunca).
const MAX_OTHER_PRS = 30;

// Parsea el CHANGELOG base en secciones H2 y subsections H3 con su rango de
// líneas. Devuelve { sections, locate(line) } donde locate da { h2, h3 } para
// una línea del archivo original (h3 = null si la línea no está bajo ningún H3).
export function parseBaseSections(content) {
  const lines = content.split(/\r?\n/);
  const sections = [];
  let currentH2 = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const h2 = line.match(/^##\s+(.*)$/);
    const h3 = line.match(/^###\s+(.*)$/);
    if (h2) {
      currentH2 = { title: h2[1].trim(), startLine: i + 1, h3s: [] };
      sections.push(currentH2);
    } else if (h3 && currentH2) {
      currentH2.h3s.push({ title: h3[1].trim(), startLine: i + 1 });
    }
  }
  function locate(lineNo) {
    let section = null;
    for (const s of sections) {
      if (s.startLine <= lineNo) section = s;
      else break;
    }
    if (!section) return null;
    let h3 = null;
    for (const s of section.h3s) {
      if (s.startLine <= lineNo) h3 = s.title;
      else break;
    }
    return { h2: section.title, h3 };
  }
  return { sections, locate };
}

// Extrae los números de línea del archivo ORIGINAL tocados por un patch
// unificado (GitHub files[].patch): líneas eliminadas en su propia posición y
// líneas añadidas en el punto de inserción (posición old del hunk).
export function changedOldLinesFromPatch(patch) {
  const changed = [];
  let oldLine = 0;
  let inHunk = false;
  for (const line of patch.split(/\r?\n/)) {
    if (line.startsWith("@@")) {
      const m = line.match(/^@@ -(\d+)/);
      oldLine = m ? Number(m[1]) : oldLine + 1;
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith("+")) {
      // Las inserciones se atribuyen a la línea old PRECEDENTE a la posición de
      // inserción (oldLine - 1): una inserción al final de una sección (justo
      // antes del `###` siguiente) debe anclarse a la sección anterior, no al
      // heading de la siguiente (issue #394). Sin línea anterior (inserción
      // antes de la línea 1) no hay sección que anclar.
      if (oldLine >= 2) changed.push(oldLine - 1);
    } else if (line.startsWith("-")) {
      changed.push(oldLine);
      oldLine += 1;
    } else if (line.startsWith("\\")) {
      // "\ No newline at end of file": ignorar
    } else {
      oldLine += 1; // contexto
    }
  }
  return changed;
}

// Devuelve los anchors "### X" del PR (desde su patch de CHANGELOG.md y el
// contenido base del archivo) que caen dentro de una sección ## con
// "Unreleased" en el título, sin duplicados y en orden de aparición.
export function unreleasedAnchors(patch, baseContent) {
  const { locate } = parseBaseSections(baseContent);
  const anchors = [];
  for (const lineNo of changedOldLinesFromPatch(patch)) {
    const loc = locate(lineNo);
    if (!loc || !/unreleased/i.test(loc.h2) || !loc.h3) continue;
    if (!anchors.includes(loc.h3)) anchors.push(loc.h3);
  }
  return anchors;
}

// Intersección: PRs otros (número, título, anchors) que comparten al menos un
// anchor con el PR actual. Orden determinista por número de PR.
export function findOverlaps(currentAnchors, others) {
  const overlaps = [];
  for (const other of others) {
    if (!other || !Array.isArray(other.anchors)) continue;
    const shared = other.anchors.filter((a) => currentAnchors.includes(a));
    if (shared.length) {
      overlaps.push({ number: other.number, title: other.title, sharedAnchors: shared });
    }
  }
  overlaps.sort((a, b) => a.number - b.number);
  return overlaps;
}

// Cuerpo del comentario informativo con marker de idempotencia, o null cuando
// no hay solapamientos (el workflow borra el comentario previo en ese caso).
export function buildCommentBody(repo, prNumber, currentAnchors, overlaps) {
  if (!overlaps || !overlaps.length) return null;
  const lines = [
    MARKER,
    "## ⚠️ Solapamiento de CHANGELOG detectado",
    "",
    `Este PR modifica estos anchors de \`## [Unreleased]\`: **${currentAnchors.join("**, **")}**.`,
    "",
    "Otros PRs abiertos que tocan los mismos anchors (riesgo de conflicto en el merge):",
    "",
  ];
  for (const o of overlaps) {
    lines.push(
      `- #${o.number} — ${o.title} — anchors compartidos: **${o.sharedAnchors.join("**, **")}**`,
    );
  }
  lines.push(
    "",
    "_Reporte automático e informativo (`.github/workflows/changelog-overlap.yml`); no bloquea el merge._",
    "_Convención de anchors: [CHANGELOG.md](https://github.com/" +
      repo +
      "/blob/main/CHANGELOG.md) (issue #376)._",
  );
  return lines.join("\n");
}

// ---------- CLI / main ----------

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--repo") out.repo = argv[i + 1];
    else if (argv[i] === "--pr") out.pr = Number(argv[i + 1]);
    else if (argv[i] === "--dry-run") out.dryRun = true;
  }
  return out;
}

function makeApi(token) {
  return async function api(path, { method = "GET", body } = {}) {
    const res = await fetch(API + path, {
      method,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "User-Agent": "changelog-overlap-report",
        "X-GitHub-Api-Version": "2022-11-28",
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) {
      throw new Error(`GitHub API ${method} ${path} → HTTP ${res.status}`);
    }
    if (res.status === 204) return null;
    return res.json();
  };
}

// Devuelve el patch de CHANGELOG.md de un PR (o null si el PR no lo toca).
async function changelogPatch(api, repo, prNumber) {
  const files = [];
  for (let page = 1; page <= 5; page += 1) {
    const batch = await api(`/repos/${repo}/pulls/${prNumber}/files?per_page=100&page=${page}`);
    files.push(...batch);
    if (batch.length < 100) break;
  }
  const entry = files.find((f) => f.filename === "CHANGELOG.md");
  return entry && entry.patch ? entry : null;
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  const args = { ...parseArgs(argv), ...(deps.args || {}) };
  const repo = args.repo || process.env.GITHUB_REPOSITORY;
  const prNumber = args.pr || Number(process.env.PR_NUMBER);
  const token = deps.token || process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  const api = deps.api || (token ? makeApi(token) : null);
  if (!repo || !prNumber || !api) {
    console.error(
      "Uso: node tools/changelog-overlap.mjs --repo owner/name --pr <n> (requiere GITHUB_TOKEN)",
    );
    return 1;
  }

  const pr = await api(`/repos/${repo}/pulls/${prNumber}`);
  const entry = await changelogPatch(api, repo, prNumber);
  if (!entry) {
    console.log(`PR #${prNumber} no toca CHANGELOG.md: nada que reportar.`);
    return 0;
  }

  // Contenido base del CHANGELOG para mapear líneas del patch a secciones.
  const baseCache = new Map();
  async function baseContent(baseSha) {
    if (!baseCache.has(baseSha)) {
      const file = await api(`/repos/${repo}/contents/CHANGELOG.md?ref=${baseSha}`);
      baseCache.set(baseSha, Buffer.from(file.content, "base64").toString("utf8"));
    }
    return baseCache.get(baseSha);
  }

  // El patch de pulls/{n}/files es de tres puntos (respecto al merge-base), no
  // respecto al HEAD actual de la rama base: mapearlo contra base.sha desalinea
  // los hunks cuando la base avanzó. Resolvemos el merge-base vía compare.
  const mergeBaseCache = new Map();
  async function mergeBaseSha(p) {
    if (!p || !p.head || !p.head.sha || !p.base || !p.base.sha) return p && p.base && p.base.sha;
    const key = `${p.base.ref}...${p.head.sha}`;
    if (!mergeBaseCache.has(key)) {
      let sha = p.base.sha; // degradación: si compare falla, usamos base.sha
      try {
        const cmp = await api(
          `/repos/${repo}/compare/${encodeURIComponent(p.base.ref)}...${p.head.sha}`,
        );
        if (cmp && cmp.merge_base_commit && cmp.merge_base_commit.sha) {
          sha = cmp.merge_base_commit.sha;
        }
      } catch {
        /* sin merge-base resoluble: seguimos con base.sha */
      }
      mergeBaseCache.set(key, sha);
    }
    return mergeBaseCache.get(key);
  }

  const currentAnchors = unreleasedAnchors(entry.patch, await baseContent(await mergeBaseSha(pr)));
  if (!currentAnchors.length) {
    console.log(`PR #${prNumber} toca CHANGELOG.md pero fuera de [Unreleased]: nada que reportar.`);
    return 0;
  }
  console.log(`PR #${prNumber} anchors en [Unreleased]: ${currentAnchors.join(", ")}`);

  // PRs abiertos otros, excluyendo el actual.
  const openPrs = await api(`/repos/${repo}/pulls?state=open&per_page=100`);
  const others = openPrs.filter((p) => p.number !== prNumber).slice(0, MAX_OTHER_PRS);
  if (openPrs.length - 1 > others.length) {
    console.log(
      `Aviso: solo se analizaron ${MAX_OTHER_PRS} PRs abiertos de ${openPrs.length - 1}.`,
    );
  }

  const results = [];
  for (const p of others) {
    try {
      const otherEntry = await changelogPatch(api, repo, p.number);
      if (!otherEntry) continue; // no toca CHANGELOG: sin falso positivo posible
      const anchors = unreleasedAnchors(otherEntry.patch, await baseContent(await mergeBaseSha(p)));
      if (anchors.length) results.push({ number: p.number, title: p.title, anchors });
    } catch (error) {
      // Un PR ilegible no debe tumbar el reporte: se degrada a "omitido".
      console.warn(`PR #${p.number}: omitido (${error.message})`);
    }
  }

  const overlaps = findOverlaps(currentAnchors, results);
  // Paginado: sin él, un PR con >100 comentarios anteriores al marcador rompería
  // la idempotencia (POST duplicado en cada run en vez de PATCH).
  let existing = null;
  for (let page = 1; page <= 10 && !existing; page += 1) {
    const comments = await api(
      `/repos/${repo}/issues/${prNumber}/comments?per_page=100&page=${page}`,
    );
    existing = comments.find((c) => (c.body || "").includes(MARKER));
    if (comments.length < 100) break;
  }

  if (overlaps.length) {
    const body = buildCommentBody(repo, prNumber, currentAnchors, overlaps);
    if (args.dryRun) {
      console.log(
        `[dry-run] Comentario que se ${existing ? "ACTUALIZARÍA" : "PUBLICARÍA"} en PR #${prNumber}:`,
      );
      console.log(body);
    } else if (existing) {
      await api(`/repos/${repo}/issues/comments/${existing.id}`, {
        method: "PATCH",
        body: { body },
      });
      console.log(`Comentario de solapamiento ACTUALIZADO en PR #${prNumber}.`);
    } else {
      await api(`/repos/${repo}/issues/${prNumber}/comments`, { method: "POST", body: { body } });
      console.log(`Comentario de solapamiento PUBLICADO en PR #${prNumber}.`);
    }
    for (const o of overlaps) {
      console.log(`  - #${o.number} comparte anchors: ${o.sharedAnchors.join(", ")}`);
    }
  } else if (existing && !args.dryRun) {
    await api(`/repos/${repo}/issues/comments/${existing.id}`, { method: "DELETE" });
    console.log(`Sin solapamientos: comentario previo BORRADO en PR #${prNumber}.`);
  } else if (existing) {
    console.log(
      `[dry-run] Sin solapamientos: se BORRARÍA el comentario previo en PR #${prNumber}.`,
    );
  } else {
    console.log(`Sin solapamientos con otros PRs abiertos en PR #${prNumber}.`);
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exit(await main());
}
