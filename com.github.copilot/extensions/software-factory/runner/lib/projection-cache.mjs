// Shared extraction cache for the Projections evidence layer (#418).
// Pure data only: no network, no CLI, no trust, no secrets. A cache entry is
// valid only when it is keyed by the exact repository SHAs, the definition/
// extractor digest, the pinned CLI version and the relevant config, so entries
// are never reused across environments that are not provably equivalent.
// Guarantees: bounded size per entry and per directory, explicit TTL, atomic
// writes (temp file + rename), secret-like payloads rejected, missing native
// cache provenance reported as "unknown" and never fabricated.
import { readdir, readFile, writeFile, rename, unlink, mkdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";

const SHA = /^[a-f0-9]{40}$/;
const ID = /^[a-z0-9][a-z0-9-]{0,79}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const MAX_ENTRY_BYTES = 256_000;
const MAX_CACHE_FILES = 200;
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const KEY_FIELD_ORDER = ["repo", "baseSha", "headSha", "projectionId", "definitionDigest", "cliVersion", "config"];

// Secret-like material must never enter the shared cache (#418: no secrets).
const SECRET_PATTERNS = [
  /ghp_[A-Za-z0-9]{20,}/,
  /gho_[A-Za-z0-9]{20,}/,
  /github_pat_[A-Za-z0-9_]{20,}/,
  /sk-[A-Za-z0-9]{20,}/,
  /AKIA[0-9A-Z]{16}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /"?(access_?token|api_?key|secret|password)"?\s*[:=]\s*"[^"]+"/i,
  /Bearer\s+[A-Za-z0-9._-]{20,}/,
];

export function containsSecretLike(value) {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? "");
  return SECRET_PATTERNS.some((re) => re.test(text));
}

// Deterministic cache key over the exact inputs that make an extraction
// result reusable. Any change (SHA, digest, CLI version, config) yields a
// different key: entries are never shared across non-equivalent environments.
export function computeCacheKey({ repo, baseSha, headSha, projectionId, definitionDigest, cliVersion, config }) {
  if (typeof repo !== "string" || !/^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.][A-Za-z0-9_.-]*$/.test(repo)) {
    throw new Error("cache key requires repo owner/name");
  }
  if (!SHA.test(baseSha) || !SHA.test(headSha)) throw new Error("cache key requires exact 40-hex SHAs");
  if (typeof projectionId !== "string" || !ID.test(projectionId)) throw new Error("cache key requires a projection ID");
  if (typeof definitionDigest !== "string" || !DIGEST.test(definitionDigest)) {
    throw new Error("cache key requires a 64-hex definition/extractor digest");
  }
  if (typeof cliVersion !== "string" || !cliVersion.length) throw new Error("cache key requires the CLI version");
  const normalized = { repo, baseSha, headSha, projectionId, definitionDigest, cliVersion, config: config ?? {} };
  const canonical = KEY_FIELD_ORDER.map((field) => JSON.stringify([field, normalized[field]])).join("\n");
  return createHash("sha256").update(canonical).digest("hex");
}

// Validate a cache entry before it is read or written. Fails closed: malformed,
// oversized, secret-like or key-mismatched entries are never trusted.
export function validateCacheEntry(entry, expectedKey) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return "entry must be an object";
  if (typeof entry.key !== "string" || entry.key !== expectedKey) return "entry key mismatch";
  if (!Number.isSafeInteger(entry.createdAt) || entry.createdAt < 0) return "entry createdAt must be a non-negative integer";
  if (!Number.isSafeInteger(entry.ttlMs) || entry.ttlMs <= 0) return "entry ttlMs must be a positive integer";
  if (!entry.payload || typeof entry.payload !== "object" || Array.isArray(entry.payload)) return "entry payload must be an object";
  const serialized = JSON.stringify(entry);
  if (Buffer.byteLength(serialized) > MAX_ENTRY_BYTES) return `entry exceeds bounded size (${MAX_ENTRY_BYTES} bytes)`;
  if (containsSecretLike(entry.payload)) return "entry payload contains secret-like material";
  return null;
}

export function entryAgeMs(entry, now) {
  return now - entry.createdAt;
}

