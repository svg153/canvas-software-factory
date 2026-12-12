#!/usr/bin/env node
// Versioned, additive projection-pack installer (#365).
//
// Installs trusted, factory-owned projection definitions/extractors into a
// target repository's `.github/projections/` directory so the native
// Projections CLI can discover them without any upstream change. The pack is
// purely data: this tool NEVER executes pack content, never imports target or
// pack code, never touches the network and never enables trust. Installing a
// pack is separate from installing the Projections CLI itself.
//
// Contract (docs/adr/0007-projection-pack-distribution.md):
//   - Additive only: existing target files are never overwritten. A file that
//     differs from the pack copy is reported as a conflict and left untouched.
//   - Idempotent: reinstalling identical content is a no-op ("skip-identical").
//   - Versioned: a marker file records packId/version and per-file checksums,
//     enabling explicit `rollback` (only pack-owned, unmodified files removed).
//   - Fail-closed validation: manifest schema, path traversal, absolute paths,
//     symlinks, checksum mismatch, duplicate targets and oversized files are
//     rejected before anything is written.
//
// Usage:
//   node tools/projection-pack.mjs plan     [--pack-dir DIR] [--target DIR] [--json]
//   node tools/projection-pack.mjs install  [--pack-dir DIR] [--target DIR] [--json]
//   node tools/projection-pack.mjs rollback [--target DIR] [--json]
//
// Exit codes: 0 success (conflicts are reported, not fatal), 1 validation or IO error.
import { readFile, writeFile, rename, mkdir, rm, lstat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join, dirname, isAbsolute, resolve, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const SCHEMA = "projection-pack/v1";
export const MARKER_SCHEMA = "projection-pack-marker/v1";
export const MARKER_NAME = ".projection-pack.json";
const TARGET_ROOT = ".github" + sep + "projections";
const PACK_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const VERSION = /^\d+\.\d+\.\d+$/;
const SHA256 = /^[0-9a-f]{64}$/;
const PROJECTION_ID = /^[a-z0-9][a-z0-9-]{0,79}$/;
const MAX_FILES = 64;
const MAX_FILE_BYTES = 1024 * 1024;

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

// Reject traversal, absolute paths, drive letters and backslash tricks.
// Manifest paths are portable forward-slash paths inside the repo.
function safeRelPath(value, label) {
  if (typeof value !== "string" || !value.length || value.length > 512)
    throw Error(`${label}: invalid path`);
  const posix = value.replace(/\\/g, "/");
  if (isAbsolute(value) || /^[A-Za-z]:/.test(value) || posix.includes(".."))
    throw Error(`${label}: unsafe path '${value}'`);
  if (posix.split("/").some((part) => part === "" || part === "."))
    throw Error(`${label}: invalid path '${value}'`);
  return posix;
}

export function validateManifest(manifest) {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest))
    throw Error("Manifest must be a JSON object");
  if (manifest.schema !== SCHEMA) throw Error(`Manifest schema must be '${SCHEMA}'`);
  if (!PACK_ID.test(String(manifest.packId ?? ""))) throw Error("Manifest packId is invalid");
  if (!VERSION.test(String(manifest.version ?? "")))
    throw Error("Manifest version must be semver x.y.z");
  if (typeof manifest.compatibleCli !== "string" || !manifest.compatibleCli.length)
    throw Error("Manifest compatibleCli is required");
  if (!Array.isArray(manifest.projections) || !manifest.projections.length)
    throw Error("Manifest requires at least one projection");
  const projectionIds = new Set();
  for (const p of manifest.projections) {
    if (!p || !PROJECTION_ID.test(String(p.id ?? "")))
      throw Error("Manifest projection id is invalid");
    if (projectionIds.has(p.id)) throw Error(`Duplicate projection id '${p.id}'`);
    projectionIds.add(p.id);
    if (typeof p.definition !== "string")
      throw Error(`Projection '${p.id}' requires a definition path`);
  }
  if (
    !Array.isArray(manifest.files) ||
    !manifest.files.length ||
    manifest.files.length > MAX_FILES
  ) {
    throw Error(`Manifest files must be a non-empty array (<= ${MAX_FILES})`);
  }
  const targets = new Set();
  for (const f of manifest.files) {
    if (!f || typeof f !== "object") throw Error("Manifest file entry must be an object");
    const target = safeRelPath(f.target, "File target");
    if (!target.startsWith(".github/projections/")) {
      throw Error(`File target '${target}' must live under .github/projections/`);
    }
    if (targets.has(target)) throw Error(`Duplicate file target '${target}'`);
    targets.add(target);
    safeRelPath(f.source, "File source");
    if (!SHA256.test(String(f.sha256 ?? "")))
      throw Error(`File '${target}': sha256 must be 64 lowercase hex chars`);
  }
  return manifest;
}

