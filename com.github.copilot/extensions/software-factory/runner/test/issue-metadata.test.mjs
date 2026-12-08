// ─── issue-metadata.test.mjs ───
// Tests for lib/issue-metadata.mjs — opt-in native issue types & fields mapping (#173)
//
// Covers: flag gate, tri-state capability, parsing edge cases, pure mapping, orchestrator
// syncNativeIssueMetadata(), and integration scenarios.

import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import {
  graphFirstIssueTypesEnabled,
  parseIssueTypes,
  parseIssueFields,
  mapNativeMetadata,
  discoverIssueTypes,
  discoverIssueFields,
  syncNativeIssueMetadata,
  FLAG_ENV,
} from "../lib/issue-metadata.mjs";

// ─── helpers ───────────────────────────────────────────────────────────

/** Build a minimal state for syncNativeIssueMetadata(). */
function buildState(configOverride = {}) {
  return {
    config: { sfVersion: "2.0", ...configOverride },
    repo: "owner/repo",
    issueMetadata: {},
  };
}

/**
 * Call syncNativeIssueMetadata() with a custom runGh and optional capabilities.
 * Returns { applied, reason, types, fields, notes }.
 */
async function runSync({ configOverride, runGh, capabilities }) {
  const state = buildState(configOverride);
  return syncNativeIssueMetadata(state, { runGh, capabilities });
}

// ─── graphFirstIssueTypesEnabled (flag gate) ──────────────────────────

describe("graphFirstIssueTypesEnabled()", () => {
  it("returns false when flag absent from config and env", () => {
    assert.strictEqual(graphFirstIssueTypesEnabled({ config: {} }, {}), false);
  });

  it("returns false when config is false/null/undefined", () => {
    assert.strictEqual(
      graphFirstIssueTypesEnabled({ config: { graphFirstIssueTypes: false } }, {}),
      false,
    );
    assert.strictEqual(
      graphFirstIssueTypesEnabled({ config: { graphFirstIssueTypes: null } }, {}),
      false,
    );
    assert.strictEqual(
      graphFirstIssueTypesEnabled({ config: { graphFirstIssueTypes: undefined } }, {}),
      false,
    );
  });

  it("returns false for explicit falsey strings in config", () => {
    assert.strictEqual(
      graphFirstIssueTypesEnabled({ config: { graphFirstIssueTypes: "false" } }, {}),
      false,
    );
    assert.strictEqual(
      graphFirstIssueTypesEnabled({ config: { graphFirstIssueTypes: "0" } }, {}),
      false,
    );
    assert.strictEqual(
      graphFirstIssueTypesEnabled({ config: { graphFirstIssueTypes: "no" } }, {}),
      false,
    );
    assert.strictEqual(
      graphFirstIssueTypesEnabled({ config: { graphFirstIssueTypes: "off" } }, {}),
      false,
    );
  });

  it("returns true for truthy config values", () => {
    assert.strictEqual(
      graphFirstIssueTypesEnabled({ config: { graphFirstIssueTypes: true } }, {}),
      true,
    );
    assert.strictEqual(
      graphFirstIssueTypesEnabled({ config: { graphFirstIssueTypes: "true" } }, {}),
      true,
    );
    assert.strictEqual(
      graphFirstIssueTypesEnabled({ config: { graphFirstIssueTypes: "1" } }, {}),
      true,
    );
    assert.strictEqual(
      graphFirstIssueTypesEnabled({ config: { graphFirstIssueTypes: "yes" } }, {}),
      true,
    );
    assert.strictEqual(
      graphFirstIssueTypesEnabled({ config: { graphFirstIssueTypes: "on" } }, {}),
      true,
    );
  });

  it("returns true when env var SF_GRAPH_FIRST_ISSUE_TYPES is truthy", () => {
    assert.strictEqual(graphFirstIssueTypesEnabled({ config: {} }, { [FLAG_ENV]: "1" }), true);
    assert.strictEqual(graphFirstIssueTypesEnabled({ config: {} }, { [FLAG_ENV]: "true" }), true);
  });

  it("returns false when env var is explicitly falsey", () => {
    assert.strictEqual(graphFirstIssueTypesEnabled({ config: {} }, { [FLAG_ENV]: "0" }), false);
    assert.strictEqual(graphFirstIssueTypesEnabled({ config: {} }, { [FLAG_ENV]: "false" }), false);
    assert.strictEqual(graphFirstIssueTypesEnabled({ config: {} }, { [FLAG_ENV]: "no" }), false);
    assert.strictEqual(graphFirstIssueTypesEnabled({ config: {} }, { [FLAG_ENV]: "off" }), false);
  });

  it("returns false when env var is empty string", () => {
    assert.strictEqual(graphFirstIssueTypesEnabled({ config: {} }, { [FLAG_ENV]: "" }), false);
  });

  it("config takes precedence over env (env falsey doesn't override config truthy)", () => {
    assert.strictEqual(
      graphFirstIssueTypesEnabled({ config: { graphFirstIssueTypes: "1" } }, { [FLAG_ENV]: "0" }),
      true,
    );
  });

  it("config false overrides truthy env", () => {
    assert.strictEqual(
      graphFirstIssueTypesEnabled({ config: { graphFirstIssueTypes: "0" } }, { [FLAG_ENV]: "1" }),
      false,
    );
  });
});

