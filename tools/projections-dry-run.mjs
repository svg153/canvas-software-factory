#!/usr/bin/env node
// Deterministic dry-run harness for the optional Projections evidence layer (#364).
// Read-only and dependency-free: never installs, downloads or enables trust.
// Writes at most one bounded JSON evidence artifact. Advisory only — the exit
// code never means "clear": 3 is returned whenever evidence is incomplete, so
// stale, malformed, timed-out or unavailable evidence cannot pass as clean.
//
// Usage:
//   node tools/projections-dry-run.mjs --repo owner/name --pr 123 [--ids factory-ci]
//        [--stub fixture.json] [--out artifact.json] [--timeout 25000]
//        [--artifact-url https://github.com/owner/repo/actions/runs/1/artifacts/2]
//        [--png-url https://github.com/owner/repo/actions/runs/1/artifacts/3]
//        [--expires-at 2026-12-25T00:00:00Z]
//
// --artifact-url/--png-url/--expires-at bind an already-published HTML/PNG
// evidence URL (#414) to the observed SHA pair in the artifact. URLs are
// validated strictly (https + github.com only) and are ALWAYS external links:
// the harness (and the Canvas panel) never download or execute the HTML.
//
// --stub runs fully offline against a local fixture (no gh, no Projections CLI)
// so the harness itself is testable and reproducible. Live mode requires the
// gh CLI and the pinned Projections 0.4.0 binary already installed; it never
// fetches or installs anything.
import { readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import {
  collectProjectionReview,
  parseProjectionIds,
  clampTimeoutMs,
} from "../com.github.copilot/extensions/software-factory/runner/lib/projections.mjs";
import {
  normalizeEvidenceUrl,
  parseExpiresAt,
  evaluateEvidenceFreshness,
} from "../com.github.copilot/extensions/software-factory/runner/lib/projection-evidence.mjs";
import { gh } from "../com.github.copilot/extensions/software-factory/runner/lib/gh.mjs";

const SCHEMA = "projections-dry-run/v1";
const REPO = /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.][A-Za-z0-9_.-]*$/;
const MAX_ARTIFACT_BYTES = 1_000_000;

