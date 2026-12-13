#!/usr/bin/env node
// Benchmark harness for the Projections evidence layer (#418): compare a
// shared extraction cache against a fresh native Projections MCP/CLI run on
// the same task, before any new cache is trusted in the pipeline.
// Read-only and dependency-free: never installs, downloads or enables trust.
// Writes at most one bounded JSON evidence artifact. Advisory only — exit 3
// whenever evidence is incomplete, so missing telemetry or unavailable
// providers is reported as UNKNOWN, never as a clean or zero result.
//
// Usage:
//   node tools/projections-cache-compare.mjs --repo owner/name --pr 123
//        [--ids factory-ci] [--stub fixture.json] [--cache-dir dir]
//        [--ttl ms] [--out artifact.json] [--timeout ms] [--now ISO]
//
// --stub runs fully offline against a local fixture (no gh, no Projections
// CLI) so the comparison itself is testable and reproducible. Live mode
// requires the gh CLI and the pinned Projections 0.4.0 binary already
// installed; it never fetches or installs anything. The harness performs NO
// LLM/provider calls at all (no paid runs): token/cost telemetry is only
// reported when the fixture explicitly provides it, otherwise it stays null.
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { createHash } from "node:crypto";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  collectProjectionReview,
  parseProjectionIds,
  clampTimeoutMs,
} from "../com.github.copilot/extensions/software-factory/runner/lib/projections.mjs";
import {
  computeCacheKey,
  readCacheEntry,
  writeCacheEntry,
  CACHE_LIMITS,
} from "../com.github.copilot/extensions/software-factory/runner/lib/projection-cache.mjs";

const SCHEMA = "projections-cache-compare/v1";
const REPO = /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.][A-Za-z0-9_.-]*$/;
const MAX_ARTIFACT_BYTES = 1_000_000;
const READ_ONLY_BINS = new Set(["projections", "gh-projections", "git"]);
const WRITE_METHODS = /(?:^|\s)(?:-X|--method)[= ]*(POST|PUT|PATCH|DELETE)\b/i;

export function parseCompareArgs(argv) {
  const opts = {
    repo: "", pr: 0, ids: ["factory-ci"], fixturePath: "", cacheDir: "", out: "",
    timeoutMs: undefined, ttlMs: CACHE_LIMITS.DEFAULT_TTL_MS, now: "",
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = argv[++i];
    if (flag === "--repo") opts.repo = String(value ?? "");
    else if (flag === "--pr") opts.pr = Number(value);
    else if (flag === "--ids") opts.ids = String(value ?? "").split(",");
    else if (flag === "--stub") opts.fixturePath = String(value ?? "");
    else if (flag === "--cache-dir") opts.cacheDir = String(value ?? "");
    else if (flag === "--out") opts.out = String(value ?? "");
    else if (flag === "--timeout") opts.timeoutMs = Number(value);
    else if (flag === "--ttl") opts.ttlMs = Number(value);
    else if (flag === "--now") opts.now = String(value ?? "");
    else throw Error("Unknown argument: " + flag);
  }
  if (!REPO.test(opts.repo)) throw Error("--repo must be owner/name");
  if (!Number.isSafeInteger(opts.pr) || opts.pr < 1) throw Error("--pr must be a positive integer");
  if (opts.timeoutMs !== undefined && !(Number.isSafeInteger(opts.timeoutMs) && opts.timeoutMs >= 1000 && opts.timeoutMs <= 150_000)) {
    throw Error("--timeout must be an integer between 1000 and 150000 milliseconds");
  }
  if (!Number.isSafeInteger(opts.ttlMs) || opts.ttlMs <= 0) throw Error("--ttl must be a positive integer");
  if (opts.now) {
    const date = new Date(opts.now);
    if (Number.isNaN(date.getTime())) throw Error("--now must be an ISO timestamp");
    opts.now = date.toISOString();
  }
  return opts;
}

