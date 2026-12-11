#!/usr/bin/env node
// Prune stale task/* branches from the remote (issue #334).
//
// Dry-run by default; deletes only orphaned branches (not ancestors of
// origin/main) that have NO open pull request. Merged branches are kept
// unless --include-merged is passed. All git/gh calls go through execFile
// with argument arrays (never a shell), matching the repo security policy.
//
// Usage:
//   node tools/prune-task-branches.mjs            # dry-run: classification only
//   node tools/prune-task-branches.mjs --apply    # delete orphaned branches
//   node tools/prune-task-branches.mjs --apply --include-merged

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";

const execFileAsync = promisify(execFile);

/** Parse `git ls-remote --heads` output into [{ name, sha }]. */
export function parseLsRemote(stdout) {
  const entries = [];
  for (const line of String(stdout).split(/\r?\n/)) {
    const m = line.match(/^([0-9a-f]{7,64})\trefs\/heads\/(.+)$/);
    if (m) entries.push({ sha: m[1], name: m[2] });
  }
  return entries;
}

const GH_PR_LIMIT = 1000;

/**
 * Open PR head refs. Fail-closed: returns null when the gh output cannot be
 * parsed or looks truncated (limit hit), so callers protect every branch.
 */
export async function fetchOpenPrBranches(exec, execOpts) {
  const { stdout: prsOut } = await exec(
    "gh",
    ["pr", "list", "--state", "open", "--json", "headRefName", "--limit", String(GH_PR_LIMIT)],
    execOpts,
  );
  let prs;
  try {
    prs = JSON.parse(prsOut || "[]");
  } catch {
    return null;
  }
  if (!Array.isArray(prs) || prs.length >= GH_PR_LIMIT) return null;
  return new Set(prs.map((p) => p.headRefName));
}

/**
 * Classify task/* branches.
 * @param {Array<{name:string, sha:string}>} entries remote branches
 * @param {Set<string>} openPrBranches head refs with an open PR
 * @param {(sha:string)=>Promise<boolean>} isAncestorOfMain
 * @returns {{merged:Array, orphaned:Array, protectedByPr:Array}}
 */
export async function classifyBranches(entries, openPrBranches, isAncestorOfMain) {
  const merged = [];
  const orphaned = [];
  const protectedByPr = [];
  for (const e of entries) {
    if (openPrBranches.has(e.name)) {
      protectedByPr.push(e);
      continue;
    }
    if (await isAncestorOfMain(e.sha)) merged.push(e);
    else orphaned.push(e);
  }
  return { merged, orphaned, protectedByPr };
}

/**
 * Run the prune workflow.
 * @param {object} opts
 * @param {(cmd:string,args:string[],opts?:object)=>Promise<{stdout:string}>} opts.exec injectable execFile-like runner
 * @param {boolean} opts.apply delete branches (default false = dry-run)
 * @param {boolean} opts.includeMerged also delete merged branches (only with apply)
 * @param {string} [opts.cwd]
 * @returns {Promise<{merged:string[], orphaned:string[], protectedByPr:string[], deleted:string[]}>}
 */
export async function pruneTaskBranches(opts) {
  const exec = opts.exec || execFileAsync;
  const execOpts = opts.cwd ? { cwd: opts.cwd } : {};

  // Fresh view of main so classification is against the real remote state.
  await exec("git", ["fetch", "origin", "main"], execOpts);

  const { stdout: lsRemote } = await exec(
    "git",
    ["ls-remote", "--heads", "origin", "refs/heads/task/*"],
    execOpts,
  );
  const all = parseLsRemote(lsRemote).filter((e) => e.name.startsWith("task/"));

  // merge-base is a purely local operation: unmerged task-branch tips are not
  // reachable from origin/main, so their objects would be missing locally
  // (exit 128). Fetch the task refs explicitly so every candidate SHA exists.
  if (all.length > 0) {
    await exec(
      "git",
      ["fetch", "--no-tags", "origin", "+refs/heads/task/*:refs/remotes/origin/task/*"],
      execOpts,
    );
  }

  const { stdout: mainShaOut } = await exec("git", ["rev-parse", "origin/main"], execOpts);
  const mainSha = mainShaOut.trim();

  let openPrBranches = await fetchOpenPrBranches(exec, execOpts);
  if (openPrBranches === null) {
    // Fail closed: if we cannot read open PRs, treat every branch as protected.
    openPrBranches = new Set(all.map((e) => e.name));
  }

  const isAncestorOfMain = async (sha) => {
    try {
      await exec("git", ["merge-base", "--is-ancestor", sha, mainSha], execOpts);
      return true;
    } catch (err) {
      // Exit code 1 = not an ancestor; any other failure propagates (fail closed).
      if (err && err.code === 1) return false;
      throw err;
    }
  };

  const { merged, orphaned, protectedByPr } = await classifyBranches(
    all,
    openPrBranches,
    isAncestorOfMain,
  );

  let targets = [...orphaned];
  if (opts.apply && opts.includeMerged) targets = [...orphaned, ...merged];

  const deleted = [];
  if (opts.apply && targets.length > 0) {
    // Re-check open PRs right before deleting (small TOCTOU window remains).
    const freshPrs = await fetchOpenPrBranches(exec, execOpts);
    const freshProtected = freshPrs === null ? new Set(targets.map((e) => e.name)) : freshPrs;
    const refs = targets.filter((e) => !freshProtected.has(e.name)).map((e) => e.name);
    if (refs.length > 0) {
      await exec("git", ["push", "origin", "--delete", ...refs], execOpts);
      deleted.push(...refs);
    }
  }

  return {
    merged: merged.map((e) => e.name),
    orphaned: orphaned.map((e) => e.name),
    protectedByPr: protectedByPr.map((e) => e.name),
    deleted,
  };
}

function printReport(r, apply, includeMerged) {
  console.log(
    `task/* branches: merged=${r.merged.length} orphaned=${r.orphaned.length} protected-by-open-PR=${r.protectedByPr.length}`,
  );
  for (const name of r.merged) console.log(`  MERGED    ${name}`);
  for (const name of r.orphaned) console.log(`  ORPHANED  ${name}`);
  for (const name of r.protectedByPr) console.log(`  OPEN-PR   ${name}`);
  if (!apply) {
    console.log("dry-run: nothing deleted. Re-run with --apply to delete orphaned branches.");
    return;
  }
  if (includeMerged) console.log("--include-merged: merged branches also targeted.");
  console.log(`deleted ${r.deleted.length} branches.`);
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  const apply = process.argv.includes("--apply");
  const includeMerged = process.argv.includes("--include-merged");
  pruneTaskBranches({ apply, includeMerged })
    .then((r) => printReport(r, apply, includeMerged))
    .catch((err) => {
      console.error(`ERROR: ${err.message || err}`);
      process.exit(1);
    });
}