// ─── parseIssueTypes ──────────────────────────────────────────────────

describe("parseIssueTypes()", () => {
  it("parses valid JSON response", () => {
    const input = JSON.stringify([
      { id: 1, node_id: "IT...", name: "Epic", description: "Big piece" },
      { id: 2, name: "Task" },
    ]);
    const result = parseIssueTypes(input);
    assert.strictEqual(result.length, 2);
    assert.strictEqual(result[0].id, 1);
    assert.strictEqual(result[0].name, "Epic");
    assert.strictEqual(result[0].description, "Big piece");
    assert.strictEqual(result[1].id, 2);
    assert.strictEqual(result[1].name, "Task");
    assert.strictEqual(result[1].description, null);
  });

  it("returns empty array on invalid JSON", () => {
    assert.deepStrictEqual(parseIssueTypes("not json"), []);
    assert.deepStrictEqual(parseIssueTypes(""), []);
  });

  it("filters out entries without id or name", () => {
    const input = JSON.stringify([
      { id: 1, name: "Valid" },
      { name: "NoId" },
      { id: 2, name: null },
      null,
      {},
    ]);
    const result = parseIssueTypes(input);
    assert.deepStrictEqual(result.length, 1);
    assert.strictEqual(result[0].name, "Valid");
  });

  it("handles empty array and non-array responses", () => {
    assert.deepStrictEqual(parseIssueTypes("[]"), []);
    assert.deepStrictEqual(parseIssueTypes("null"), []);
    assert.deepStrictEqual(parseIssueTypes("42"), []);
  });
});

// ─── parseIssueFields ────────────────────────────────────────────────

describe("parseIssueFields()", () => {
  it("parses valid JSON with single_select", () => {
    const input = JSON.stringify([
      {
        id: 1,
        name: "Priority",
        data_type: "single_select",
        visibility: "public",
        options: [
          { id: 10, name: "High" },
          { id: 20, name: "Medium" },
        ],
      },
    ]);
    const result = parseIssueFields(input);
    assert.strictEqual(result.length, 1);
    assert.strictEqual(result[0].id, 1);
    assert.strictEqual(result[0].name, "Priority");
    assert.strictEqual(result[0].dataType, "single_select");
    assert.strictEqual(result[0].restricted, false);
    assert.strictEqual(result[0].options.length, 2);
    assert.strictEqual(result[0].options[0].name, "High");
  });

  it("parses multi_select and date types", () => {
    const input = JSON.stringify([
      {
        id: 1,
        name: "Labels",
        data_type: "multi_select",
        visibility: "public",
        options: [{ id: 1, name: "Frontend" }],
      },
      { id: 2, name: "Due date", data_type: "date", visibility: "public" },
      { id: 3, name: "Points", data_type: "number", visibility: "public" },
      { id: 4, name: "Text", data_type: "text", visibility: "public" },
    ]);
    const result = parseIssueFields(input);
    assert.strictEqual(result[0].dataType, "multi_select");
    assert.strictEqual(result[1].dataType, "date");
    assert.strictEqual(result[2].dataType, "number");
    assert.strictEqual(result[3].dataType, "text");
    assert.strictEqual(result[2].options, null); // no options on date/number/text
  });

  it("marks restricted/organization_members_only as restricted and strips options", () => {
    const input = JSON.stringify([
      { id: 1, name: "Secret", data_type: "single_select", visibility: "restricted" },
      {
        id: 2,
        name: "Org",
        data_type: "single_select",
        visibility: "organization_members_only",
        options: [{ id: 1, name: "Hidden" }],
      },
    ]);
    const result = parseIssueFields(input);
    assert.strictEqual(result[0].restricted, true);
    assert.strictEqual(result[0].options, null);
    assert.strictEqual(result[1].restricted, true);
    assert.strictEqual(result[1].options, null);
  });

  it("defaults dataType to 'text' when invalid", () => {
    const input = JSON.stringify([
      { id: 1, name: "X", data_type: "invalid_type", visibility: "public" },
    ]);
    const result = parseIssueFields(input);
    assert.strictEqual(result[0].dataType, "text");
  });

  it("filters options without name", () => {
    const input = JSON.stringify([
      {
        id: 1,
        name: "S",
        data_type: "single_select",
        visibility: "public",
        options: [{ name: "Good" }, { id: 99 }, null],
      },
    ]);
    const result = parseIssueFields(input);
    assert.strictEqual(result[0].options.length, 1);
    assert.strictEqual(result[0].options[0].name, "Good");
  });

  it("returns empty array on invalid JSON", () => {
    assert.deepStrictEqual(parseIssueFields("garbage"), []);
    assert.deepStrictEqual(parseIssueFields(""), []);
  });
});

