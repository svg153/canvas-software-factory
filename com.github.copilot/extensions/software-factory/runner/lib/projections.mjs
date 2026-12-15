// Optional, read-only structural evidence. Never downloads a CLI or enables trust.
import { execFile } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { gh } from "./gh.mjs";

const exec = promisify(execFile);
const SHA = /^[a-f0-9]{40}$/;
const SLUG = /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.][A-Za-z0-9_.-]*$/;
const ID = /^[a-z0-9][a-z0-9-]{0,79}$/;
const allowedStatus = new Set(["added", "removed", "modified", "unchanged"]);
const MAX_PRS = 3;
const MAX_IDS = 3;
const MAX_SAMPLE = 12;

// Definition-layout detection (#453): the folder layout needs CLI >= 0.5.0 and is
// pinned to 0.6.0 since the Phase B native adoption; the flat layout keeps the
// 0.4.0 pin. The production advisory gate stays on the 0.4.0 default — only
// explicit callers (e.g. the structural review lab, whose checkout layout is
// known) pin another version.
const PINNED_CLI_VERSIONS = new Set(["0.4.0", "0.5.0", "0.6.0"]);

export function detectProjectionLayout(repoPath) {
  const dir = join(repoPath, ".github", "projections");
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return "unknown";
  }
  // Folder = <id>/projection.json directories (sentinel real de v0.5.0, verificado
  // contra el repo migrado). El layout plano tampoco tiene directorios con
  // projection.json (extractor custom, intent fixtures).
  if (entries.some((e) => e.isDirectory() && existsSync(join(dir, e.name, "projection.json")))) return "folder";
  if (entries.some((e) => e.isFile() && e.name.endsWith(".json"))) return "flat";
  return "unknown";
}

export function pinnedCliVersionForLayout(layout) {
  return layout === "folder" ? "0.6.0" : "0.4.0";
}

export function parseProjectionIds(raw) {
  if (typeof raw !== "string") throw new Error("Projection IDs must be a string");
  const values = [...new Set(String(raw || "").split(",").map((s) => s.trim()).filter(Boolean))];
  if (!values.length || values.length > MAX_IDS || !values.every((id) => ID.test(id))) {
    throw new Error("Specify 1-3 projection IDs (comma separated, lowercase alphanumeric/hyphens)");
  }
  return values;
}

export function normalizeComparison(doc, id) {
  if (
    doc?.format !== "projections.comparison" || doc.error ||
    !Array.isArray(doc.comparison?.changes) ||
    !Array.isArray(doc.before?.extraction?.entities) ||
    !Array.isArray(doc.after?.extraction?.entities) ||
    !Array.isArray(doc.before?.extraction?.relationships) ||
    !Array.isArray(doc.after?.extraction?.relationships)
  ) return { id, status: "incomplete", reason: "invalid comparison document" };
  const changes = doc.comparison.changes;
  if (changes.some((c) => !c || typeof c.id !== "string" || !allowedStatus.has(c.status))) {
    return { id, status: "incomplete", reason: "unknown comparison change schema" };
  }
  const meaningful = changes.filter((c) => c.status !== "unchanged");
  const counts = { added: 0, removed: 0, modified: 0 };
  for (const c of meaningful) counts[c.status]++;
  const before = doc.before.extraction.entities.length;
  const after = doc.after.extraction.entities.length;
  const notices = Array.isArray(doc.notices) ? doc.notices.length : 0;
  // Empty coverage or notices need human interpretation, never present a false clear.
  return {
    id,
    status: !before || !after || notices ? "incomplete" : meaningful.length ? "findings" : "no-structural-change",
    before, after, counts, notices,
    sample: meaningful.slice(0, MAX_SAMPLE).map((c) => ({
      status: c.status,
      id: [...c.id.slice(0, 120)].filter((ch) => ch.charCodeAt(0) >= 32 && ch.charCodeAt(0) !== 127).join(""),
    })),
  };
}

async function defaultRun(binary, args, cwd, timeoutMs = 25_000) {
  const { stdout } = await exec(binary, args, {
    cwd, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, windowsHide: true,
  });
  return stdout.trim();
}

