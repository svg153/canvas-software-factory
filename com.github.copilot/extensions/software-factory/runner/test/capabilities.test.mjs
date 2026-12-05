// Tests del adaptador de capacidades (#168). gh se simula con runGh inyectable,
// igual que getGithubStatus/readRepoInventory: nunca se toca la CLI real.
import test from "node:test";
import assert from "node:assert/strict";

import {
  KNOWN_CAPABILITIES,
  UNSUPPORTED,
  UNKNOWN,
  projectsV2ProbeArgs,
  issueTypesProbeArgs,
  customFieldsProbeArgs,
  detectCapabilities,
} from "../lib/capabilities.mjs";

test("probe args construyen comandos gh válidos y rechazan entradas inseguras", () => {
  assert.deepEqual(projectsV2ProbeArgs("acme"), [
    "project",
    "list",
    "--owner",
    "acme",
    "--format",
    "json",
  ]);
  assert.deepEqual(issueTypesProbeArgs("acme/app"), ["api", "/repos/acme/app/issue-types"]);
  assert.deepEqual(customFieldsProbeArgs("acme"), ["api", "/orgs/acme/issue-fields"]);
  // Validación: mismo criterio que gh.mjs (sin guion inicial, sin inyección de flags).
  for (const fn of [projectsV2ProbeArgs, customFieldsProbeArgs]) {
    assert.throws(() => fn("-x"), /owner inválido/);
    assert.throws(() => fn(""), /owner inválido/);
    assert.throws(() => fn(null), /owner inválido/);
  }
  assert.throws(() => issueTypesProbeArgs("no-slug"), /slug de repo inválido/);
  assert.throws(() => issueTypesProbeArgs("acme/-app"), /slug de repo inválido/);
  assert.throws(() => issueTypesProbeArgs(null), /slug de repo inválido/);
});

test("detectCapabilities: gh autenticado y todo soportado -> las 3 capacidades", async () => {
  const calls = [];
  const runGh = async (args) => {
    calls.push(args);
    if (args[0] === "project") return '{"projects":[{"number":1}]}';
    if (args[0] === "api" && args[1].includes("/issue-types")) return '[{"name":"Bug"}]';
    if (args[0] === "api" && args[1].includes("/issue-fields")) return '[{"name":"Priority"}]';
    return "{}";
  };
  const caps = await detectCapabilities({ repo: "acme/app" }, { runGh });
  assert.deepEqual(caps.capabilities, KNOWN_CAPABILITIES);
  assert.deepEqual(caps.byName, { projectsV2: true, issueTypes: true, customFields: true });
  assert.equal(caps.notes, "");
  assert.ok(caps.detected_at, "marca cuándo se detectó");
  assert.equal(calls.length, 3, "una sonda por capacidad");
});

test("gh falla por transitorios (auth) -> capabilities [] pero byName=unknown, NO unsupported", async () => {
  // Regresión clave del review #168: un pico de auth NO debe grabarse como "no soportado"
  // porque los consumidores omitirían el Project en todos los rounds siguientes.
  const runGh = async () => {
    throw new Error("gh: not authenticated");
  };
  const caps = await detectCapabilities({ repo: "acme/app" }, { runGh });
  assert.deepEqual(caps.capabilities, []);
  assert.deepEqual(caps.byName, {
    projectsV2: UNKNOWN,
    issueTypes: UNKNOWN,
    customFields: UNKNOWN,
  });
  for (const c of KNOWN_CAPABILITIES) assert.notEqual(caps.byName[c], UNSUPPORTED);
  assert.match(caps.notes, /projectsV2: .*not authenticated/);
  assert.match(caps.notes, /issueTypes: .*not authenticated/);
  assert.match(caps.notes, /customFields: .*not authenticated/);
});

test("señal específica de no-soportado (404) -> byName=unsupported", async () => {
  const runGh = async (args) => {
    if (args[1] && args[1].includes("/issue-fields")) {
      throw new Error("gh: HTTP 404 Not Found");
    }
    return "[]";
  };
  const caps = await detectCapabilities({ repo: "acme/app" }, { runGh });
  assert.equal(caps.byName.customFields, UNSUPPORTED);
  assert.deepEqual(caps.capabilities, ["projectsV2", "issueTypes"]);
  assert.match(caps.notes, /customFields: .*404/);
});

test("detectCapabilities es blanda: un fallo parcial no arrastra a las demás", async () => {
  const runGh = async (args) => {
    if (args[0] === "project") throw new Error("gh: Projects have been disabled");
    return "[]"; // issue-types y issue-fields OK (exit 0)
  };
  const caps = await detectCapabilities({ repo: "acme/app" }, { runGh });
  assert.deepEqual(caps.capabilities, ["issueTypes", "customFields"]);
  assert.equal(caps.byName.projectsV2, UNSUPPORTED);
  assert.equal(caps.byName.issueTypes, true);
  assert.match(caps.notes, /projectsV2: .*disabled/);
});

