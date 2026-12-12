// Artifact lifecycle and reviewer-first publication for Projections evidence (#415).
// Pure module: no network, no CLI, no DOM, no filesystem. Every function returns a
// PLAN that a human or a caller with explicit authority must execute; nothing here
// deletes, comments, uploads or mutates anything by itself.
//
// Safety model (issue #415):
// - Evidence is bound to an immutable SHA pair; when the head changes, the base is
//   missing or the expiry passed, the state is explicitly stale/expired — never a
//   false clear.
// - Publication is reviewer-first: ONE sticky bot comment per PR (updated in place,
//   never duplicated) plus an optional bounded managed section inside the PR
//   description that replaces only its own marker block and never overwrites human
//   text.
// - Native Issue Artifacts prefer approved plans or compact links, versioned by
//   name; raw HTML bytes are never published through them and the undocumented PR
//   artifact UI is never relied upon (see docs/projections-review-artifacts.md).
// - Preview branch cleanup requires an explicit reviewed apply; a plan is not an
//   apply, and branch removal is not a guarantee of physical Git object deletion.

import { normalizeEvidenceUrl, parseExpiresAt, evaluateEvidenceFreshness } from "./projection-evidence.mjs";

const SHA = /^[a-f0-9]{40}$/;

export const STICKY_COMMENT_MARKER = "<!-- projections-evidence -->";
export const MANAGED_SECTION_START = "<!-- projections-managed:start -->";
export const MANAGED_SECTION_END = "<!-- projections-managed:end -->";
export const MAX_COMMENT_BODY_CHARS = 20_000;
export const MAX_MANAGED_SECTION_CHARS = 8_000;
export const MAX_COMMENTS_INSPECTED = 500;

function isSha(value) {
  return typeof value === "string" && SHA.test(value);
}

// Lifecycle state of a published evidence artifact against the CURRENT revisions.
// Returns { state, stale, reason, freshness }. "stale" is true for every state that
// is not conclusively current, so stale/expired/missing evidence can never pass as
// clear (#364 exit-code semantics extended to publication).
export function evaluateArtifactLifecycle({ binding = null, current = null, expiresAt = null, now = new Date() } = {}) {
  const freshness = evaluateEvidenceFreshness({ expiresAt, now });
  if (!binding || !isSha(binding.base) || !isSha(binding.head)) {
    return { state: "missing-binding", stale: true, reason: "evidence lacks a valid 40-hex base/head binding; regenerate against current revisions", freshness };
  }
  if (freshness.state === "expired") {
    return { state: "expired", stale: true, reason: "published evidence expiry has passed; regenerate against the exact current revisions", freshness };
  }
  if (!current || !isSha(current.head) || !isSha(current.base)) {
    return { state: "unverified", stale: true, reason: "current PR revisions could not be observed; evidence cannot be confirmed current", freshness };
  }
  if (current.head !== binding.head) {
    return { state: "stale-head", stale: true, reason: "PR head moved after publication; the linked evidence describes an older head", freshness };
  }
  if (current.base !== binding.base) {
    return { state: "stale-base", stale: true, reason: "PR base moved after publication; the comparison base is outdated", freshness };
  }
  return { state: "current", stale: false, reason: null, freshness };
}

// Reviewer-first publication: exactly ONE sticky bot comment per PR. If a comment
// by the same author already carries the marker, the plan updates it in place; only
// when none exists does it plan creation. Other comments are never touched.
export function planStickyCommentUpdate({ author, comments, body, marker = STICKY_COMMENT_MARKER } = {}) {
  if (typeof author !== "string" || !author.length || author.length > 200) throw Error("author must be a bounded string");
  if (!Array.isArray(comments)) throw Error("comments must be an array");
  if (typeof body !== "string" || !body.length) throw Error("body must be a non-empty string");
  if (!body.includes(marker)) throw Error("body must contain the sticky marker " + marker);
  if (body.length > MAX_COMMENT_BODY_CHARS) throw Error("body exceeds the bounded comment size (" + MAX_COMMENT_BODY_CHARS + " chars)");
  const inspected = comments.slice(0, MAX_COMMENTS_INSPECTED);
  const mine = inspected.filter((c) => c && typeof c.body === "string" && c.body.includes(marker) && c.user?.login === author);
  const newest = mine.length ? mine.reduce((a, b) => ((Number(b.id) || 0) > (Number(a.id) || 0) ? b : a)) : null;
  return {
    dryRun: true,
    marker,
    action: newest ? "update" : "create",
    commentId: newest ? newest.id ?? null : null,
    body,
    partial: comments.length > MAX_COMMENTS_INSPECTED,
    policy: "One sticky comment per PR, updated in place; comments not owned by this marker are never modified or deleted.",
  };
}