function validateFixture(fixture) {
  if (!fixture || typeof fixture !== "object" || Array.isArray(fixture)) throw Error("Fixture must be a JSON object");
  if (!fixture.pull || typeof fixture.pull !== "object") throw Error("Fixture requires a pull metadata object");
  if (fixture.version !== undefined && typeof fixture.version !== "string") throw Error("Fixture version must be a string");
  if (fixture.definitions !== undefined && (typeof fixture.definitions !== "object" || fixture.definitions === null || Array.isArray(fixture.definitions))) {
    throw Error("Fixture definitions must be an object");
  }
  if (fixture.telemetry !== undefined && (typeof fixture.telemetry !== "object" || fixture.telemetry === null || Array.isArray(fixture.telemetry))) {
    throw Error("Fixture telemetry must be an object");
  }
  if (!fixture.comparisons || typeof fixture.comparisons !== "object" || Array.isArray(fixture.comparisons)) {
    throw Error("Fixture requires a comparisons object");
  }
  return fixture;
}

function stubRunners(fixture) {
  const runGh = async () => JSON.stringify(fixture.pull);
  const run = async (bin, args) => {
    if (bin === "git") return "";
    if (args[0] === "--version") {
      if (typeof fixture.version !== "string") throw Error("projections CLI not available in fixture");
      return fixture.version;
    }
    const id = args[3];
    const doc = Object.prototype.hasOwnProperty.call(fixture.comparisons, id) ? fixture.comparisons[id] : undefined;
    if (doc === undefined) throw Error("no stub comparison for projection " + id);
    return JSON.stringify(doc);
  };
  return { run, runGh };
}

// Read-only tool allowlist (#418): only the pinned read-only binaries may be
// invoked, never --trust, installs or downloads, and gh is restricted to GET
// API reads. Any violation fails closed instead of being tolerated.
function readOnlyGuard(run, runGh) {
  const violation = (msg) => Object.assign(new Error(msg), { readOnlyViolation: true });
  const guardedRun = async (bin, args, cwd, timeoutMs) => {
    if (!READ_ONLY_BINS.has(bin)) throw violation("read-only allowlist violation: binary " + bin);
    if (args.some((a) => /--trust|install|download/i.test(String(a)))) throw violation("read-only allowlist violation: forbidden flag");
    return run(bin, args, cwd, timeoutMs);
  };
  const guardedGh = async (args) => {
    if (args[0] !== "api") throw violation("read-only allowlist violation: gh " + args[0]);
    if (WRITE_METHODS.test(args.join(" "))) throw violation("read-only allowlist violation: gh write method");
    return runGh(args);
  };
  return { run: guardedRun, runGh: guardedGh };
}

function unknownTelemetry() {
  // Missing telemetry is UNKNOWN, never zero (#418).
  return { inputTokens: null, outputTokens: null, costUsd: null, source: "unknown" };
}

function aggregateTelemetry(fixture, ids) {
  const telemetry = fixture?.telemetry;
  const values = ids.map((id) => telemetry?.[id]);
  if (!values.length || values.some((v) => !v || !Number.isFinite(v.inputTokens) || !Number.isFinite(v.outputTokens) || !Number.isFinite(v.costUsd))) {
    return unknownTelemetry();
  }
  return {
    inputTokens: values.reduce((sum, v) => sum + v.inputTokens, 0),
    outputTokens: values.reduce((sum, v) => sum + v.outputTokens, 0),
    costUsd: values.reduce((sum, v) => sum + v.costUsd, 0),
    source: "fixture-reported",
  };
}

async function timed(fn) {
  const started = performance.now();
  const result = await fn();
  return { result, wallMs: Math.round((performance.now() - started) * 1000) / 1000 };
}

function contextBytes(payload) {
  return Buffer.byteLength(JSON.stringify(payload ?? null));
}

