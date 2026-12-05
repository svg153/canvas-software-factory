// Tests del adaptador de capacidades (#168). gh se simula con runGh inyectable,
// igual que getGithubStatus/readRepoInventory: nunca se toca la CLI real.
import test from "node:test";
import assert from "node:assert/strict";

import {
  KNOWN_CAPABILITIES,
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

test("detectCapabilities degrada a [] con nota si gh falla en todo (patrón parseIssueList)", async () => {
  const runGh = async () => {
    throw new Error("gh: not authenticated");
  };
  const caps = await detectCapabilities({ repo: "acme/app" }, { runGh });
  assert.deepEqual(caps.capabilities, []);
  assert.deepEqual(caps.byName, {
    projectsV2: false,
    issueTypes: false,
    customFields: false,
    issueStatuses: false,
  });
  // Cada capacidad anota el motivo, sin lanzar.
  assert.match(caps.notes, /projectsV2: .*not authenticated/);
  assert.match(caps.notes, /issueTypes: .*not authenticated/);
  assert.match(caps.notes, /customFields: .*not authenticated/);
  assert.match(caps.notes, /issueStatuses: .*not authenticated/);
});

test("detectCapabilities es blanda: un fallo parcial no arrastra a las demás", async () => {
  const runGh = async (args) => {
    if (args[0] === "project") throw new Error("no projects here");
    return "[]"; // issue-types y issue-fields OK (exit 0)
  };
  const caps = await detectCapabilities({ repo: "acme/app" }, { runGh });
  assert.deepEqual(caps.capabilities, ["issueTypes", "customFields", "issueStatuses"]);
  assert.equal(caps.byName.projectsV2, false);
  assert.equal(caps.byName.issueTypes, true);
  assert.match(caps.notes, /projectsV2: no projects here/);
});

test("detectCapabilities: owner no válido degrada las 4 sin lanzar", async () => {
  const runGh = async () => {
    throw new Error("no debería llamarse: owner inválido");
  };
  // repoSlug acepta "-bad/app" (REPO_RE), pero OWNER_RE/SLUG_RE rechazan el guion inicial.
  const caps = await detectCapabilities({ repo: "-bad/app" }, { runGh });
  assert.deepEqual(caps.capabilities, []);
  assert.equal(caps.byName.projectsV2, false);
  assert.match(caps.notes, /projectsV2: owner no válido/);
  assert.match(caps.notes, /issueTypes: owner no válido/);
  assert.match(caps.notes, /customFields: owner no válido/);
  assert.match(caps.notes, /issueStatuses: owner no válido/);
});

test("detectCapabilities lanza solo con slug ausente (intake lo captura y degrada)", async () => {
  await assert.rejects(
    detectCapabilities({ repo: "not-a-slug" }, { runGh: async () => "[]" }),
    /repo GitHub válido/,
  );
});
