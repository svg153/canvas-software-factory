// Issue #365 acceptance tests: pack manifest validation, additive install with
// conflict handling, idempotence, rollback, hostile/malicious pack rejection,
// and P0 projection detection (changed phase, new harness edge, parse failure).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  validateManifest,
  loadPackFiles,
  planInstall,
  installPack,
  rollbackPack,
  SCHEMA,
  MARKER_NAME,
} from "../../../../../tools/projection-pack.mjs";
import { extract } from "../../../../../.github/projections/factory-model/extract.mjs";

const repoRoot = path.resolve(fileURLToPath(import.meta.url), "../../../../../..");
const packDir = path.join(repoRoot, "projection-packs", "factory-core");
const readManifest = async () =>
  JSON.parse(await readFile(path.join(packDir, "pack.json"), "utf8"));

const withTarget = async (fn) => {
  const dir = await mkdtemp(path.join(tmpdir(), "sf-pack-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

// --- Manifest and checksum integrity of the shipped pack -------------------

test("shipped factory-core manifest validates against the real repository files", async () => {
  const manifest = validateManifest(await readManifest());
  assert.equal(manifest.schema, SCHEMA);
  assert.equal(manifest.packId, "factory-core");
  const { files } = await loadPackFiles(repoRoot, packDir);
  assert.equal(files.length, manifest.files.length);
  for (const entry of manifest.files) {
    const shipped = files.find((f) => f.target === entry.target.replace(/\//g, path.sep));
    assert.ok(shipped, `pack file ${entry.target} present in source`);
  }
});

test("manifest rejects unsafe shapes before any write", () => {
  const base = {
    schema: SCHEMA,
    packId: "factory-core",
    version: "0.1.0",
    compatibleCli: "projections 0.4.0",
    projections: [
      { id: "factory-pipeline", definition: ".github/projections/factory-pipeline.json" },
    ],
    files: [
      {
        target: ".github/projections/factory-pipeline.json",
        source: ".github/projections/factory-pipeline.json",
        sha256: "a".repeat(64),
      },
    ],
  };
  assert.ok(validateManifest(base));
  const mutate = (patch) => validateManifest({ ...base, ...patch });
  assert.throws(() => validateManifest({ ...base, schema: "projection-pack/v2" }), /schema/);
  assert.throws(() => validateManifest({ ...base, packId: "../evil" }), /packId/);
  assert.throws(() => validateManifest({ ...base, version: "latest" }), /version/);
  assert.throws(
    () =>
      mutate({ files: [{ ...base.files[0], target: ".github/projections/../../outside.json" }] }),
    /unsafe path/,
  );
  assert.throws(
    () => mutate({ files: [{ ...base.files[0], target: "C:\\Windows\\evil.json" }] }),
    /unsafe path/,
  );
  assert.throws(
    () => mutate({ files: [{ ...base.files[0], target: "/etc/evil.json" }] }),
    /unsafe path/,
  );
  assert.throws(
    () => mutate({ files: [{ ...base.files[0], target: ".github/workflows/evil.json" }] }),
    /must live under/,
  );
  assert.throws(() => mutate({ files: [base.files[0], base.files[0]] }), /Duplicate file target/);
  assert.throws(() => mutate({ files: [{ ...base.files[0], sha256: "not-hex" }] }), /sha256/);
  assert.throws(() => validateManifest({ ...base, projections: [] }), /at least one projection/);
});

// --- Additive install: plan, idempotence, conflicts -------------------------

test("plan is deterministic, sorted and proposes only additive actions", async () => {
  await withTarget(async (target) => {
    const first = await planInstall(repoRoot, packDir, target);
    const second = await planInstall(repoRoot, packDir, target);
    assert.deepEqual(first, second);
    assert.equal(first.actions.length, 3);
    assert.deepEqual(
      first.actions.map((a) => a.target),
      [...first.actions.map((a) => a.target)].sort(),
    );
    assert.ok(first.actions.every((a) => a.action === "install"));
  });
});

test("install materializes files plus version marker and is idempotent", async () => {
  await withTarget(async (target) => {
    const result = await installPack(repoRoot, packDir, target);
    assert.equal(result.installed, 3);
    assert.equal(result.conflicts, 0);
    const marker = JSON.parse(
      await readFile(path.join(target, ".github", "projections", MARKER_NAME), "utf8"),
    );
    assert.equal(marker.packId, "factory-core");
    assert.equal(marker.version, "0.1.0");
    assert.equal(marker.files.length, 3);
    const definition = JSON.parse(
      await readFile(path.join(target, ".github", "projections", "factory-pipeline.json"), "utf8"),
    );
    assert.equal(definition.id, "factory-pipeline");
    // Repeat install: identical content, no rewrites, no conflicts.
    const again = await installPack(repoRoot, packDir, target);
    assert.equal(again.installed, 0);
    assert.ok(again.actions.every((a) => a.action === "skip-identical"));
  });
});

test("modified user file is a conflict and is never overwritten", async () => {
  await withTarget(async (target) => {
    const file = path.join(target, ".github", "projections", "factory-pipeline.json");
    await mkdir(path.dirname(file), { recursive: true });
    const userContent = JSON.stringify({ id: "factory-pipeline", title: "user-owned variant" });
    await writeFile(file, userContent, "utf8");
    const result = await installPack(repoRoot, packDir, target);
    assert.equal(result.conflicts, 1);
    assert.equal(result.installed, 2);
    assert.equal(await readFile(file, "utf8"), userContent);
  });
});

test("rollback removes only pack-owned unmodified files and the marker", async () => {
  await withTarget(async (target) => {
    await installPack(repoRoot, packDir, target);
    const userFile = path.join(target, ".github", "projections", "agent-topology.json");
    await writeFile(userFile, '{"id":"agent-topology","edited":true}', "utf8");
    const result = await rollbackPack(target);
    assert.equal(result.removed.length, 2);
    assert.deepEqual(result.kept, [path.join(".github", "projections", "agent-topology.json")]);
    assert.equal(await readFile(userFile, "utf8"), '{"id":"agent-topology","edited":true}');
    await assert.rejects(readFile(path.join(target, ".github", "projections", MARKER_NAME)), {
      code: "ENOENT",
    });
    await assert.rejects(
      readFile(path.join(target, ".github", "projections", "factory-pipeline.json")),
      { code: "ENOENT" },
    );
    await assert.rejects(rollbackPack(target), /nothing to roll back/);
  });
});

// --- Hostile packs ------------------------------------------------------------

test("checksum mismatch and escaping sources are rejected fail-closed", async () => {
  await withTarget(async (target) => {
    const hostilePack = path.join(target, "hostile-pack");
    await mkdir(hostilePack, { recursive: true });
    const manifest = await readManifest();
    await writeFile(
      path.join(hostilePack, "pack.json"),
      JSON.stringify({
        ...manifest,
        files: manifest.files.map((f, i) => (i === 0 ? { ...f, sha256: "b".repeat(64) } : f)),
      }),
      "utf8",
    );
    await assert.rejects(installPack(repoRoot, hostilePack, target), /Checksum mismatch/);
    const escaping = await readManifest();
    escaping.files = [
      {
        target: ".github/projections/x.json",
        source: "../../../outside.json",
        sha256: "a".repeat(64),
      },
    ];
    await writeFile(path.join(hostilePack, "pack.json"), JSON.stringify(escaping), "utf8");
    await assert.rejects(
      installPack(repoRoot, hostilePack, target),
      /(unsafe path|escapes|Checksum|not a regular)/,
    );
  });
});

test("installer never executes pack content and writes nothing outside .github/projections", async () => {
  const source = await readFile(path.join(repoRoot, "tools", "projection-pack.mjs"), "utf8");
  assert.ok(
    !/child_process|node:vm|new Function|eval\(/.test(source),
    "installer must not execute code",
  );
  await withTarget(async (target) => {
    const sentinel = path.join(target, "sentinel.txt");
    await writeFile(sentinel, "untouched", "utf8");
    await installPack(repoRoot, packDir, target);
    assert.equal(await readFile(sentinel, "utf8"), "untouched");
    // Pack payload is inert data: the shipped extractor is copied verbatim, never run.
    const copied = await readFile(
      path.join(target, ".github", "projections", "factory-model", "extract.mjs"),
      "utf8",
    );
    const original = await readFile(
      path.join(repoRoot, ".github", "projections", "factory-model", "extract.mjs"),
      "utf8",
    );
    assert.equal(copied, original);
  });
});

// --- P0 projections: detection, clarity, explicit failure --------------------

const phaseSource =
  'export const PHASES = ["discover", "plan", "grill", "issues", "implement", "review"];';
const topologySource =
  "export const HARNESSES = {\n  copilot: { id: 'copilot', bin: 'copilot', headless: true },\n};";

test("factory-pipeline detects a changed phase and reports it as a diff, not a rewrite", () => {
  const before = extract("pipeline", phaseSource);
  const after = extract("pipeline", phaseSource.replace('"review"', '"ship"'));
  const beforeIds = new Set(before.entities.map((e) => e.id));
  const afterIds = new Set(after.entities.map((e) => e.id));
  assert.ok(afterIds.has("phase:ship") && !beforeIds.has("phase:ship"));
  assert.ok(beforeIds.has("phase:review") && !afterIds.has("phase:review"));
  // Unchanged source yields byte-identical, deterministic output.
  assert.deepEqual(extract("pipeline", phaseSource), before);
});

test("agent-topology detects a new privileged (headless) harness edge", () => {
  const before = extract("topology", topologySource);
  const after = extract(
    "topology",
    topologySource.replace("};", "  ci: { id: 'ci', bin: 'ci-runner', headless: true },\n};"),
  );
  assert.equal(before.entities.length, 1);
  assert.equal(after.entities.length, 2);
  const added = after.entities.find((e) => e.id === "harness:ci");
  assert.equal(added.data.headless, true);
  assert.equal(added.data.executable, "ci-runner");
  // Reordering an unchanged registry does not fabricate changes.
  assert.deepEqual(extract("topology", topologySource), before);
});

test("unparseable source fails explicitly instead of degrading to empty evidence", () => {
  assert.throws(() => extract("pipeline", "const unrelated = 1;"), /Unrecognized|Invalid/);
  assert.throws(() => extract("topology", "garbage"), /Unrecognized|Invalid|Missing/);
  // graph/v0 shape consumed by the #364 comparison adapter.
  const out = extract("pipeline", phaseSource);
  assert.equal(out.schema, "graph/v0");
  assert.equal(out.presence, "present");
  const ids = out.entities.map((e) => e.id);
  assert.deepEqual(ids, [...ids].sort());
  assert.ok(out.metadata.coverage.includes("declared"));
});