// Resolve + verify every pack file against its recorded checksum. Pure read.
export async function loadPackFiles(repoRoot, packDir) {
  const manifestPath = join(packDir, "pack.json");
  let manifest;
  try {
    manifest = validateManifest(JSON.parse(await readFile(manifestPath, "utf8")));
  } catch (err) {
    throw Error(`Invalid pack manifest: ${err.message}`);
  }
  const files = [];
  for (const entry of manifest.files) {
    const sourceAbs = resolve(repoRoot, entry.source.replace(/\//g, sep));
    const rel = relative(resolve(repoRoot), sourceAbs);
    if (!rel || rel.startsWith("..") || isAbsolute(rel))
      throw Error(`File source '${entry.source}' escapes the repository`);
    const stat = await lstat(sourceAbs);
    if (!stat.isFile()) throw Error(`File source '${entry.source}' is not a regular file`);
    const bytes = await readFile(sourceAbs);
    if (bytes.length > MAX_FILE_BYTES)
      throw Error(`File '${entry.target}' exceeds ${MAX_FILE_BYTES} bytes`);
    const digest = sha256(bytes);
    if (digest !== entry.sha256)
      throw Error(
        `Checksum mismatch for '${entry.target}': pack expects ${entry.sha256}, source has ${digest}`,
      );
    files.push({ target: entry.target.replace(/\//g, sep), bytes });
  }
  files.sort((a, b) => (a.target < b.target ? -1 : a.target > b.target ? 1 : 0));
  return { manifest, files };
}

// Deterministic additive plan. Never proposes overwriting an existing file.
export async function planInstall(repoRoot, packDir, targetDir) {
  const { manifest, files } = await loadPackFiles(repoRoot, packDir);
  const actions = [];
  for (const file of files) {
    const dest = resolve(targetDir, file.target);
    const rel = relative(resolve(targetDir), dest);
    if (!rel || rel.startsWith("..") || isAbsolute(rel))
      throw Error(`File target '${file.target}' escapes the target repository`);
    let entry;
    try {
      const st = await lstat(dest);
      if (st.isSymbolicLink()) throw Error(`Refusing to write through symlink '${file.target}'`);
      if (!st.isFile()) throw Error(`Target '${file.target}' exists and is not a regular file`);
      const current = await readFile(dest);
      entry =
        sha256(file.bytes) === sha256(current)
          ? { target: file.target, action: "skip-identical" }
          : {
              target: file.target,
              action: "conflict",
              reason: "target file differs from pack copy; left untouched",
            };
    } catch (err) {
      if (err.code === "ENOENT") entry = { target: file.target, action: "install" };
      else throw err;
    }
    actions.push(entry);
  }
  return {
    packId: manifest.packId,
    version: manifest.version,
    compatibleCli: manifest.compatibleCli,
    actions,
  };
}

const writeAtomic = async (path, bytes) => {
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, bytes);
  await rename(tmp, path);
};

export async function installPack(repoRoot, packDir, targetDir) {
  const plan = await planInstall(repoRoot, packDir, targetDir);
  const { manifest, files } = await loadPackFiles(repoRoot, packDir);
  const byTarget = new Map(files.map((f) => [f.target, f]));
  const created = [];
  let installed = 0;
  try {
    for (const action of plan.actions) {
      if (action.action !== "install") continue;
      const file = byTarget.get(action.target);
      const dest = resolve(targetDir, file.target);
      await mkdir(dirname(dest), { recursive: true });
      await writeAtomic(dest, file.bytes);
      created.push(dest);
      installed++;
    }
    const marker = {
      schema: MARKER_SCHEMA,
      packId: manifest.packId,
      version: manifest.version,
      compatibleCli: manifest.compatibleCli,
      files: plan.actions.map((a) => ({
        target: a.target,
        sha256: byTarget.get(a.target) ? sha256(byTarget.get(a.target).bytes) : "",
      })),
    };
    const markerPath = join(targetDir, TARGET_ROOT, MARKER_NAME);
    await mkdir(dirname(markerPath), { recursive: true });
    await writeAtomic(markerPath, Buffer.from(JSON.stringify(marker, null, 2) + "\n", "utf8"));
    created.push(markerPath);
  } catch (err) {
    // Atomicity: remove everything this run created, never touch pre-existing files.
    for (const path of created.reverse()) {
      try {
        await rm(path, { force: true });
      } catch {
        /* best effort */
      }
    }
    throw err;
  }
  return {
    ...plan,
    installed,
    conflicts: plan.actions.filter((a) => a.action === "conflict").length,
  };
}

export async function rollbackPack(targetDir) {
  const markerPath = join(targetDir, TARGET_ROOT, MARKER_NAME);
  let marker;
  try {
    marker = JSON.parse(await readFile(markerPath, "utf8"));
  } catch {
    throw Error("No projection pack marker found; nothing to roll back");
  }
  if (marker.schema !== MARKER_SCHEMA)
    throw Error("Marker schema unrecognized; refusing to roll back");
  const removed = [];
  const kept = [];
  for (const file of marker.files ?? []) {
    if (typeof file?.target !== "string") continue;
    const dest = resolve(targetDir, file.target);
    const rel = relative(resolve(targetDir), dest);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) continue;
    try {
      const st = await lstat(dest);
      if (!st.isFile()) {
        kept.push(file.target);
        continue;
      }
      // Only remove files still carrying the exact pack checksum: user edits survive.
      if (sha256(await readFile(dest)) !== file.sha256) {
        kept.push(file.target);
        continue;
      }
      await rm(dest);
      removed.push(file.target);
    } catch (err) {
      if (err.code !== "ENOENT") kept.push(file.target);
    }
  }
  await rm(markerPath, { force: true });
  return { packId: marker.packId, version: marker.version, removed, kept };
}

export function parseArgs(argv) {
  const opts = { command: argv[0] ?? "plan", packDir: "", targetDir: "", json: false };
  for (let i = 1; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === "--pack-dir") opts.packDir = String(argv[++i] ?? "");
    else if (flag === "--target") opts.targetDir = String(argv[++i] ?? "");
    else if (flag === "--json") opts.json = true;
    else throw Error("Unknown argument: " + flag);
  }
  if (!["plan", "install", "rollback"].includes(opts.command))
    throw Error("Command must be plan, install or rollback");
  return opts;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const toolDir = dirname(fileURLToPath(import.meta.url));
    const repoRoot = resolve(toolDir, "..");
    const packDir = opts.packDir
      ? resolve(opts.packDir)
      : join(repoRoot, "projection-packs", "factory-core");
    const targetDir = resolve(opts.targetDir || ".");
    let result;
    if (opts.command === "rollback") result = await rollbackPack(targetDir);
    else if (opts.command === "install") result = await installPack(repoRoot, packDir, targetDir);
    else result = await planInstall(repoRoot, packDir, targetDir);
    process.stdout.write(
      (opts.json ? JSON.stringify(result, null, 2) : formatResult(opts.command, result)) + "\n",
    );
  } catch (err) {
    process.stderr.write("projection-pack: " + err.message + "\n");
    process.exitCode = 1;
  }
}

function formatResult(command, result) {
  if (command === "rollback") {
    return `Rolled back pack ${result.packId}@${result.version}: removed ${result.removed.length}, kept ${result.kept.length}`;
  }
  const lines = [
    `Pack ${result.packId}@${result.version} (compatible with ${result.compatibleCli})`,
  ];
  for (const a of result.actions)
    lines.push(`  ${a.action.padEnd(14)} ${a.target}${a.reason ? " — " + a.reason : ""}`);
  if (result.installed !== undefined)
    lines.push(`Installed ${result.installed}, conflicts ${result.conflicts} (never overwritten).`);
  return lines.join("\n");
}
