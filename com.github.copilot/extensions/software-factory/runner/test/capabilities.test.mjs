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
  issueStatusesProbeArgs,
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
  assert.deepEqual(issueStatusesProbeArgs("acme/app"), [
    "api",
    "/repos/acme/app/planning-statuses",
  ]);
  // Validación: mismo criterio que gh.mjs (sin guion inicial, sin inyección de flags).
  for (const fn of [projectsV2ProbeArgs, customFieldsProbeArgs]) {
    assert.throws(() => fn("-x"), /owner inválido/);
    assert.throws(() => fn(""), /owner inválido/);
    assert.throws(() => fn(null), /owner inválido/);
  }
  assert.throws(() => issueTypesProbeArgs("no-slug"), /slug de repo inválido/);
  assert.throws(() => issueTypesProbeArgs("acme/-app"), /slug de repo inválido/);
  assert.throws(() => issueTypesProbeArgs(null), /slug de repo inválido/);
  assert.throws(() => issueStatusesProbeArgs("no-slug"), /slug de repo inválido/);
});

test("detectCapabilities: gh autenticado y todo soportado -> las 4 capacidades", async () => {
  const calls = [];
  const runGh = async (args) => {
    calls.push(args);
    if (args[0] === "project") return '{"projects":[{"number":1}]}';
    if (args[0] === "api" && args[1].includes("/issue-types")) return '[{"name":"Bug"}]';
    if (args[0] === "api" && args[1].includes("/issue-fields")) return '[{"name":"Priority"}]';
    if (args[0] === "api" && args[1].includes("/planning-statuses"))
      return '[{"id":1,"name":"Done","category":"completed"}]';
    return "{}";
  };
  const caps = await detectCapabilities({ repo: "acme/app" }, { runGh });
  assert.deepEqual(caps.capabilities, KNOWN_CAPABILITIES);
  assert.deepEqual(caps.byName, {
    projectsV2: true,
    issueTypes: true,
    customFields: true,
    issueStatuses: true,
  });
  assert.equal(caps.notes, "");
  assert.ok(caps.detected_at, "marca cuándo se detectó");
  assert.equal(calls.length, 4, "una sonda por capacidad");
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
    issueStatuses: UNKNOWN,
  });
  for (const c of KNOWN_CAPABILITIES) assert.notEqual(caps.byName[c], UNSUPPORTED);
  assert.match(caps.notes, /projectsV2: .*not authenticated/);
  assert.match(caps.notes, /issueTypes: .*not authenticated/);
  assert.match(caps.notes, /customFields: .*not authenticated/);
  assert.match(caps.notes, /issueStatuses: .*not authenticated/);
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
  assert.deepEqual(caps.capabilities, ["projectsV2", "issueTypes", "issueStatuses"]);
  assert.match(caps.notes, /customFields: .*404/);
});

test("detectCapabilities es blanda: un fallo parcial no arrastra a las demás", async () => {
  const runGh = async (args) => {
    if (args[0] === "project") throw new Error("gh: Projects have been disabled");
    return "[]"; // issue-types, issue-fields y planning-statuses OK (exit 0)
  };
  const caps = await detectCapabilities({ repo: "acme/app" }, { runGh });
  assert.deepEqual(caps.capabilities, ["issueTypes", "customFields", "issueStatuses"]);
  assert.equal(caps.byName.projectsV2, UNSUPPORTED);
  assert.equal(caps.byName.issueTypes, true);
  assert.equal(caps.byName.issueStatuses, true);
  assert.match(caps.notes, /projectsV2: .*disabled/);
});

test("slug inválido NO lanza: las sondas afectadas degradan a unknown sin perder las demás", async () => {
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
  assert.equal(caps.byName.issueStatuses, UNKNOWN); // slug inválido también degrada esta sonda
  assert.deepEqual(caps.capabilities, ["projectsV2", "customFields"]);
});

test("owner no válido degrada las 4 a unknown sin lanzar ni llamar a gh", async () => {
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
    issueStatuses: UNKNOWN,
  });
  assert.match(caps.notes, /owner inválido/);
});

test("slug ausente degrada a [] con nota (detectCapabilities no lanza: intake es seguro)", async () => {
  let called = 0;
  const caps = await detectCapabilities(
    { repo: "not-a-slug" },
    {
      runGh: async () => {
        called++;
        return "[]";
      },
    },
  );
  assert.equal(called, 0);
  assert.deepEqual(caps.capabilities, []);
  assert.deepEqual(caps.byName, {
    projectsV2: UNKNOWN,
    issueTypes: UNKNOWN,
    customFields: UNKNOWN,
    issueStatuses: UNKNOWN,
  });
  assert.ok(caps.notes.length > 0);
});

// Regression #244: command-echo false positives no deben clasificar como unsupported.
test("command-echo con palabras clave NO se clasifica como unsupported (#244)", async () => {
  // El error incluye el command-echo con palabras que la regex laxa casaba antes
  // (projects?...not). Sin prefijo "gh:" ni status HTTP debe quedar UNKNOWN.
  const runGh = async (args) => {
    if (args[0] === "project") {
      throw new Error(
        "Command failed: gh project list --owner acme\nprojects not in expected scope",
      );
    }
    return "[]";
  };
  const caps = await detectCapabilities({ repo: "acme/app" }, { runGh });
  assert.equal(caps.byName.projectsV2, UNKNOWN, "command-echo no debe ser unsupported");
  assert.deepEqual(caps.capabilities, ["issueTypes", "customFields", "issueStatuses"]);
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

test("state.notes está acotada y el formato incluye marcador de truncado (#244)", async () => {
  // shortReason limita cada motivo a 120 chars y el cap global es 4000 + marcador.
  const longReason = "x".repeat(3900);
  const runGh = async () => {
    throw new Error(`gh: ${longReason}`);
  };
  const caps = await detectCapabilities({ repo: "acme/app" }, { runGh });
  assert.ok(caps.notes.length <= 4000 + "…[truncated]".length, "notes no debe exceder el cap");
  assert.ok(caps.notes.length > 0);
});

test("dedupe estable: notes sin entradas duplicadas exactas (#244)", async () => {
  // Todas las probes fallan con el mismo error; el dedupe por string exacto
  // colapsa cualquier repetición idéntica y no debe aumentar el número de notas.
  const runGh = async () => {
    throw new Error("gh: not available");
  };
  const caps = await detectCapabilities({ repo: "acme/app" }, { runGh });
  const noteParts = caps.notes.split("; ").filter((n) => n.length > 0);
  assert.ok(noteParts.length <= 4, "dedupe no debe aumentar el número de notas (una por sonda)");
  assert.equal(new Set(noteParts).size, noteParts.length, "no debe haber notas duplicadas");
});
