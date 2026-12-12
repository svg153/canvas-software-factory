// Issue #418 acceptance tests: shared extraction cache keyed by exact SHA +
// definition digest + CLI version + config; secret-free, bounded, TTL, atomic
// writes; native cache provenance unknown-never-fabricated; deterministic
// precomputed-JSON vs native MCP comparison with read-only allowlist and
// unknown-never-zero telemetry.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { runCacheCompare, parseCompareArgs } from "../../../../../tools/projections-cache-compare.mjs";
import {
  computeCacheKey,
  containsSecretLike,
  validateCacheEntry,
  readCacheEntry,
  writeCacheEntry,
  pruneCache,
  probeNativeCache,
  CACHE_LIMITS,
} from "../lib/projection-cache.mjs";

const repo = "example/test";
const base = "a".repeat(40);
const head = "b".repeat(40);
const digest = "c".repeat(64);
const pull = { base: { sha: base, repo: { full_name: repo } }, head: { sha: head } };
const snap = (entities) => ({ extraction: { entities, relationships: [] } });
const noChangeDoc = {
  format: "projections.comparison",
  before: snap([{ id: "job:build" }]),
  after: snap([{ id: "job:build" }]),
  comparison: { changes: [{ id: "job:build", status: "unchanged" }] },
};
const makeFixture = (overrides = {}) => ({
  pull,
  version: "projections 0.4.0",
  definitions: { "factory-ci": "name: factory-ci\njobs: validate" },
  comparisons: { "factory-ci": noChangeDoc },
  ...overrides,
});
const makeKey = (overrides = {}) => computeCacheKey({
  repo, baseSha: base, headSha: head, projectionId: "factory-ci",
  definitionDigest: digest, cliVersion: "0.4.0", config: {}, ...overrides,
});
const makeEntry = (overrides = {}) => ({
  key: makeKey(), createdAt: 1_000_000, ttlMs: 1000,
  payload: { id: "factory-ci", status: "no-structural-change" }, ...overrides,
});

test("cache key is deterministic and sensitive to SHA, digest, CLI version and config", () => {
  assert.equal(makeKey(), makeKey());
  assert.notEqual(makeKey({ headSha: "d".repeat(40) }), makeKey());
  assert.notEqual(makeKey({ definitionDigest: "e".repeat(64) }), makeKey());
  assert.notEqual(makeKey({ cliVersion: "0.4.1" }), makeKey());
  assert.notEqual(makeKey({ config: { timeoutMs: 30_000 } }), makeKey());
  assert.notEqual(makeKey({ baseSha: "f".repeat(40) }), makeKey());
});

test("cache key rejects non-exact SHAs and unobservable digests", () => {
  assert.throws(() => makeKey({ baseSha: "abc123" }), /exact 40-hex SHAs/);
  assert.throws(() => makeKey({ definitionDigest: "short" }), /64-hex definition\/extractor digest/);
  assert.throws(() => makeKey({ projectionId: "Bad ID" }), /projection ID/);
});

test("secret-like material is detected and never cacheable", () => {
  assert.equal(containsSecretLike({ token: "ghp_" + "A".repeat(30) }), true);
  assert.equal(containsSecretLike('{"api_key": "sk-abcdefghijklmnopqrstuvwxyz"}'), true);
  assert.equal(containsSecretLike("-----BEGIN RSA PRIVATE KEY-----"), true);
  assert.equal(containsSecretLike({ id: "job:build", status: "added" }), false);
  const entry = makeEntry({ payload: { id: "factory-ci", accessToken: "gho_" + "B".repeat(30) } });
  assert.match(validateCacheEntry(entry, entry.key), /secret-like/);
});

test("entry validation fails closed on malformed, oversized or mismatched entries", () => {
  assert.equal(validateCacheEntry(makeEntry(), makeKey()), null);
  assert.match(validateCacheEntry(makeEntry(), "wrong"), /key mismatch/);
  assert.match(validateCacheEntry({ ...makeEntry(), ttlMs: 0 }, makeKey()), /ttlMs/);
  const huge = makeEntry({ payload: { blob: "x".repeat(CACHE_LIMITS.MAX_ENTRY_BYTES) } });
  assert.match(validateCacheEntry(huge, huge.key), /bounded size/);
});