// ─── mapNativeMetadata (pure function) ───────────────────────────────

describe("mapNativeMetadata()", () => {
  it("matches Epic, Phase, Task, Spike by name", () => {
    const result = mapNativeMetadata({
      issueTypes: [
        { id: 1, name: "Epic" },
        { id: 2, name: "Phase" },
        { id: 3, name: "Task" },
        { id: 4, name: "Spike" },
      ],
      issueFields: [],
    });
    const { matched, missing, fallback } = result.types;
    assert.strictEqual(matched.length, 4);
    assert.strictEqual(matched[0].logical, "Epic");
    assert.strictEqual(matched[0].id, 1);
    assert.strictEqual(matched[0].name, "Epic");
    assert.strictEqual(missing.length, 0);
    assert.strictEqual(fallback, null);
  });

  it("falls back to Feature/Task when all logical types missing", () => {
    const result = mapNativeMetadata({
      issueTypes: [
        { id: 10, name: "Feature" },
        { id: 12, name: "Bug" },
      ],
      issueFields: [],
    });
    const { matched, missing, fallback } = result.types;
    // Neither "Feature" nor "Bug" is a logical type (Epic/Phase/Task/Spike) => matched=0
    assert.strictEqual(matched.length, 0);
    assert.strictEqual(fallback.id, 10);
    assert.strictEqual(fallback.name, "Feature");
    // All 4 logical types should be in missing
    assert.strictEqual(missing.length, 4);
  });

  it("marks fields as priority or optional", () => {
    const result = mapNativeMetadata({
      issueTypes: [],
      issueFields: [
        { id: 1, name: "Priority", dataType: "single_select", restricted: false },
        { id: 2, name: "Effort", dataType: "number", restricted: false },
        { id: 3, name: "Start date", dataType: "date", restricted: false },
        { id: 4, name: "Target date", dataType: "date", restricted: false },
        { id: 5, name: "Risk", dataType: "text", restricted: false },
        { id: 6, name: "Area", dataType: "text", restricted: false },
        { id: 7, name: "Other", dataType: "text", restricted: false },
      ],
    });
    const f = result.fields;
    assert.strictEqual(f[0].priority, true); // Priority
    assert.strictEqual(f[1].priority, true); // Effort
    assert.strictEqual(f[2].priority, true); // Start date
    assert.strictEqual(f[3].priority, true); // Target date
    assert.strictEqual(f[4].optional, true); // Risk
    assert.strictEqual(f[5].optional, true); // Area
    assert.strictEqual(f[6].priority, false); // Other
    assert.strictEqual(f[6].optional, false);
  });

  it("case-insensitive name matching for priority fields", () => {
    const result = mapNativeMetadata({
      issueTypes: [],
      issueFields: [{ id: 1, name: "PRIORITY", dataType: "text", restricted: false }],
    });
    // normName lowercases, so "PRIORITY" matches "Priority" in PRIORITY_FIELDS
    assert.strictEqual(result.fields[0].priority, true);
  });

  it("case-insensitive matching for issue types", () => {
    const result = mapNativeMetadata({
      issueTypes: [
        { id: 1, name: "epic" },
        { id: 2, name: "TASK" },
      ],
      issueFields: [],
    });
    assert.strictEqual(result.types.matched[0].logical, "Epic");
    assert.strictEqual(result.types.matched[1].logical, "Task");
  });

  it("handles empty input", () => {
    const result = mapNativeMetadata({});
    assert.strictEqual(result.types.matched.length, 0);
    assert.strictEqual(result.types.missing.length, 4);
    assert.strictEqual(result.types.fallback, null);
    assert.strictEqual(result.fields.length, 0);
  });

  it("handles undefined input", () => {
    const result = mapNativeMetadata();
    assert.strictEqual(result.types.matched.length, 0);
    assert.strictEqual(result.fields.length, 0);
  });

  it("reuses issue fields (doesn't duplicate Project fields)", () => {
    // The mapping returns issueFields as-is with priority/optional flags.
    // This satisfies #173 criterion: reuse fields rather than duplicate Project fields.
    const result = mapNativeMetadata({
      issueTypes: [],
      issueFields: [
        {
          id: 1,
          name: "Priority",
          dataType: "single_select",
          restricted: false,
          options: [{ name: "H" }],
        },
      ],
    });
    assert.strictEqual(result.fields.length, 1);
    assert.ok(result.fields[0].options); // options preserved for non-restricted
  });
});

