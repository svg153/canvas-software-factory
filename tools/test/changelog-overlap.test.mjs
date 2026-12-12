// Tests del detector de solapamiento de CHANGELOG (issue #383).
// Garantizan: detección de PRs que tocan los mismos anchors de [Unreleased],
// y —crítico para el criterio de aceptación— SIN falsos positivos: PRs que no
// tocan CHANGELOG.md, que tocan secciones ya liberadas (## v0.1.8), o que
// usan anchors distintos, no deben generarse solapamientos.
import assert from "node:assert/strict";
import test from "node:test";

import {
  buildCommentBody,
  changedOldLinesFromPatch,
  findOverlaps,
  main,
  parseBaseSections,
  unreleasedAnchors,
} from "../changelog-overlap.mjs";

// CHANGELOG base que replica la estructura del repo (issue #224):
// comentario de convención, ## [Unreleased] con subsecciones canónicas y una
// versión liberada debajo.
const BASE_CHANGELOG = [
  "# Changelog",
  "",
  "<!-- Convención: issue #224. Anchors canónicos bajo [Unreleased]. -->",
  "",
  "## [Unreleased]",
  "",
  "### Added",
  "",
  "- algo existente",
  "",
  "### Changed",
  "",
  "### Fixed",
  "",
  "- bug existente",
  "",
  "### Security",
  "",
  "### Tests",
  "",
  "## v0.1.8",
  "",
  "### Fixed",
  "",
  "- fix de la versión liberada",
  "",
].join("\n");

const PATCH_FIXED_UNRELEASED = [
  "@@ -13,4 +13,5 @@ ### Fixed",
  " ### Fixed",
  " ",
  "+- nueva entrada en Fixed",
  " - bug existente",
  " ",
].join("\n");

const PATCH_RELEASED_ONLY = [
  "@@ -23,3 +23,4 @@ ## v0.1.8",
  " ### Fixed",
  " ",
  "+- fix tardío en versión liberada",
  "",
].join("\n");

// Issue #394: inserción al final de ### Fixed, justo antes del heading
// ### Security. El ancla debe ser la sección anterior (Fixed), no Security.
const PATCH_END_OF_FIXED = [
  "@@ -15,3 +15,4 @@ - bug existente",
  " - bug existente",
  " ",
  "+- nueva entrada al final de Fixed",
  " ### Security",
].join("\n");

const PATCH_ADDED_UNRELEASED = [
  "@@ -7,3 +7,4 @@ ## [Unreleased]",
  " ### Added",
  " ",
  "+- nueva feature",
  " - algo existente",
].join("\n");

test("parseBaseSections: localiza H2/H3 por línea del archivo base", () => {
  const { locate } = parseBaseSections(BASE_CHANGELOG);
  const underUnreleasedFixed = locate(15); // dentro de ### Fixed de [Unreleased]
  assert.equal(underUnreleasedFixed.h2, "[Unreleased]");
  assert.equal(underUnreleasedFixed.h3, "Fixed");
  const released = locate(25); // dentro de ## v0.1.8
  assert.equal(released.h2, "v0.1.8");
  assert.equal(released.h3, "Fixed");
  assert.equal(locate(1), null); // antes de cualquier H2
});

test("changedOldLinesFromPatch: cuenta líneas old tocadas por hunks", () => {
  const changed = changedOldLinesFromPatch(PATCH_FIXED_UNRELEASED);
  assert.ok(changed.length >= 1, "debe registrar al menos la inserción");
  assert.ok(changed.every((n) => Number.isInteger(n) && n > 0));
});

test("unreleasedAnchors: detecta el anchor 'Fixed' bajo [Unreleased]", () => {
  const anchors = unreleasedAnchors(PATCH_FIXED_UNRELEASED, BASE_CHANGELOG);
  assert.deepEqual(anchors, ["Fixed"]);
});

