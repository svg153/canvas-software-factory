// Issue #417 acceptance tests: versioned projection-pack distribution through
// the canonical sf-install installer (additive dry-run, no overwrite of local
// custom definitions, update/rollback), cross-repo fixtures, the optional
// declared manifest surface (renderer/rules/portable/coverage, native
// renderer fallback) and the offline/no-execution guarantees. Windows and
// Linux portable: paths are built with path.join and manifest paths are
// forward-slash only.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdtemp, readFile, writeFile, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  validateManifest,
  loadPackFiles,
  planInstall,
  installPack,
  updatePack,
  planRollback,
  SCHEMA,
  MARKER_NAME,
} from "../../../../../tools/projection-pack.mjs";

const repoRoot = path.resolve(fileURLToPath(import.meta.url), "../../../../../..");
const packDir = path.join(repoRoot, "projection-packs", "factory-core");
const sfInstall = path.join(repoRoot, "tools", "sf-install.mjs");

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const readJson = async (p) => JSON.parse(await readFile(p, "utf8"));
const markerPath = (target) => path.join(target, ".github", "projections", MARKER_NAME);

const withDir = async (fn) => {
  const dir = await mkdtemp(path.join(tmpdir(), "sf-417-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

const runSfInstall = (args) =>
  spawnSync(process.execPath, [sfInstall, ...args], { encoding: "utf8" });

// --- Shipped pack: portable P0, declared-only coverage, pinned rules --------

test("shipped factory-core@0.2.0 declares portable declared-only surface with pinned rules", async () => {
  const manifest = validateManifest(await readJson(path.join(packDir, "pack.json")));
  assert.equal(manifest.packId, "factory-core");
  assert.equal(manifest.version, "0.2.0");
  assert.equal(manifest.portable, true);
  assert.equal(manifest.coverage, "declared-only");
  // Native renderer fallback: both P0 projections declare the built-in graph
  // renderer; no custom renderer code ships with the pack.
  for (const p of manifest.projections) assert.equal(p.renderer, "graph");
  const { files } = await loadPackFiles(repoRoot, packDir);
  assert.equal(files.length, manifest.files.length);
  for (const rule of manifest.rules ?? []) {
    const rel = rule.file.replace(/\//g, path.sep);
    assert.ok(
      files.some((f) => f.target === rel),
      `rule file ${rule.file} shipped and checksum-pinned in files[]`,
    );
  }
  // Portable manifest paths are forward-slash only (Windows/Linux parity).
  for (const f of manifest.files) {
    assert.ok(!f.target.includes("\\"), "targets use forward slashes");
    assert.ok(!f.source.includes("\\"), "sources use forward slashes");
  }
});

// --- Optional declared manifest surface: fail-closed validation -------------

test("manifest accepts optional declared fields and rejects unsafe shapes", () => {
  const base = {
    schema: SCHEMA,
    packId: "fixture-pack",
    version: "1.0.0",
    compatibleCli: "projections 0.4.0",
    projections: [
      { id: "fixture-pipeline", definition: ".github/projections/fixture-pipeline.json" },
    ],
    files: [
      {
        target: ".github/projections/fixture-pipeline.json",
        source: ".github/projections/fixture-pipeline.json",
        sha256: "a".repeat(64),
      },
    ],
  };
  assert.ok(
    validateManifest({
      ...base,
      portable: true,
      coverage: "declared-only",
      renderer: "graph",
      projections: [{ ...base.projections[0], renderer: "graph" }],
      rules: [{ id: "r1", file: ".github/projections/fixture-pipeline.json" }],
    }),
  );
  assert.throws(() => validateManifest({ ...base, portable: "yes" }), /portable/);
  assert.throws(() => validateManifest({ ...base, coverage: "Declared Only" }), /coverage/);
  assert.throws(() => validateManifest({ ...base, renderer: "Graph v2!" }), /renderer/);
  assert.throws(
    () => validateManifest({ ...base, projections: [{ ...base.projections[0], renderer: "bad id" }] }),
    /renderer/,
  );
  assert.throws(
    () => validateManifest({ ...base, rules: [{ id: "r1", file: ".github/other/x.json" }] }),
    /must live under/,
  );
  assert.throws(
    () => validateManifest({ ...base, rules: [{ id: "r1", file: ".github/projections/missing.json" }] }),
    /not declared/,
  );
  assert.throws(
    () =>
      validateManifest({
        ...base,
        rules: [
          { id: "r1", file: ".github/projections/fixture-pipeline.json" },
          { id: "r1", file: ".github/projections/fixture-pipeline.json" },
        ],
      }),
    /Duplicate rule/,
  );
  assert.throws(
    () => validateManifest({ ...base, rules: [{ id: "../r1", file: ".github/projections/fixture-pipeline.json" }] }),
    /rule id/,
  );
});

// --- Cross-repo fixture: pack from one repo into a different target ---------

test("cross-repo fixture installs additively without touching local custom definitions", async () => {
  await withDir(async (root) => {
    const target = path.join(root, "target-repo");
    await mkdir(path.join(target, ".github", "projections"), { recursive: true });
    // Local custom definition that differs from the pack copy: must survive.
    const customDef = path.join(target, ".github", "projections", "factory-pipeline.json");
    const customBytes = '{"id":"factory-pipeline","title":"local custom"}\n';
    await writeFile(customDef, customBytes, "utf8");
    const customExtra = path.join(target, ".github", "projections", "custom.json");
    await writeFile(customExtra, '{"id":"custom"}\n', "utf8");

    // Source repo = this repository (factory-core pack); target = another repo.
    const plan = await planInstall(repoRoot, packDir, target);
    assert.ok(plan.actions.some((a) => a.action === "conflict"));
    assert.ok(plan.actions.every((a) => a.action !== "skip-identical"));
    assert.equal(fs.existsSync(markerPath(target)), false, "plan writes nothing");

    const result = await installPack(repoRoot, packDir, target);
    assert.equal(result.conflicts, 1);
    assert.equal(result.installed, 3);
    assert.equal(await readFile(customDef, "utf8"), customBytes);
    assert.equal(await readFile(customExtra, "utf8"), '{"id":"custom"}\n');
    const marker = await readJson(markerPath(target));
    assert.equal(marker.packId, "factory-core");

    // Idempotent: reinstall is a no-op; the conflict stays a conflict.
    const again = await installPack(repoRoot, packDir, target);
    assert.equal(again.installed, 0);
    assert.equal(again.conflicts, 1);
    assert.equal(await readFile(customDef, "utf8"), customBytes);
  });
});

test("planRollback lists removable pack files and keeps user edits", async () => {
  await withDir(async (root) => {
    const target = path.join(root, "target-repo");
    await installPack(repoRoot, packDir, target);
    const edited = path.join(target, ".github", "projections", "agent-topology.json");
    await writeFile(edited, '{"id":"agent-topology","edited":true}\n', "utf8");
    const plan = await planRollback(target);
    assert.equal(plan.willRemove.length, 3);
    // Marker targets are stored with the platform separator.
    assert.deepEqual(plan.kept, [path.join(".github", "projections", "agent-topology.json")]);
    // Dry-run purity: nothing removed yet.
    assert.equal(fs.existsSync(edited), true);
    assert.equal(fs.existsSync(markerPath(target)), true);
  });
});

// --- Update in place ---------------------------------------------------------

const writeFixturePack = async (srcDir, { version, files }) => {
  await mkdir(srcDir, { recursive: true });
  const entries = [];
  for (const f of files) {
    await mkdir(path.dirname(path.join(srcDir, f.rel)), { recursive: true });
    await writeFile(path.join(srcDir, f.rel.split("/").join(path.sep)), f.bytes);
    entries.push({ target: f.rel, source: f.rel, sha256: sha256(f.bytes) });
  }
  const manifest = {
    schema: SCHEMA,
    packId: "fixture-pack",
    version,
    compatibleCli: "projections 0.4.0",
    projections: [{ id: "fixture-pipeline", definition: ".github/projections/fixture-pipeline.json" }],
    files: entries,
  };
  await writeFile(path.join(srcDir, "pack.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");
  return manifest;
};

const fixtureFiles = (version, title) => [
  {
    rel: ".github/projections/fixture-pipeline.json",
    bytes: Buffer.from(JSON.stringify({ id: "fixture-pipeline", title: `${title} ${version}` }, null, 2) + "\n", "utf8"),
  },
  {
    rel: ".github/projections/fixture-model/data.json",
    bytes: Buffer.from(JSON.stringify({ pack: "fixture-pack", version }, null, 2) + "\n", "utf8"),
  },
];

test("update replaces pack-owned unmodified files, keeps user edits and reports retained", async () => {
  await withDir(async (root) => {
    const src = path.join(root, "source-repo");
    const target = path.join(root, "target-repo");
    await writeFixturePack(src, { version: "1.0.0", files: fixtureFiles("1.0.0", "title") });
    await installPack(src, src, target);

    // User edits one pack-owned file: it must survive any update.
    const defDest = path.join(target, ".github", "projections", "fixture-pipeline.json");
    const userBytes = '{"id":"fixture-pipeline","title":"user edit"}\n';
    await writeFile(defDest, userBytes, "utf8");

    // v2.0.0 drops the data file: retained, removable only via rollback.
    const v2Files = fixtureFiles("2.0.0", "title").filter((f) => f.rel.endsWith(".json") && !f.rel.includes("fixture-model"));
    await writeFixturePack(src, { version: "2.0.0", files: v2Files });
    const result = await updatePack(src, src, target);
    assert.equal(result.mode, "update");
    assert.equal(result.version, "2.0.0");
    assert.equal(result.conflicts, 1, "user-modified file reported as conflict");
    assert.equal(result.updated, 0, "only file left pack-owned was user-modified");
    assert.equal(await readFile(defDest, "utf8"), userBytes);
    assert.deepEqual(result.retained, [path.join(".github", "projections", "fixture-model", "data.json")]);
    const marker = await readJson(markerPath(target));
    assert.equal(marker.version, "2.0.0");

    // A file dropped by v2 stays on disk with its old bytes. When a later
    // pack ships it again, ownership was lost: it is reported as a conflict
    // and never silently overwritten.
    const dataDest = path.join(target, ".github", "projections", "fixture-model", "data.json");
    const dataNow0 = await readJson(dataDest);
    assert.equal(dataNow0.version, "1.0.0", "retained file kept in place");
    await writeFixturePack(src, { version: "2.1.0", files: fixtureFiles("2.1.0", "title") });
    const result2 = await updatePack(src, src, target);
    assert.equal(result2.updated, 0);
    assert.equal(result2.conflicts, 2, "user edit + re-shipped retained file");
    const dataNow = await readJson(dataDest);
    assert.equal(dataNow.version, "1.0.0", "re-shipped file not overwritten");
    assert.equal((await readJson(markerPath(target))).version, "2.1.0");
  });
});

test("update without a marker degrades to a plain additive install", async () => {
  await withDir(async (root) => {
    const src = path.join(root, "source-repo");
    const target = path.join(root, "target-repo");
    await writeFixturePack(src, { version: "1.0.0", files: fixtureFiles("1.0.0", "title") });
    const result = await updatePack(src, src, target);
    assert.equal(result.mode, "install");
    assert.equal(result.installed, 2);
    assert.equal((await readJson(markerPath(target))).version, "1.0.0");
  });
});

// --- Distribution through the canonical sf-install installer -----------------

test("sf-install distributes the pack: dry-run writes nothing, install applies, rollback reverts", async () => {
  await withDir(async (root) => {
    const target = path.join(root, "target-repo");
    await mkdir(target, { recursive: true });

    // Dry-run: plan only, zero writes.
    const dry = runSfInstall(["--repo", target, "--projection-pack", "--dry-run"]);
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /\[dry-run\] projection-pack factory-core@0\.2\.0/);
    assert.equal(fs.existsSync(path.join(target, ".github")), false, "dry-run wrote nothing");

    // Real install through the canonical installer.
    const run = runSfInstall(["--repo", target, "--projection-pack"]);
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /factory-core@0\.2\.0/);
    assert.equal(fs.existsSync(markerPath(target)), true);
    assert.equal(
      fs.existsSync(path.join(target, ".github", "projections", "factory-pipeline.json")),
      true,
    );

    // User edits a pack file, then rollback keeps the edit and removes the rest.
    const def = path.join(target, ".github", "projections", "factory-pipeline.json");
    const userBytes = '{"id":"factory-pipeline","title":"user"}\n';
    await writeFile(def, userBytes, "utf8");
    const back = runSfInstall(["--repo", target, "--projection-pack-rollback"]);
    assert.equal(back.status, 0, back.stderr);
    assert.match(back.stdout, /Rollback factory-core@0\.2\.0/);
    assert.equal(await readFile(def, "utf8"), userBytes);
    assert.equal(
      fs.existsSync(path.join(target, ".github", "projections", "agent-topology.json")),
      false,
    );
    assert.equal(fs.existsSync(markerPath(target)), false);

    // Rollback dry-run is read-only too.
    await runSfInstall(["--repo", target, "--projection-pack"]);
    const dryBack = runSfInstall(["--repo", target, "--projection-pack-rollback", "--dry-run"]);
    assert.equal(dryBack.status, 0, dryBack.stderr);
    assert.equal(fs.existsSync(markerPath(target)), true);
  });
});

test("sf-install combines harness install and pack distribution in one run", async () => {
  await withDir(async (root) => {
    const home = path.join(root, "home");
    const target = path.join(root, "target-repo");
    await mkdir(target, { recursive: true });
    const run = runSfInstall([
      "--harness", "generic",
      "--home", home,
      "--repo", target,
      "--projection-pack",
    ]);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(
      fs.existsSync(path.join(home, ".software-factory", "runner", "sf.mjs")),
      true,
    );
    assert.equal(fs.existsSync(markerPath(target)), true);
  });
});

test("sf-install still requires --harness for runner/skill installs", () => {
  const run = runSfInstall([]);
  assert.equal(run.status, 2);
  assert.match(run.stderr, /falta --harness/);
});

test("sf-install rejects a non-directory --repo without writing", async () => {
  await withDir(async (root) => {
    const file = path.join(root, "not-a-dir.txt");
    await writeFile(file, "x", "utf8");
    const run = runSfInstall(["--repo", file, "--projection-pack"]);
    assert.equal(run.status, 2);
    assert.match(run.stderr, /no es un directorio/);
  });
});

// --- Offline / no-execution guarantees ---------------------------------------

test("installers stay offline and never execute pack or target content", async () => {
  for (const tool of ["tools/sf-install.mjs", "tools/projection-pack.mjs"]) {
    const src = await readFile(path.join(repoRoot, tool), "utf8");
    for (const forbidden of ["child_process", "node:vm", "eval(", "fetch(", "https.", "net.connect"]) {
      assert.ok(!src.includes(forbidden), `${tool} must not reference ${forbidden}`);
    }
  }
});