// Read one cache entry. Returns an explicit status: fresh hit, stale (past TTL,
// never served as current), miss, invalid (malformed) or unsafe (secret-like).
export async function readCacheEntry({ dir, key, now = Date.now() }) {
  const file = path.join(dir, key + ".json");
  let raw;
  try {
    raw = await readFile(file, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return { status: "miss", entry: null };
    return { status: "invalid", entry: null, reason: "cache entry unreadable" };
  }
  let entry;
  try {
    entry = JSON.parse(raw);
  } catch {
    return { status: "invalid", entry: null, reason: "cache entry malformed" };
  }
  const problem = validateCacheEntry(entry, key);
  if (problem === "entry payload contains secret-like material") return { status: "unsafe", entry: null, reason: problem };
  if (problem) return { status: "invalid", entry: null, reason: problem };
  if (entryAgeMs(entry, now) > entry.ttlMs) return { status: "stale", entry };
  return { status: "hit", entry };
}

// Atomic write: serialize to a temp file in the same directory, then rename.
// Readers never observe a partial entry. Oversized or secret-like payloads are
// rejected before anything touches the disk.
export async function writeCacheEntry({ dir, key, entry }) {
  const problem = validateCacheEntry(entry, key);
  if (problem) throw new Error("refusing to cache: " + problem);
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, key + ".json");
  const tmp = file + "." + process.pid + "." + Date.now() + ".tmp";
  const serialized = JSON.stringify(entry);
  try {
    await writeFile(tmp, serialized, "utf8");
    await rename(tmp, file);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
  return { written: true, file };
}

// Bounded directory maintenance: drop expired entries and cap the total file
// count so the shared cache can never grow without limit (#418: bounded size).
export async function pruneCache({ dir, now = Date.now(), maxFiles = MAX_CACHE_FILES, ttlMs = DEFAULT_TTL_MS }) {
  let names;
  try {
    names = await readdir(dir);
  } catch (err) {
    if (err?.code === "ENOENT") return { removed: 0, remaining: 0 };
    throw err;
  }
  const entries = [];
  let removed = 0;
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const key = name.slice(0, -".json".length);
    const result = await readCacheEntry({ dir, key, now });
    if (result.status === "stale" || result.status === "invalid" || result.status === "unsafe") {
      await unlink(path.join(dir, name)).catch(() => {});
      removed++;
      continue;
    }
    if (result.status === "hit") entries.push({ key, createdAt: result.entry.createdAt });
  }
  // Oldest-first eviction beyond the cap; remaining files stay valid.
  entries.sort((a, b) => a.createdAt - b.createdAt);
  while (entries.length > maxFiles) {
    const victim = entries.shift();
    await unlink(path.join(dir, victim.key + ".json")).catch(() => {});
    removed++;
  }
  return { removed, remaining: Math.min(entries.length, maxFiles) };
}

// Native cache provenance probe (#418: test the built-in native cache before
// implementing any new one). Reads only metadata of files already present in
// the given directory; a missing or unreadable directory reports "unknown",
// never an invented result. No file is modified.
export async function probeNativeCache({ dir }) {
  const report = { available: false, provenance: "unknown", entries: [], dir };
  let names;
  try {
    names = await readdir(dir);
  } catch {
    return report;
  }
  report.available = true;
  const files = names.filter((n) => n.endsWith(".json")).slice(0, MAX_CACHE_FILES);
  for (const name of files) {
    const file = path.join(dir, name);
    const meta = { file: name, parseable: null, secretLike: false };
    try {
      const raw = await readFile(file, "utf8");
      let parsed = null;
      try {
        parsed = JSON.parse(raw);
        meta.parseable = true;
        meta.hasKey = typeof parsed?.key === "string";
        meta.hasCreatedAt = Number.isSafeInteger(parsed?.createdAt);
        meta.secretLike = containsSecretLike(parsed);
      } catch {
        meta.parseable = false;
      }
    } catch {
      meta.parseable = false;
    }
    report.entries.push(meta);
  }
  // Provenance is only as good as the observed metadata: when entries lack key
  // or timestamp fields, provenance stays "unknown" instead of being claimed.
  const fullyDescribed = report.entries.length > 0 && report.entries.every((e) => e.parseable === true && e.hasKey && e.hasCreatedAt && !e.secretLike);
  report.provenance = fullyDescribed ? "described" : "unknown";
  return report;
}

export const CACHE_LIMITS = { MAX_ENTRY_BYTES, MAX_CACHE_FILES, DEFAULT_TTL_MS };