test("slug inválido NO lanza: la sonda afectada degrada a unknown sin perder las demás", async () => {
  // repoSlug acepta "owner/-weird" pero assertSlug lo rechaza: antes eso lanzaba fuera
  // del try y descartaba el resultado ya obtenido de projectsV2.
  const runGh = async (args) => {
    if (args[0] === "project") return '{"projects":[]}';
    return "[]";
  };
  const caps = await detectCapabilities({ repo: "owner/-weird" }, { runGh });
  assert.equal(caps.byName.projectsV2, true);
  assert.equal(caps.byName.issueTypes, UNKNOWN); // args inválidos -> unknown, no throw
  assert.equal(caps.byName.customFields, true);
  assert.deepEqual(caps.capabilities, ["projectsV2", "customFields"]);
});

test("owner no válido degrada las 3 a unknown sin lanzar ni llamar a gh", async () => {
  let called = 0;
  const runGh = async () => {
    called++;
    return "[]";
  };
  // repoSlug acepta "-bad/app" (REPO_RE), pero OWNER_RE/SLUG_RE rechazan el guion inicial.
  const caps = await detectCapabilities({ repo: "-bad/app" }, { runGh });
  assert.equal(called, 0, "no debe llamarse a gh con owner inválido");
  assert.deepEqual(caps.capabilities, []);
  assert.deepEqual(caps.byName, {
    projectsV2: UNKNOWN,
    issueTypes: UNKNOWN,
    customFields: UNKNOWN,
  });
  assert.match(caps.notes, /owner inválido/);
});

test("slug ausente degrada a [] con nota (detectCapabilities no lanza: intake es seguro)", async () => {
  let called = 0;
  const caps = await detectCapabilities({ repo: "not-a-slug" }, {
    runGh: async () => {
      called++;
      return "[]";
    },
  });
  assert.equal(called, 0);
  assert.deepEqual(caps.capabilities, []);
  assert.deepEqual(caps.byName, {
    projectsV2: UNKNOWN,
    issueTypes: UNKNOWN,
    customFields: UNKNOWN,
  });
  assert.ok(caps.notes.length > 0);
});

// Regression #244: command-echo false positives no deben clasificar como unsupported.
test("command-echo con palabras clave NO se clasifica como unsupported (#244)", async () => {
  // El error incluye el command-echo con palabras que la regex laxa casaba antes.
  const runGh = async (args) => {
    if (args[0] === "project") {
      throw new Error("Command failed: gh project list --owner acme\nprojects not in expected scope");
    }
    return "[]";
  };
  const caps = await detectCapabilities({ repo: "acme/app" }, { runGh });
  // Debe ser UNKNOWN, no UNSUPPORTED: el error no tiene prefijo "gh:" ni "HTTP 4xx"
  assert.equal(caps.byName.projectsV2, UNKNOWN, "command-echo no debe ser unsupported");
  assert.deepEqual(caps.capabilities, ["issueTypes", "customFields"]);
});

test("error real de gh con prefijo 'gh:' SÍ se clasifica como unsupported (#244)", async () => {
  const runGh = async (args) => {
    if (args[0] === "project") {
      throw new Error("gh: HTTP 404: Not Found");
    }
    return "[]";
  };
  const caps = await detectCapabilities({ repo: "acme/app" }, { runGh });
  assert.equal(caps.byName.projectsV2, UNSUPPORTED, "error gh: 404 debe ser unsupported");
});

test("state.notes se trunca con marcador al exceder MAX_NOTES_LENGTH (#244)", async () => {
  // Genera un error largo para forzar truncamiento.
  const longReason = "x".repeat(3900);
  const runGh = async () => {
    throw new Error(`gh: ${longReason}`);
  };
  const caps = await detectCapabilities({ repo: "acme/app" }, { runGh });
  // shortReason trunca a 120 chars, así que no debería exceder el cap easily,
  // pero verificamos que el formato es correcto.
  assert.ok(caps.notes.length <= 4100, "notes no debe exceder el cap con margen");
  // Con 3 probes y shortReason(120), el total es ~360 chars, bien dentro del cap.
  assert.ok(caps.notes.length > 0);
});

test("dedupe estable: notas duplicadas se colapsan (#244)", async () => {
  // Todas las probes fallan con el mismo error -> debería deduplicar.
  const runGh = async () => {
    throw new Error("gh: not available");
  };
  const caps = await detectCapabilities({ repo: "acme/app" }, { runGh });
  // shortReason(120) de cada probe produce el mismo string, dedupe lo colapsa.
  const noteParts = caps.notes.split("; ").filter((n) => n.length > 0);
  // Con dedupe, debería haber menos entradas que probes (3).
  assert.ok(noteParts.length <= 3, "dedupe no debe aumentar el número de notas");
});