// Shared extraction cache path: key-bound lookup first, fresh extraction and
// atomic cache write on miss. Only conclusive results are cached; failures and
// stale entries are measured, never stored. The definition digest must be
// observable, otherwise the cache path reports unavailability instead of
// fabricating a key.
async function runCachePath({ repo, pr, ids, boundedTimeout, cacheDir, ttlMs, now, run, runGh, collect, fixture }) {
  const state = { cacheHit: false, staleHits: 0, failures: 0, cachedWrites: 0, cacheUnavailableReason: null };
  const measured = await timed(async () => {
    let meta;
    try {
      meta = JSON.parse(await runGh(["api", "repos/" + repo + "/pulls/" + pr]));
    } catch {
      state.failures++;
      return { status: "incomplete", reason: "PR metadata unavailable", projections: [] };
    }
    const base = meta?.base?.sha;
    const head = meta?.head?.sha;
    const digests = ids.map((id) => {
      const def = fixture?.definitions?.[id];
      return typeof def === "string" && def.length ? requireDigest(def) : null;
    });
    if (digests.some((d) => d === null)) {
      state.cacheUnavailableReason = "definition digest not observable; cache key would be fabricated";
      // Fall through to a fresh (uncached) extraction so the path still measures.
    }
    const projections = [];
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      const key = digests[i] && base && head
        ? computeCacheKey({ repo, baseSha: base, headSha: head, projectionId: id, definitionDigest: digests[i], cliVersion: "0.4.0", config: { timeoutMs: boundedTimeout } })
        : null;
      let cached = null;
      if (key) {
        const read = await readCacheEntry({ dir: cacheDir, key, now });
        if (read.status === "hit") {
          state.cacheHit = true;
          cached = read.entry.payload;
        } else if (read.status === "stale") state.staleHits++;
        else if (read.status === "unsafe") state.failures++;
      }
      if (cached) {
        projections.push(cached);
        continue;
      }
      try {
        const review = await collect({ repoPath: process.cwd(), repo, pr, ids: [id], timeoutMs: boundedTimeout, run, runGh });
        const projection = review.projections?.[0] ?? { id, status: "incomplete", reason: review.reason ?? "no comparison produced" };
        projections.push(projection);
        if (key && (projection.status === "findings" || projection.status === "no-structural-change")) {
          await writeCacheEntry({
            dir: cacheDir, key,
            entry: {
              key, createdAt: now, ttlMs,
              payload: projection,
              provenance: { cliVersion: "0.4.0", definitionDigest: digests[i], repo, baseSha: base, headSha: head },
            },
          });
          state.cachedWrites++;
        } else if (projection.status === "incomplete") state.failures++;
      } catch (err) {
        // Allowlist violations fail closed; they are never downgraded to incomplete.
        if (err?.readOnlyViolation) throw err;
        state.failures++;
        projections.push({ id, status: "incomplete", reason: "cache path extraction failed" });
      }
    }
    const status = projections.some((p) => p.status === "incomplete") ? "incomplete"
      : projections.some((p) => p.status === "findings") ? "findings" : "no-structural-change";
    return { status, projections, reason: null };
  });
  return {
    path: "shared-cache",
    status: measured.result.status,
    reason: measured.result.reason ?? state.cacheUnavailableReason,
    cacheHit: state.cacheHit,
    staleHits: state.staleHits,
    cachedWrites: state.cachedWrites,
    failures: state.failures,
    wallMs: measured.wallMs,
    contextBytes: contextBytes(measured.result.projections),
    projections: measured.result.projections,
  };
}

// Fresh native path: always extracts via the projections MCP/CLI runner with
// no cache involvement, so it is the reference measurement.
async function runNativePath({ repo, pr, ids, boundedTimeout, run, runGh, collect }) {
  const state = { failures: 0 };
  const measured = await timed(async () => {
    try {
      const review = await collect({ repoPath: process.cwd(), repo, pr, ids, timeoutMs: boundedTimeout, run, runGh });
      return review;
    } catch (err) {
      if (err?.readOnlyViolation) throw err;
      state.failures++;
      return { status: "incomplete", reason: "native extraction failed", projections: [] };
    }
  });
  const review = measured.result;
  return {
    path: "native-mcp",
    status: review.status,
    reason: review.reason ?? null,
    cacheHit: false,
    staleHits: 0,
    cachedWrites: 0,
    failures: state.failures + review.projections.filter((p) => p.status === "incomplete").length,
    wallMs: measured.wallMs,
    contextBytes: contextBytes(review.projections),
    projections: review.projections,
  };
}

