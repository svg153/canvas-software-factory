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
//   node tools/projection-pack.mjs update   [--pack-dir DIR] [--target DIR] [--json]
//   node tools/projection-pack.mjs rollback [--target DIR] [--json]
//
// The manifest may additionally declare (all optional, fail-closed validated,
// #417): per-projection `renderer` ids (absence = native renderer fallback),
// `rules` (file targets pinned in files[]), `portable` and `coverage`
// (e.g. "declared-only"). Declarations are metadata only; the pack never
// ships executable renderer code.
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
// Optional declared surface (#417): renderer ids and coverage tokens are
// lowercase identifiers; a pack never ships executable renderer code.
const RENDERER_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const COVERAGE_TOKEN = /^[a-z0-9-]{1,64}$/;
const MAX_RULES = 32;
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
    // Optional declared renderer (#417): absence means the native renderer
    // fallback; a custom renderer id is declarative metadata only, never code.
    if (p.renderer !== undefined && !RENDERER_ID.test(String(p.renderer)))
      throw Error(`Projection '${p.id}': renderer id is invalid`);
  }
  // Optional manifest-level declarations (#417): pack portability, explicit
  // coverage statement and pack-level renderer fallback. All fail-closed.
  if (manifest.renderer !== undefined && !RENDERER_ID.test(String(manifest.renderer)))
    throw Error("Manifest renderer id is invalid");
  if (manifest.portable !== undefined && typeof manifest.portable !== "boolean")
    throw Error("Manifest portable must be a boolean");
  if (manifest.coverage !== undefined && !COVERAGE_TOKEN.test(String(manifest.coverage)))
    throw Error("Manifest coverage must be a lowercase token (e.g. 'declared-only')");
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
  // Optional rules declaration (#417): each rule file must live under
  // .github/projections/ and be shipped in files[] (so its checksum is pinned).
  if (manifest.rules !== undefined) {
    if (!Array.isArray(manifest.rules) || manifest.rules.length > MAX_RULES)
      throw Error(`Manifest rules must be an array (<= ${MAX_RULES})`);
    const ruleIds = new Set();
    for (const r of manifest.rules) {
      if (!r || typeof r !== "object") throw Error("Manifest rule entry must be an object");
      if (r.id !== undefined) {
        if (!PROJECTION_ID.test(String(r.id))) throw Error("Manifest rule id is invalid");
        if (ruleIds.has(r.id)) throw Error(`Duplicate rule id '${r.id}'`);
        ruleIds.add(r.id);
      }
      const file = safeRelPath(r.file, "Rule file");
      if (!file.startsWith(".github/projections/"))
        throw Error(`Rule file '${file}' must live under .github/projections/`);
      if (!targets.has(file))
        throw Error(`Rule file '${file}' is not declared in files[] (checksum unpinned)`);
    }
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

// Pure read: what a rollback WOULD remove (only files still carrying the exact
// pack checksum; user edits and unsafe paths survive). Used by dry-runs.
export async function planRollback(targetDir) {
  const markerPath = join(targetDir, TARGET_ROOT, MARKER_NAME);
  let marker;
  try {
    marker = JSON.parse(await readFile(markerPath, "utf8"));
  } catch {
    throw Error("No projection pack marker found; nothing to roll back");
  }
  if (marker.schema !== MARKER_SCHEMA)
    throw Error("Marker schema unrecognized; refusing to roll back");
  const willRemove = [];
  const kept = [];
  for (const file of marker.files ?? []) {
    if (typeof file?.target !== "string") continue;
    const dest = resolve(targetDir, file.target);
    const rel = relative(resolve(targetDir), dest);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
      kept.push(file.target);
      continue;
    }
    try {
      const st = await lstat(dest);
      if (!st.isFile()) {
        kept.push(file.target);
        continue;
      }
      // Only files still carrying the exact pack checksum are removable:
      // user edits survive any rollback.
      if (sha256(await readFile(dest)) !== file.sha256) {
        kept.push(file.target);
        continue;
      }
      willRemove.push(file.target);
    } catch (err) {
      if (err.code !== "ENOENT") kept.push(file.target);
    }
  }
  return { packId: marker.packId, version: marker.version, willRemove, kept, markerPath };
}

export async function rollbackPack(targetDir) {
  const plan = await planRollback(targetDir);
  for (const target of plan.willRemove) await rm(resolve(targetDir, target));
  await rm(plan.markerPath, { force: true });
  return { packId: plan.packId, version: plan.version, removed: plan.willRemove, kept: plan.kept };
}