test("unreleasedAnchors: inserción al final de sección se atribuye a ESA sección, no a la siguiente (#394)", () => {
  // Caso reproducido en la review del round 8 (PR #390, issue #383): la
  // inserción cae justo antes de "### Security" y el ancla debe ser "Fixed",
  // no "Security". Antes del fix, changedOldLinesFromPatch devolvía la oldLine
  // de la posición de inserción (el heading siguiente) y locate() lo mapeaba a
  // la sección equivocada.
  const anchors = unreleasedAnchors(PATCH_END_OF_FIXED, BASE_CHANGELOG);
  assert.deepEqual(anchors, ["Fixed"]);
  assert.ok(!anchors.includes("Security"), "no debe atribuirse al heading siguiente");
  // Y el solape informativo se da contra un PR que toca ### Fixed, no ### Security.
  const overlapFixed = findOverlaps(anchors, [
    { number: 21, title: "PR Fixed", anchors: ["Fixed"] },
  ]);
  assert.deepEqual(overlapFixed, [{ number: 21, title: "PR Fixed", sharedAnchors: ["Fixed"] }]);
  const overlapSecurity = findOverlaps(anchors, [
    { number: 22, title: "PR Security", anchors: ["Security"] },
  ]);
  assert.deepEqual(overlapSecurity, [], "no debe solapar con la sección siguiente");
});

test("unreleasedAnchors: cambios en versión liberada no cuentan (sin falso positivo)", () => {
  const anchors = unreleasedAnchors(PATCH_RELEASED_ONLY, BASE_CHANGELOG);
  assert.deepEqual(anchors, []);
});

test("unreleasedAnchors: distingue anchors distintos ('Added' ≠ 'Fixed')", () => {
  const anchors = unreleasedAnchors(PATCH_ADDED_UNRELEASED, BASE_CHANGELOG);
  assert.deepEqual(anchors, ["Added"]);
  const overlap = findOverlaps(anchors, [{ number: 7, title: "otro PR", anchors: ["Fixed"] }]);
  assert.deepEqual(overlap, [], "anchors distintos no solapan");
});

test("findOverlaps: detecta el solapamiento en el mismo anchor", () => {
  const overlaps = findOverlaps(
    ["Fixed"],
    [
      { number: 12, title: "PR B", anchors: ["Added", "Fixed"] },
      { number: 9, title: "PR A", anchors: ["Fixed"] },
      { number: 5, title: "PR sin solape", anchors: ["Tests"] },
      { number: 3, title: "PR sin CHANGELOG" }, // sin anchors: se ignora
    ],
  );
  assert.deepEqual(overlaps, [
    { number: 9, title: "PR A", sharedAnchors: ["Fixed"] },
    { number: 12, title: "PR B", sharedAnchors: ["Fixed"] },
  ]);
});

test("buildCommentBody: incluye marker, PRs solapados y anchors; null sin solapes", () => {
  const body = buildCommentBody(
    "owner/repo",
    42,
    ["Fixed"],
    [{ number: 9, title: "PR A", sharedAnchors: ["Fixed"] }],
  );
  assert.ok(body.includes("<!-- changelog-overlap-report -->"));
  assert.ok(body.includes("#9"));
  assert.ok(body.includes("Fixed"));
  assert.equal(buildCommentBody("owner/repo", 42, ["Fixed"], []), null);
});

test("main --dry-run: detecta solapes sin escribir en GitHub", async () => {
  const calls = [];
  const base64 = Buffer.from(BASE_CHANGELOG, "utf8").toString("base64");
  const routes = {
    "/repos/o/r/pulls/5": { base: { sha: "aaa" } },
    "/repos/o/r/pulls/6": { base: { sha: "aaa" } },
    "/repos/o/r/pulls/5/files?per_page=100&page=1": [
      { filename: "CHANGELOG.md", patch: PATCH_FIXED_UNRELEASED },
    ],
    "/repos/o/r/pulls/6/files?per_page=100&page=1": [
      { filename: "CHANGELOG.md", patch: PATCH_FIXED_UNRELEASED },
    ],
    "/repos/o/r/contents/CHANGELOG.md?ref=aaa": { content: base64 },
    "/repos/o/r/pulls?state=open&per_page=100": [
      { number: 5, title: "PR propio", base: { sha: "aaa" } },
      { number: 6, title: "PR ajeno", base: { sha: "aaa" } },
    ],
    "/repos/o/r/issues/5/comments?per_page=100&page=1": [],
  };
  const api = async (path, { method = "GET" } = {}) => {
    calls.push({ path, method });
    if (routes[path]) return routes[path];
    throw new Error(`ruta inesperada: ${method} ${path}`);
  };
  const logs = [];
  const original = console.log;
  console.log = (...args) => logs.push(args.join(" "));
  let code;
  try {
    code = await main(["--repo", "o/r", "--pr", "5", "--dry-run"], { api, token: "t" });
  } finally {
    console.log = original;
  }
  assert.equal(code, 0);
  const out = logs.join("\n");
  assert.ok(out.includes("[dry-run]"), "debe anunciar el dry-run");
  assert.ok(out.includes("#6"), "debe listar el PR solapado");
  assert.ok(
    calls.every((c) => c.method === "GET"),
    "dry-run no debe escribir en GitHub",
  );
});

