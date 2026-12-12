// Read-only inventory. Never deletes refs, comments, or artifacts.
// --apply-plan adds a reviewed deletion PLAN (still no deletion: apply itself is
// a future, separately authorized step requiring contents:write and re-verified
// SHAs). --confirm marks the plan as reviewed; it still does not delete anything.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { planPreviewApply } from "../com.github.copilot/extensions/software-factory/runner/lib/projection-lifecycle.mjs";
const run = promisify(execFile);
const prefix = "refs/heads/projections-preview/pr-";
const shaPattern = /^[a-f0-9]{40}$/;
const day = 86400000;
export async function planPreviewInventory(refs, { getPr, protectedPrs = [], now = Date.now(), limit = 100 } = {}) {
  if (!Array.isArray(refs) || !Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !Number.isFinite(now)) throw Error("Invalid inventory input");
  const protectedSet = new Set(protectedPrs);
  const records = [];
  for (const ref of refs.slice(0, limit)) {
    const name = ref?.ref;
    const match = typeof name === "string" && name.match(/^refs\/heads\/projections-preview\/pr-([1-9]\d*)$/);
    const pr = match ? Number(match[1]) : null;
    const sha = ref?.object?.sha;
    if (!match || !Number.isSafeInteger(pr) || !shaPattern.test(sha ?? "")) {
      records.push({ ref: String(name || "").slice(0, 180), decision: "retain", reason: "invalid or not factory-owned ref" });
      continue;
    }
    const record = { ref: name, pr, sha, decision: "retain" };
    if (protectedSet.has(pr)) { records.push({ ...record, reason: "protected research/article evidence" }); continue; }
    try {
      const info = await getPr(pr);
      if (info?.number !== pr || info.state !== "closed") {
        records.push({ ...record, reason: info?.state === "open" ? "PR open" : "PR state not verified" }); continue;
      }
      const closed = typeof info.closed_at === "string" ? Date.parse(info.closed_at) : NaN;
      if (!Number.isFinite(closed) || closed > now) { records.push({ ...record, reason: "invalid close timestamp" }); continue; }
      const ageDays = Math.floor((now - closed) / day);
      records.push({ ...record, ageDays, closedAt: info.closed_at, decision: ageDays >= 30 ? "candidate" : "retain", reason: ageDays >= 30 ? "closed at least 30 days; requires reviewed apply and fresh SHA" : "retention window" });
    } catch { records.push({ ...record, reason: "PR metadata unavailable" }); }
  }
  return { dryRun: true, partial: refs.length > limit, inspected: records.length, total: refs.length, records };
}
async function gh(endpoint) {
  const { stdout } = await run("gh", ["api", endpoint], { timeout: 15000, maxBuffer: 8 * 1024 * 1024 });
  return JSON.parse(stdout);
}
async function main() {
  const argv = process.argv.slice(2);
  const applyPlan = argv.includes("--apply-plan");
  const confirmed = argv.includes("--confirm");
  if ((applyPlan || confirmed) && !argv.includes("--apply-plan")) throw Error("--confirm requires --apply-plan");
  const repo = process.env.GITHUB_REPOSITORY || argv.filter((a) => !a.startsWith("--"))[0] || "";
  if (!/^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.][A-Za-z0-9_.-]*$/.test(repo)) throw Error("Set GITHUB_REPOSITORY or provide owner/repo");
  const protectedPrs = JSON.parse(await readFile(new URL("../.github/projections-preview-protected.json", import.meta.url), "utf8")).protectedPrs;
  if (!Array.isArray(protectedPrs) || !protectedPrs.every(n => Number.isSafeInteger(n) && n > 0)) throw Error("Invalid protected PR list");
  const refs = await gh("repos/" + repo + "/git/matching-refs/" + prefix.slice(5));
  const result = await planPreviewInventory(refs, { protectedPrs, getPr: pr => gh("repos/" + repo + "/pulls/" + pr) });
  const output = applyPlan ? { repo, ...result, applyPlan: planPreviewApply(result.records, { confirmed }) } : { repo, ...result };
  console.log(JSON.stringify(output, null, 2));
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