test("cache reads distinguish miss, hit, stale, invalid and unsafe", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "sf-418-cache-"));
  try {
    assert.equal((await readCacheEntry({ dir, key: makeKey(), now: 1_000_000 })).status, "miss");
    await writeCacheEntry({ dir, key: makeKey(), entry: makeEntry() });
    assert.equal((await readCacheEntry({ dir, key: makeKey(), now: 1_000_500 })).status, "hit");
    assert.equal((await readCacheEntry({ dir, key: makeKey(), now: 1_000_000 + 1001 })).status, "stale");
    await writeFile(path.join(dir, makeKey() + ".json"), "{not json", "utf8");
    assert.equal((await readCacheEntry({ dir, key: makeKey(), now: 1_000_000 })).status, "invalid");
    const unsafe = makeEntry({ payload: { token: "ghp_" + "C".repeat(30) } });
    await writeFile(path.join(dir, unsafe.key + ".json"), JSON.stringify(unsafe), "utf8");
    const unsafeRead = await readCacheEntry({ dir, key: unsafe.key, now: 1_000_000 });
    assert.equal(unsafeRead.status, "unsafe");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("cache writes are atomic and leave no temp files behind", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "sf-418-atomic-"));
  try {
    const key = makeKey();
    await writeCacheEntry({ dir, key, entry: makeEntry() });
    const names = await readdir(dir);
    assert.deepEqual(names, [key + ".json"]);
    const parsed = JSON.parse(await readFile(path.join(dir, key + ".json"), "utf8"));
    assert.equal(parsed.key, key);
    await assert.rejects(() => writeCacheEntry({ dir, key, entry: makeEntry({ payload: { t: "ghp_" + "D".repeat(30) } }) }), /secret-like/);
    assert.deepEqual(await readdir(dir), [key + ".json"], "rejected write must not touch the directory");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("prune drops stale entries and caps the directory size", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "sf-418-prune-"));
  try {
    for (let i = 0; i < 5; i++) {
      const key = makeKey({ config: { i } });
      await writeCacheEntry({ dir, key, entry: makeEntry({ key, createdAt: 1_000_000 - i }) });
    }
    const pruned = await pruneCache({ dir, now: 1_000_000, maxFiles: 2 });
    assert.equal(pruned.remaining, 2);
    assert.equal(pruned.removed, 3);
    const names = await readdir(dir);
    assert.equal(names.length, 2);
    // Stale entries are removed even below the cap.
    await pruneCache({ dir, now: 10_000_000 });
    assert.equal((await readdir(dir)).length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("native cache provenance is unknown when absent or under-described", async () => {
  const missing = await probeNativeCache({ dir: path.join(tmpdir(), "sf-418-nonexistent-" + Date.now()) });
  assert.equal(missing.available, false);
  assert.equal(missing.provenance, "unknown");
  const dir = await mkdtemp(path.join(tmpdir(), "sf-418-native-"));
  try {
    const described = await probeNativeCache({ dir });
    assert.equal(described.available, true);
    assert.equal(described.provenance, "unknown", "empty directory proves nothing");
    await writeFile(path.join(dir, "partial.json"), JSON.stringify({ payload: {} }), "utf8");
    await writeFile(path.join(dir, "broken.json"), "{oops", "utf8");
    const partial = await probeNativeCache({ dir });
    assert.equal(partial.provenance, "unknown");
    await writeFile(path.join(dir, "full.json"), JSON.stringify(makeEntry()), "utf8");
    await rm(path.join(dir, "partial.json"));
    await rm(path.join(dir, "broken.json"));
    const full = await probeNativeCache({ dir });
    assert.equal(full.provenance, "described");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("stub comparison: first run misses and caches, second run hits, both conclusive", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "sf-418-compare-"));
  try {
    const first = await runCacheCompare({ repo, pr: 438, ids: ["factory-ci"], fixture: makeFixture(), cacheDir: dir });
    assert.equal(first.exitCode, 0);
    assert.equal(first.artifact.results.cachePath.status, "no-structural-change");
    assert.equal(first.artifact.results.cachePath.cacheHit, false);
    assert.equal(first.artifact.results.cachePath.cachedWrites, 1);
    assert.equal(first.artifact.results.nativePath.cacheHit, false);
    assert.equal(first.artifact.agreement.statusMatch, true);
    assert.equal(first.artifact.rates.cacheHitRate, 0);
    assert.equal(first.artifact.rates.staleRate, 0);
    assert.equal(first.artifact.rates.failureRate, 0);
    const second = await runCacheCompare({ repo, pr: 438, ids: ["factory-ci"], fixture: makeFixture(), cacheDir: dir });
    assert.equal(second.exitCode, 0);
    assert.equal(second.artifact.results.cachePath.cacheHit, true);
    assert.equal(second.artifact.rates.cacheHitRate, 1);
    assert.equal(second.artifact.results.cachePath.cachedWrites, 0);
    assert.equal(second.artifact.agreement.statusMatch, true);
    assert.ok(!second.serialized.includes('"entities"'), "raw extraction payloads stay out of the artifact");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("stale cache entry is re-extracted, counted as stale, never served as current", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "sf-418-stale-"));
  try {
    const first = await runCacheCompare({ repo, pr: 438, ids: ["factory-ci"], fixture: makeFixture(), cacheDir: dir, ttlMs: 1000 });
    assert.equal(first.exitCode, 0);
    const later = new Date(Date.now() + 5000).toISOString();
    const second = await runCacheCompare({ repo, pr: 438, ids: ["factory-ci"], fixture: makeFixture(), cacheDir: dir, ttlMs: 1000, nowIso: later });
    assert.equal(second.artifact.results.cachePath.cacheHit, false);
    assert.equal(second.artifact.results.cachePath.staleHits, 1);
    assert.equal(second.artifact.rates.staleRate, 1);
    assert.equal(second.artifact.results.cachePath.status, "no-structural-change");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("missing telemetry is unknown, never zero; fixture telemetry is reported when present", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "sf-418-telemetry-"));
  try {
    const without = await runCacheCompare({ repo, pr: 438, ids: ["factory-ci"], fixture: makeFixture(), cacheDir: dir });
    assert.deepEqual(without.artifact.telemetry, { inputTokens: null, outputTokens: null, costUsd: null, source: "unknown" });
    const withTelemetry = await runCacheCompare({
      repo, pr: 438, ids: ["factory-ci"], cacheDir: dir,
      fixture: makeFixture({ telemetry: { "factory-ci": { inputTokens: 1200, outputTokens: 300, costUsd: 0.01 } } }),
    });
    assert.equal(withTelemetry.artifact.telemetry.inputTokens, 1200);
    assert.equal(withTelemetry.artifact.telemetry.outputTokens, 300);
    assert.equal(withTelemetry.artifact.telemetry.costUsd, 0.01);
    assert.equal(withTelemetry.artifact.telemetry.source, "fixture-reported");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("incomplete evidence exits 3 and is never cached", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "sf-418-incomplete-"));
  try {
    const { artifact, exitCode } = await runCacheCompare({
      repo, pr: 438, ids: ["factory-ci"], cacheDir: dir,
      fixture: makeFixture({ version: undefined }),
    });
    assert.equal(exitCode, 3);
    assert.equal(artifact.results.cachePath.status, "incomplete");
    assert.equal(artifact.results.nativePath.status, "incomplete");
    assert.equal(artifact.rates.failureRate > 0, true);
    assert.deepEqual(await readdir(dir), [], "incomplete results must never enter the cache");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("read-only allowlist fails closed on foreign binaries and gh write methods", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "sf-418-allowlist-"));
  try {
    await assert.rejects(
      () => runCacheCompare({
        repo, pr: 438, ids: ["factory-ci"], fixture: makeFixture(), cacheDir: dir,
        collect: async ({ run }) => { await run("curl", ["https://example.com"]); return { status: "incomplete", projections: [] }; },
      }),
      /read-only allowlist violation: binary curl/,
    );
    await assert.rejects(
      () => runCacheCompare({
        repo, pr: 438, ids: ["factory-ci"], fixture: makeFixture(), cacheDir: dir,
        collect: async ({ runGh }) => { await runGh(["api", "-X", "POST", "repos/x"]); return { status: "incomplete", projections: [] }; },
      }),
      /read-only allowlist violation: gh write method/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("compare validates usage and requires a cache directory", async () => {
  assert.throws(() => parseCompareArgs(["--pr", "1"]), /--repo must be owner\/name/);
  assert.throws(() => parseCompareArgs(["--repo", repo, "--pr", "0"]), /--pr must be a positive integer/);
  assert.throws(() => parseCompareArgs(["--repo", repo, "--pr", "1", "--ttl", "0"]), /--ttl/);
  assert.throws(() => parseCompareArgs(["--repo", repo, "--pr", "1", "--now", "nope"]), /--now/);
  await assert.rejects(
    () => runCacheCompare({ repo, pr: 438, ids: ["factory-ci"], fixture: makeFixture(), cacheDir: "" }),
    /--cache-dir is required/,
  );
});