// ─── discoverIssueTypes / discoverIssueFields (gh wrappers) ──────────

describe("discoverIssueTypes()", () => {
  it("calls runGh with issueTypesProbeArgs result", async () => {
    let capturedArgs = null;
    await discoverIssueTypes("owner/repo", {
      runGh: async (args) => {
        capturedArgs = args;
        return JSON.stringify([{ id: 1, name: "Epic" }]);
      },
    });
    assert.deepStrictEqual(capturedArgs, ["api", "/repos/owner/repo/issue-types"]);
  });
});

describe("discoverIssueFields()", () => {
  it("calls runGh with customFieldsProbeArgs result", async () => {
    let capturedArgs = null;
    await discoverIssueFields("owner", {
      runGh: async (args) => {
        capturedArgs = args;
        return JSON.stringify([{ id: 1, name: "Priority" }]);
      },
    });
    assert.deepStrictEqual(capturedArgs, ["api", "/orgs/owner/issue-fields"]);
  });
});

// ─── syncNativeIssueMetadata (orchestrator) ──────────────────────────

describe("syncNativeIssueMetadata()", () => {
  it("returns applied=false, reason mentions opt-in when flag is off", async () => {
    const result = await runSync({ runGh: () => "" });
    assert.strictEqual(result.applied, false);
    assert.ok(result.reason.includes("opt-in"));
  });

  it("does NOT call gh when flag is off", async () => {
    let callCount = 0;
    const result = await runSync({
      runGh: async () => {
        callCount++;
        return "";
      },
    });
    assert.strictEqual(result.applied, false);
    assert.strictEqual(callCount, 0, "no gh calls when flag is off");
  });

  it("returns applied=false, reason=no confirmacion when capabilities absent", async () => {
    const result = await runSync({
      configOverride: { graphFirstIssueTypes: "1" },
      runGh: () => "",
      capabilities: null,
    });
    assert.strictEqual(result.applied, false);
    assert.ok(result.reason.includes("capabilities no confirmadas"));
  });

  it("returns applied=false when capabilities have byName but nothing supported", async () => {
    const result = await runSync({
      configOverride: { graphFirstIssueTypes: "1" },
      runGh: () => "",
      capabilities: { byName: { issueTypes: "unsupported", customFields: "unsupported" } },
    });
    assert.strictEqual(result.applied, false);
    assert.ok(result.reason.includes("capabilities no confirmadas"));
  });

  it("discovers + maps when issueTypes capability is supported + flag enabled", async () => {
    const result = await runSync({
      configOverride: { graphFirstIssueTypes: "1" },
      capabilities: { byName: { issueTypes: true, customFields: "unsupported" } },
      runGh: async (args) => {
        if (args.some((a) => String(a).includes("issue-types")))
          return JSON.stringify([{ id: 1, name: "Epic" }]);
        return "";
      },
    });
    assert.strictEqual(result.applied, true);
    assert.ok(result.reason === "ok");
    assert.ok(result.types);
    assert.ok(result.types.matched.length > 0);
  });

  it("discovers + maps when customFields capability is supported + flag enabled", async () => {
    const result = await runSync({
      configOverride: { graphFirstIssueTypes: "1" },
      capabilities: { byName: { issueTypes: "unsupported", customFields: true } },
      runGh: async (args) => {
        if (args.some((a) => String(a).includes("issue-fields")))
          return JSON.stringify([{ id: 1, name: "Priority" }]);
        return "";
      },
    });
    assert.strictEqual(result.applied, true);
    assert.ok(result.fields);
  });

  it("discovers both when both capabilities are supported", async () => {
    let callCount = 0;
    const result = await runSync({
      configOverride: { graphFirstIssueTypes: "1" },
      capabilities: { byName: { issueTypes: true, customFields: true } },
      runGh: async (args) => {
        callCount++;
        if (args.some((a) => String(a).includes("issue-types")))
          return JSON.stringify([{ id: 1, name: "Epic" }]);
        if (args.some((a) => String(a).includes("issue-fields")))
          return JSON.stringify([{ id: 1, name: "Priority" }]);
        return "";
      },
    });
    assert.strictEqual(result.applied, true);
    assert.strictEqual(callCount, 2, "both endpoints called");
  });

  it("updates state.issueMetadata when applied", async () => {
    const state = buildState({ graphFirstIssueTypes: "1" });
    await syncNativeIssueMetadata(state, {
      capabilities: { byName: { issueTypes: true, customFields: false } },
      runGh: async (args) => {
        if (args.some((a) => String(a).includes("issue-types")))
          return JSON.stringify([{ id: 1, name: "Epic" }]);
        return "";
      },
    });
    assert.ok(state.issueMetadata);
    assert.ok(state.issueMetadata.synced_at);
    assert.strictEqual(state.issueMetadata.source.issueTypes, true);
    assert.strictEqual(state.issueMetadata.source.customFields, false);
  });

  it("handles gh errors gracefully (adds notes, still applied if capability supported)", async () => {
    const result = await runSync({
      configOverride: { graphFirstIssueTypes: "1" },
      capabilities: { byName: { issueTypes: true, customFields: true } },
      runGh: async () => {
        throw new Error("network failure");
      },
    });
    // Applied=true because both caps are supported (discovery failed but gate passed)
    assert.strictEqual(result.applied, true);
    assert.ok(result.notes.length > 0, "notes on gh errors");
  });

  it("handles invalid repo slug gracefully", async () => {
    const result = await syncNativeIssueMetadata(
      { config: { graphFirstIssueTypes: "1" }, repo: "invalid-no-slash" },
      {
        capabilities: { byName: { issueTypes: true } },
        runGh: () => "",
      },
    );
    assert.strictEqual(result.applied, false);
    assert.ok(result.reason.includes("slug inválido"));
  });

  it("capability unknown (byName value not === true) for one cap still works with the other", async () => {
    const result = await runSync({
      configOverride: { graphFirstIssueTypes: "1" },
      capabilities: { byName: { issueTypes: "unknown", customFields: true } },
      runGh: () => "",
    });
    // At least one cap is supported, so discovery runs
    assert.strictEqual(result.applied, true);
  });

  it("capability unknown for BOTH → NOOP", async () => {
    const result = await runSync({
      configOverride: { graphFirstIssueTypes: "1" },
      capabilities: { byName: { issueTypes: "unknown", customFields: "unknown" } },
      runGh: () => "",
    });
    assert.strictEqual(result.applied, false);
    assert.ok(result.reason.includes("capabilities no confirmadas"));
  });
});

// ─── FLAG_ENV export ─────────────────────────────────────────────────

describe("FLAG_ENV", () => {
  it("is the expected env var name", () => {
    assert.strictEqual(FLAG_ENV, "SF_GRAPH_FIRST_ISSUE_TYPES");
  });
});