// Optional bounded managed section in the PR description. When the start/end
// markers already exist, ONLY the text between them is replaced; otherwise the
// block is appended. Human text outside the markers is preserved byte-for-byte.
export function planManagedDescriptionUpdate({ description = "", section } = {}) {
  if (typeof description !== "string") throw Error("description must be a string");
  if (typeof section !== "string" || !section.length) throw Error("section must be a non-empty string");
  if (section.length > MAX_MANAGED_SECTION_CHARS) throw Error("section exceeds the bounded size (" + MAX_MANAGED_SECTION_CHARS + " chars)");
  if (section.includes(MANAGED_SECTION_START) || section.includes(MANAGED_SECTION_END)) {
    throw Error("section must not contain managed-section markers");
  }
  const block = MANAGED_SECTION_START + "\n" + section + "\n" + MANAGED_SECTION_END;
  const startIdx = description.indexOf(MANAGED_SECTION_START);
  const endIdx = description.indexOf(MANAGED_SECTION_END);
  if (startIdx !== -1 && endIdx > startIdx) {
    const next = description.slice(0, startIdx) + block + description.slice(endIdx + MANAGED_SECTION_END.length);
    return { action: "replace", description: next, dryRun: true };
  }
  const separator = description.length ? "\n\n" : "";
  return { action: "append", description: description + separator + block, dryRun: true };
}

// Native Issue Artifacts are durable and versioned, with no documented
// retention-days control and no documented html_url for PRs. Reviewer-first
// policy: publish approved plans or COMPACT LINKS, versioned by name, and never
// raw HTML bytes (issue #413 read-back showed embedded bytes diverge from the
// canonical artifact, so HTML bytes must not be treated as evidence).
export function planIssueArtifact({ pr, repo, htmlArtifactUrl = "", pngFallbackUrl = "", expiresAt = null, binding = null, summary = "", now = new Date() } = {}) {
  if (!Number.isSafeInteger(pr) || pr < 1) throw Error("pr must be a positive integer");
  if (typeof repo !== "string" || !/^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.][A-Za-z0-9_.-]*$/.test(repo)) throw Error("repo must be owner/name");
  if (typeof summary !== "string" || summary.length > MAX_MANAGED_SECTION_CHARS) throw Error("summary must be bounded");
  if (/<\s*script|<\s*iframe|javascript:/i.test(summary)) throw Error("summary must not embed executable content");
  const generatedAt = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(generatedAt.getTime())) throw Error("now must be a valid date");
  const links = [];
  if (htmlArtifactUrl) links.push({ kind: "html", url: normalizeEvidenceUrl(htmlArtifactUrl, "htmlArtifactUrl") });
  if (pngFallbackUrl) links.push({ kind: "png", url: normalizeEvidenceUrl(pngFallbackUrl, "pngFallbackUrl") });
  const expiry = parseExpiresAt(expiresAt);
  const version = generatedAt.toISOString().replace(/[:.]/g, "-").replace("Z", "");
  const name = `projections-evidence-pr-${pr}-v${version}.md`;
  const lines = [
    `# Projections evidence — PR #${pr} (${repo})`,
    "",
    `Generated: ${generatedAt.toISOString()} · schema: projections-dry-run/v1 · delivery: external-link-only`,
  ];
  if (binding && isSha(binding.base) && isSha(binding.head)) {
    lines.push(`Binding: base ${binding.base.slice(0, 12)}… head ${binding.head.slice(0, 12)}…`);
  }
  if (expiry) lines.push(`Expires: ${expiry.toISOString()}`);
  lines.push("", `PR: https://github.com/${repo}/pull/${pr}`);
  for (const link of links) lines.push(`${link.kind === "png" ? "PNG fallback" : "HTML artifact (open in isolated viewer, do not execute blindly)"}: ${link.url}`);
  if (summary) lines.push("", summary);
  lines.push("", "Policy: compact versioned link only. Raw HTML bytes are never republished through Issue Artifacts and the undocumented PR artifact UI is not relied upon. Evidence staleness is judged against the current head/base, never as a false clear.");
  return {
    delivery: "native-issue-artifact",
    dryRun: true,
    issue: null,
    pr,
    name,
    version,
    body: lines.join("\n"),
    links,
    policy: "Prefer approved plans or compact links; versioned names; no raw HTML bytes; no undocumented PR UI; no reliance on changed HTML bytes.",
  };
}

// Reviewed apply plan for factory-owned preview refs. Derived exclusively from
// inventory records already classified as "candidate" (closed PR, age >= 30 days,
// unprotected). Without explicit confirmation the plan stays a review document;
// removal of a ref is never a guarantee of physical Git object deletion, and the
// SHA must be re-fetched at apply time (a race between plan and apply invalidates
// the record).
export function planPreviewApply(records, { confirmed = false } = {}) {
  if (!Array.isArray(records)) throw Error("records must be an array");
  const deletions = records
    .filter((r) => r && r.decision === "candidate" && typeof r.ref === "string" && isSha(r.sha))
    .map((r) => ({ ref: r.ref, pr: r.pr, shaAtPlanTime: r.sha, closedAt: r.closedAt ?? null, ageDays: r.ageDays ?? null }));
  const safeguards = [
    "Deletion requires an explicit reviewed apply; this plan alone never deletes anything.",
    "Re-verify each branch SHA and PR state immediately before apply; any change invalidates the record.",
    "Removing a branch ref is not a guarantee of physical Git object deletion.",
    "Protected research/article assets are allowlisted and can never appear as deletion candidates.",
  ];
  return {
    dryRun: !confirmed,
    status: confirmed ? "ready-for-explicit-apply" : "requires-reviewed-confirmation",
    count: deletions.length,
    deletions,
    safeguards,
  };
}