// Definition digest helper kept local so the cache key never depends on a
// digest the harness cannot observe.
function requireDigest(text) {
  return createHash("sha256").update(text).digest("hex");
}

export async function runCacheCompare({ repo, pr, ids, fixture, cacheDir, ttlMs = CACHE_LIMITS.DEFAULT_TTL_MS, out, timeoutMs, nowIso, run, runGh, collect = collectProjectionReview }) {
  const parsedIds = parseProjectionIds(ids.join(","));
  const boundedTimeout = clampTimeoutMs(timeoutMs);
  const now = nowIso ? new Date(nowIso).getTime() : Date.now();
  if (!cacheDir) throw Error("a --cache-dir is required for the shared-cache path");
  let mode = "live";
  let liveRun = run;
  let liveGh = runGh;
  if (fixture) {
    mode = "stub";
    const stubs = stubRunners(validateFixture(fixture));
    liveRun = run || stubs.run;
    liveGh = runGh || stubs.runGh;
  }
  const guarded = readOnlyGuard(liveRun, liveGh);
  const cachePath = await runCachePath({ repo, pr, ids: parsedIds, boundedTimeout, cacheDir, ttlMs, now, ...guarded, collect, fixture });
  const nativePath = await runNativePath({ repo, pr, ids: parsedIds, boundedTimeout, ...guarded, collect });
  const telemetry = aggregateTelemetry(fixture, parsedIds);
  const taskCount = parsedIds.length;
  const generatedAt = new Date().toISOString();
  const artifact = {
    schemaVersion: SCHEMA,
    mode,
    generatedAt,
    advisoryOnly: true,
    repo,
    pr,
    prUrl: "https://github.com/" + repo + "/pull/" + pr,
    ids: parsedIds,
    cache: { dir: cacheDir, ttlMs, limits: CACHE_LIMITS },
    results: { cachePath: stripProjections(cachePath), nativePath: stripProjections(nativePath) },
    agreement: {
      statusMatch: cachePath.status === nativePath.status,
      cacheStatus: cachePath.status,
      nativeStatus: nativePath.status,
    },
    rates: {
      taskCount,
      cacheHitRate: cachePath.cacheHit ? 1 / taskCount : 0,
      staleRate: cachePath.staleHits / taskCount,
      failureRate: (cachePath.failures + nativePath.failures) / (2 * taskCount),
    },
    telemetry,
    policy: "Advisory benchmark only. Unknown telemetry is never zero. No LLM/provider calls, no paid runs, no trust escalation; read-only tool allowlist enforced.",
  };
  const serialized = JSON.stringify(artifact, null, 2);
  if (Buffer.byteLength(serialized) > MAX_ARTIFACT_BYTES) throw Error("Comparison artifact exceeds bounded size");
  if (out) {
    await mkdir(path.dirname(out), { recursive: true }).catch(() => {});
    await writeFile(out, serialized + "\n", "utf8");
  }
  const exitCode = cachePath.status === "incomplete" || nativePath.status === "incomplete" ? 3 : 0;
  return { artifact, serialized, exitCode };
}

function stripProjections(pathResult) {
  // Bounded artifact: only normalized, bounded summaries; raw payloads stay out.
  const rest = { ...pathResult };
  delete rest.projections;
  return rest;
}

async function main(argv) {
  const opts = parseCompareArgs(argv);
  let fixture;
  if (opts.fixturePath) {
    const raw = await readFile(opts.fixturePath, "utf8");
    fixture = validateFixture(JSON.parse(raw));
  }
  const { serialized, exitCode } = await runCacheCompare({ ...opts, fixture });
  console.log(serialized);
  if (exitCode === 3) console.error("Cache comparison finished with incomplete evidence (exit 3). Unknown is never zero.");
  return exitCode;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (err) {
    const usage = /Unknown argument|must|requires|Specify 1-3/.test(String(err?.message));
    console.error("projections-cache-compare: " + (err?.message || err));
    process.exitCode = usage ? 2 : 1;
  }
}