test("main --dry-run: pagina los comentarios hasta hallar el marcador (idempotencia)", async () => {
  const base64 = Buffer.from(BASE_CHANGELOG, "utf8").toString("base64");
  const filler = Array.from({ length: 100 }, (_, i) => ({ id: i, body: `comentario ${i}` }));
  const routes = {
    "/repos/o/r/pulls/7": { base: { sha: "aaa" } },
    "/repos/o/r/pulls/7/files?per_page=100&page=1": [
      { filename: "CHANGELOG.md", patch: PATCH_FIXED_UNRELEASED },
    ],
    "/repos/o/r/contents/CHANGELOG.md?ref=aaa": { content: base64 },
    "/repos/o/r/pulls?state=open&per_page=100": [
      { number: 7, title: "PR propio", base: { sha: "aaa" } },
      { number: 9, title: "PR ajeno", base: { sha: "aaa" } },
    ],
    "/repos/o/r/pulls/9/files?per_page=100&page=1": [
      { filename: "CHANGELOG.md", patch: PATCH_FIXED_UNRELEASED },
    ],
    "/repos/o/r/issues/7/comments?per_page=100&page=1": filler,
    "/repos/o/r/issues/7/comments?per_page=100&page=2": [
      { id: 100, body: "previo <!-- changelog-overlap-report --> viejo" },
    ],
  };
  const api = async (path) => {
    if (routes[path]) return routes[path];
    throw new Error(`ruta inesperada: ${path}`);
  };
  const logs = [];
  const original = console.log;
  console.log = (...args) => logs.push(args.join(" "));
  let code;
  try {
    code = await main(["--repo", "o/r", "--pr", "7", "--dry-run"], { api, token: "t" });
  } finally {
    console.log = original;
  }
  assert.equal(code, 0);
  assert.ok(
    logs.join("\n").includes("ACTUALIZARÍA"),
    "debe reconocer el marcador en la página 2 y actualizar, no duplicar",
  );
});

test("main --dry-run: resuelve el merge-base vía compare y descarga el CHANGELOG de ahí", async () => {
  const calls = [];
  const base64 = Buffer.from(BASE_CHANGELOG, "utf8").toString("base64");
  const routes = {
    "/repos/o/r/pulls/8": { base: { ref: "main", sha: "aaa" }, head: { sha: "hhh" } },
    "/repos/o/r/compare/main...hhh": { merge_base_commit: { sha: "mbb" } },
    "/repos/o/r/contents/CHANGELOG.md?ref=mbb": { content: base64 },
    "/repos/o/r/pulls/8/files?per_page=100&page=1": [
      { filename: "CHANGELOG.md", patch: PATCH_FIXED_UNRELEASED },
    ],
    "/repos/o/r/pulls?state=open&per_page=100": [],
    "/repos/o/r/issues/8/comments?per_page=100&page=1": [],
  };
  const api = async (path) => {
    calls.push(path);
    if (routes[path]) return routes[path];
    throw new Error(`ruta inesperada: ${path}`);
  };
  const logs = [];
  const original = console.log;
  console.log = (...args) => logs.push(args.join(" "));
  let code;
  try {
    code = await main(["--repo", "o/r", "--pr", "8", "--dry-run"], { api, token: "t" });
  } finally {
    console.log = original;
  }
  assert.equal(code, 0);
  assert.ok(calls.includes("/repos/o/r/compare/main...hhh"), "debe pedir el merge-base");
  assert.ok(
    calls.includes("/repos/o/r/contents/CHANGELOG.md?ref=mbb"),
    "debe descargar el CHANGELOG desde el merge-base, no desde base.sha",
  );
  assert.ok(!calls.includes("/repos/o/r/contents/CHANGELOG.md?ref=aaa"), "base.sha no debe usarse");
});