// Bounded execution window: never unbounded scans, never silently extended (#364).
export function clampTimeoutMs(timeoutMs) {
  return Number.isSafeInteger(timeoutMs) && timeoutMs >= 1000 ? Math.min(timeoutMs, 150_000) : 25_000;
}

export async function collectProjectionReview({ repoPath, repo, pr, ids, timeoutMs, cliVersion = "0.4.0", runGh = gh, run }) {
  const runCmd = run || ((bin, args, cwd) => defaultRun(bin, args, cwd, clampTimeoutMs(timeoutMs)));
  if (!SLUG.test(repo) || !Number.isSafeInteger(pr) || pr < 1) throw Error("Invalid repository or PR");
  if (!PINNED_CLI_VERSIONS.has(cliVersion)) throw Error("Unsupported pinned Projections CLI version");
  ids = parseProjectionIds(ids.join(","));
  const result = { provider: "githubnext/projections", pr, repo, url: "https://github.com/" + repo + "/pull/" + pr, status: "incomplete", projections: [] };
  const readPr = async () => JSON.parse(await runGh(["api", "repos/" + repo + "/pulls/" + pr]));
  let meta;
  try {
    meta = await readPr();
    if (!SHA.test(meta?.base?.sha ?? "") || !SHA.test(meta?.head?.sha ?? "") || meta.base.repo?.full_name?.toLowerCase() !== repo.toLowerCase()) {
      return { ...result, reason: "unbound PR revisions" };
    }
  } catch { return { ...result, reason: "PR metadata unavailable" }; }
  result.base = meta.base.sha;
  result.head = meta.head.sha;
  let binary = "";
  for (const candidate of ["projections", "gh-projections", "gh-projections-050", "gh-projections-060"]) {
    try {
      const version = await runCmd(candidate, ["--version"], repoPath);
      if (version === "projections " + cliVersion) { binary = candidate; result.version = cliVersion; break; }
    } catch { /* optional CLI unavailable */ }
  }
  if (!binary) return { ...result, reason: "pinned Projections " + cliVersion + " not installed" };
  try {
    for (const sha of [result.base, result.head]) await runCmd("git", ["cat-file", "-e", sha + "^{commit}"], repoPath);
  } catch { return { ...result, reason: "exact Git revisions not available locally" }; }
  for (const id of ids) {
    try {
      const output = await runCmd(binary, ["compare", result.base + ".." + result.head, "-p", id, "--json", "--no-cache"], repoPath);
      result.projections.push(normalizeComparison(JSON.parse(output), id));
    } catch (err) {
      // A timeout is explicit incomplete evidence, never a silent pass (#364).
      const timedOut = !!(err && (err.killed === true || err.signal === "SIGTERM" || /timed out/i.test(String(err.message))));
      result.projections.push({ id, status: "incomplete", reason: timedOut ? "projection comparison timed out" : "comparison failed or requires trust" });
    }
  }
  try {
    const latest = await readPr();
    if (latest?.base?.sha !== result.base || latest?.head?.sha !== result.head) {
      return { ...result, projections: [], reason: "PR revisions changed during extraction" };
    }
  } catch { return { ...result, projections: [], reason: "unable to revalidate PR revisions" }; }
  result.status = result.projections.some((p) => p.status === "incomplete")
    ? "incomplete"
    : result.projections.some((p) => p.status === "findings") ? "findings" : "no-structural-change";
  return result;
}

export async function collectRoundProjections(state, { rawIds = process.env.SF_PROJECTIONS_IDS, collect = collectProjectionReview } = {}) {
  const ids = parseProjectionIds(rawIds);
  const prs = [...new Set((state.prs || []).filter((p) => Number(p.round ?? state.round) === Number(state.round)).map((p) => Number(p.number)).filter((n) => Number.isSafeInteger(n) && n > 0))].slice(0, MAX_PRS);
  const reviews = [];
  for (const pr of prs) reviews.push(await collect({ repoPath: state.repo_path, repo: state.repo, pr, ids }));
  return { round: state.round, reviews, advisoryOnly: true, checkedAt: new Date().toISOString() };
}