export function parseDryRunArgs(argv) {
  const opts = {
    repo: "", pr: 0, ids: ["factory-ci"], fixturePath: "", out: "", timeoutMs: undefined,
    artifactUrl: "", pngUrl: "", expiresAt: "",
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = argv[++i];
    if (flag === "--repo") opts.repo = String(value ?? "");
    else if (flag === "--pr") opts.pr = Number(value);
    else if (flag === "--ids") opts.ids = String(value ?? "").split(",");
    else if (flag === "--stub") opts.fixturePath = String(value ?? "");
    else if (flag === "--out") opts.out = String(value ?? "");
    else if (flag === "--timeout") opts.timeoutMs = Number(value);
    else if (flag === "--artifact-url") opts.artifactUrl = String(value ?? "");
    else if (flag === "--png-url") opts.pngUrl = String(value ?? "");
    else if (flag === "--expires-at") opts.expiresAt = String(value ?? "");
    else throw Error("Unknown argument: " + flag);
  }
  if (!REPO.test(opts.repo)) throw Error("--repo must be owner/name");
  if (!Number.isSafeInteger(opts.pr) || opts.pr < 1) throw Error("--pr must be a positive integer");
  if (opts.timeoutMs !== undefined && !(Number.isSafeInteger(opts.timeoutMs) && opts.timeoutMs >= 1000 && opts.timeoutMs <= 150_000)) {
    throw Error("--timeout must be an integer between 1000 and 150000 milliseconds");
  }
  // #414: enlaces de evidencia publicados por CI, validados estrictamente
  // (https + github.com). Nunca se descargan ni ejecutan: solo se enlazan.
  if (opts.artifactUrl) opts.artifactUrl = normalizeEvidenceUrl(opts.artifactUrl, "--artifact-url");
  if (opts.pngUrl) opts.pngUrl = normalizeEvidenceUrl(opts.pngUrl, "--png-url");
  if (opts.expiresAt) {
    const date = parseExpiresAt(opts.expiresAt, "--expires-at");
    opts.expiresAt = date.toISOString();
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

// Attach a definition digest when the dry run can observe the definition text.
// Without it the digest stays null with an explicit reason: a missing digest is
// never fabricated and never implies the definition was verified.
function withDefinitionDigests(review, fixture) {
  const projections = (review.projections || []).map((p) => {
    const def = fixture?.definitions?.[p.id];
    const digest = typeof def === "string" && def.length ? createHash("sha256").update(def).digest("hex") : null;
    return {
      ...p,
      definitionDigest: digest,
      definitionDigestReason: digest ? null : "definition text not observable in this dry run; requires the pinned CLI catalog (future extension)",
    };
  });
  return { ...review, projections };
}

export async function runDryRun({ repo, pr, ids, fixture, out, timeoutMs, artifactUrl = "", pngUrl = "", expiresAt = "", run, runGh, collect = collectProjectionReview }) {
  const parsedIds = parseProjectionIds(ids.join(","));
  const boundedTimeout = clampTimeoutMs(timeoutMs);
  let mode = "live";
  let liveRun = run;
  let liveGh = runGh;
  if (fixture) {
    mode = "stub";
    const stubs = stubRunners(validateFixture(fixture));
    liveRun = run || stubs.run;
    liveGh = runGh || stubs.runGh;
  }
  const review = withDefinitionDigests(
    await collect({ repoPath: process.cwd(), repo, pr, ids: parsedIds, timeoutMs: boundedTimeout, run: liveRun, runGh: liveGh }),
    fixture,
  );
  const generatedAt = new Date();
  // #414: enlaces de evidencia ya publicados (Actions artifact / bot comment),
  // vinculados al par SHA observado. Solo metadatos: el harness nunca descarga
  // ni ejecuta el HTML; la entrega es exclusivamente por enlace externo.
  const hasEvidence = Boolean(artifactUrl || pngUrl || expiresAt);
  const evidence = hasEvidence
    ? {
        htmlArtifactUrl: artifactUrl || null,
        pngFallbackUrl: pngUrl || null,
        expiresAt: expiresAt || null,
        freshness: evaluateEvidenceFreshness({ expiresAt: expiresAt || null, now: generatedAt }),
        binding: { base: review.base ?? null, head: review.head ?? null },
        delivery: "external-link-only",
      }
    : null;
  const artifact = {
    schemaVersion: SCHEMA,
    mode,
    generatedAt: generatedAt.toISOString(),
    advisoryOnly: true,
    repo,
    pr,
    prUrl: "https://github.com/" + repo + "/pull/" + pr,
    ids: parsedIds,
    reviews: [review],
    evidence,
    summary: {
      status: review.status,
      reason: review.reason ?? null,
      base: review.base ?? null,
      head: review.head ?? null,
      provider: review.provider,
      providerVersion: review.version ?? null,
      projectionStatuses: review.projections.map((p) => ({ id: p.id, status: p.status, reason: p.reason ?? null })),
    },
    policy: "Advisory evidence only. incomplete, timeout, stale or malformed evidence never means clear; no merge authority, no new mandatory status check, no extra LLM calls.",
  };
  const serialized = JSON.stringify(artifact, null, 2);
  if (Buffer.byteLength(serialized) > MAX_ARTIFACT_BYTES) throw Error("Evidence artifact exceeds bounded size");
  if (out) await writeFile(out, serialized + "\n", "utf8");
  // Exit 0 only when every projection produced conclusive evidence; 3 whenever
  // anything is incomplete, so CI or humans cannot mistake absence for clean.
  const exitCode = review.status === "incomplete" ? 3 : 0;
  return { artifact, serialized, exitCode };
}

async function main(argv) {
  const opts = parseDryRunArgs(argv);
  let fixture;
  if (opts.fixturePath) {
    const raw = await readFile(opts.fixturePath, "utf8");
    fixture = validateFixture(JSON.parse(raw));
  }
  const { serialized, exitCode } = await runDryRun({ ...opts, fixture });
  console.log(serialized);
  if (exitCode === 3) console.error("Dry run finished with incomplete evidence (exit 3). Incomplete never means clear.");
  return exitCode;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (err) {
    const usage = /Unknown argument|must|requires|Invalid repository or PR|Specify 1-3/.test(String(err?.message));
    console.error("projections-dry-run: " + (err?.message || err));
    process.exitCode = usage ? 2 : 1;
  }
}