// In-place update to a new pack version (#417): pack-owned files the user has
// NOT modified are replaced with the new pack copy; user-modified or unknown
// files stay untouched (reported as conflict). Files dropped from the new pack
// are retained in place — explicit rollback removes them. Without a marker,
// update degrades to a plain additive install.
export async function updatePack(repoRoot, packDir, targetDir) {
  const markerPath = join(targetDir, TARGET_ROOT, MARKER_NAME);
  let marker = null;
  try {
    marker = JSON.parse(await readFile(markerPath, "utf8"));
  } catch {
    marker = null;
  }
  if (!marker || marker.schema !== MARKER_SCHEMA) {
    const result = await installPack(repoRoot, packDir, targetDir);
    return { ...result, mode: "install" };
  }
  const plan = await planInstall(repoRoot, packDir, targetDir);
  const { manifest, files } = await loadPackFiles(repoRoot, packDir);
  const byTarget = new Map(files.map((f) => [f.target, f]));
  const markerSum = new Map((marker.files ?? []).map((f) => [f?.target, f?.sha256]));
  const actions = [];
  const written = [];
  const replaced = []; // [{ dest, oldBytes }] restored if the update fails midway
  let updated = 0;
  let installed = 0;
  let conflicts = 0;
  try {
    for (const action of plan.actions) {
      const file = byTarget.get(action.target);
      if (action.action === "skip-identical") {
        actions.push({ target: action.target, action: "skip-identical" });
        continue;
      }
      if (action.action === "install") {
        const dest = resolve(targetDir, file.target);
        await mkdir(dirname(dest), { recursive: true });
        await writeAtomic(dest, file.bytes);
        written.push(dest);
        installed++;
        actions.push({ target: action.target, action: "install" });
        continue;
      }
      // Conflict: target exists and differs from the pack copy. Replace it
      // only when it is pack-owned per the marker AND byte-identical to it.
      const owned = markerSum.has(action.target);
      const current = owned ? await readFile(resolve(targetDir, file.target)) : null;
      const userModified = owned && sha256(current) !== markerSum.get(action.target);
      if (owned && !userModified) {
        const dest = resolve(targetDir, file.target);
        replaced.push({ dest, oldBytes: current });
        await writeAtomic(dest, file.bytes);
        updated++;
        actions.push({ target: action.target, action: "update" });
      } else {
        conflicts++;
        actions.push({
          target: action.target,
          action: "conflict",
          reason: userModified
            ? "user-modified file; left untouched"
            : "target file differs from pack copy; left untouched",
        });
      }
    }
    // Files the old pack shipped but the new one dropped stay in place.
    const retained = (marker.files ?? [])
      .map((f) => f?.target)
      .filter((t) => typeof t === "string" && !byTarget.has(t));
    const newMarker = {
      schema: MARKER_SCHEMA,
      packId: manifest.packId,
      version: manifest.version,
      compatibleCli: manifest.compatibleCli,
      files: plan.actions.map((a) => ({
        target: a.target,
        sha256: sha256(byTarget.get(a.target).bytes),
      })),
    };
    await writeAtomic(markerPath, Buffer.from(JSON.stringify(newMarker, null, 2) + "\n", "utf8"));
    written.push(markerPath);
    return {
      packId: manifest.packId,
      version: manifest.version,
      compatibleCli: manifest.compatibleCli,
      mode: "update",
      actions,
      updated,
      installed,
      conflicts,
      retained,
    };
  } catch (err) {
    // Atomicity: restore replaced bytes, remove created files, never touch
    // pre-existing user content.
    for (const { dest, oldBytes } of replaced) {
      try {
        await writeAtomic(dest, oldBytes);
      } catch {
        /* best effort */
      }
    }
    for (const path of written.reverse()) {
      try {
        await rm(path, { force: true });
      } catch {
        /* best effort */
      }
    }
    throw err;
  }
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
  if (!["plan", "install", "update", "rollback"].includes(opts.command))
    throw Error("Command must be plan, install, update or rollback");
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
    else if (opts.command === "update") result = await updatePack(repoRoot, packDir, targetDir);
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
  if (result.mode === "update")
    lines.push(
      `Updated ${result.updated}, installed ${result.installed}, conflicts ${result.conflicts}, retained ${result.retained.length} (never overwritten).`,
    );
  else if (result.installed !== undefined)
    lines.push(`Installed ${result.installed}, conflicts ${result.conflicts} (never overwritten).`);
  return lines.join("\n");
}
