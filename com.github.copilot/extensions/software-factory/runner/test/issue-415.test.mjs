// Issue #415 acceptance tests: artifact lifecycle (stale/expired/race, never a
// false clear) and reviewer-first publication (one sticky comment, bounded managed
// description section, versioned compact Issue Artifact plan, reviewed apply plan).
// Pure functions only — no network, no CLI, no deletion.
import test from "node:test";
import assert from "node:assert/strict";

import {
  evaluateArtifactLifecycle,
  planStickyCommentUpdate,
  planManagedDescriptionUpdate,
  planIssueArtifact,
  planPreviewApply,
  STICKY_COMMENT_MARKER,
  MANAGED_SECTION_START,
  MANAGED_SECTION_END,
  MAX_MANAGED_SECTION_CHARS,
} from "../lib/projection-lifecycle.mjs";
import { planPreviewInventory } from "../../../../../tools/projections-preview-inventory.mjs";

const base = "a".repeat(40);
const head = "b".repeat(40);
const now = new Date("2026-12-12T00:00:00Z");
const binding = { base, head };
const htmlUrl = "https://github.com/example/test/actions/runs/1/artifacts/2";

// --- Lifecycle: stale/expired/race, never a false clear -----------------------

test("lifecycle is current only when binding matches current revisions and expiry is valid", () => {
  const r = evaluateArtifactLifecycle({ binding, current: binding, expiresAt: "2027-01-15T00:00:00Z", now });
  assert.equal(r.state, "current");
  assert.equal(r.stale, false);
  const expiring = evaluateArtifactLifecycle({ binding, current: binding, expiresAt: new Date(now.getTime() + 60_000).toISOString(), now });
  assert.equal(expiring.state, "current");
  assert.equal(expiring.freshness.state, "expiring");
});

test("head race (stale-head) and moved base (stale-base) are explicitly stale", () => {
  const race = evaluateArtifactLifecycle({ binding, current: { base, head: "c".repeat(40) }, expiresAt: "2027-01-15T00:00:00Z", now });
  assert.equal(race.state, "stale-head");
  assert.equal(race.stale, true);
  const movedBase = evaluateArtifactLifecycle({ binding, current: { base: "d".repeat(40), head }, expiresAt: "2027-01-15T00:00:00Z", now });
  assert.equal(movedBase.state, "stale-base");
  assert.equal(movedBase.stale, true);
});

test("missing binding, missing current revisions and expiry are stale, never clear", () => {
  const missingBinding = evaluateArtifactLifecycle({ binding: { base, head: null }, current: binding, now });
  assert.equal(missingBinding.state, "missing-binding");
  assert.equal(missingBinding.stale, true);
  const noCurrent = evaluateArtifactLifecycle({ binding, current: null, expiresAt: "2027-01-15T00:00:00Z", now });
  assert.equal(noCurrent.state, "unverified");
  assert.equal(noCurrent.stale, true);
  const expired = evaluateArtifactLifecycle({ binding, current: binding, expiresAt: "2026-12-01T00:00:00Z", now });
  assert.equal(expired.state, "expired");
  assert.equal(expired.stale, true);
  // Malformed SHAs never count as a verified binding.
  const malformed = evaluateArtifactLifecycle({ binding: { base: "zz", head: "b".repeat(40) }, current: binding, now });
  assert.equal(malformed.state, "missing-binding");
});

// --- Reviewer-first publication: one sticky comment ----------------------------

const author = "github-actions[bot]";
const comment = (id, body, login = author) => ({ id, body, user: { login } });

test("sticky comment plan creates once, then updates in place", () => {
  const body = "Evidence\n" + STICKY_COMMENT_MARKER + "\nlink";
  const created = planStickyCommentUpdate({ author, comments: [], body });
  assert.equal(created.action, "create");
  assert.equal(created.commentId, null);
  const updated = planStickyCommentUpdate({ author, comments: [comment(1, "unrelated human comment"), comment(2, body)], body });
  assert.equal(updated.action, "update");
  assert.equal(updated.commentId, 2);
});

test("sticky comment plan ignores other authors and bounds the body", () => {
  const body = "Evidence\n" + STICKY_COMMENT_MARKER + "\nlink";
  const otherAuthor = planStickyCommentUpdate({ author, comments: [comment(1, body, "someone-else")], body });
  assert.equal(otherAuthor.action, "create");
  assert.throws(() => planStickyCommentUpdate({ author, comments: [], body: "no marker" }), /marker/);
  assert.throws(
    () => planStickyCommentUpdate({ author, comments: [], body: "Evidence\n" + STICKY_COMMENT_MARKER + "\n" + "x".repeat(19_990) }),
    /bounded/,
  );
  assert.throws(() => planStickyCommentUpdate({ author, comments: "nope", body }), /array/);
});

// --- Bounded managed section in the PR description -----------------------------

test("managed description section appends once and replaces only its own block", () => {
  const appended = planManagedDescriptionUpdate({ description: "Human intro.\n\n## Review", section: "Latest evidence: link" });
  assert.equal(appended.action, "append");
  assert.match(appended.description, /Human intro\./);
  assert.match(appended.description, /Latest evidence: link/);
  const humanText = "Human text kept.\n" + MANAGED_SECTION_START + "\nOLD BLOCK\n" + MANAGED_SECTION_END + "\nMore human text.";
  const replaced = planManagedDescriptionUpdate({ description: humanText, section: "NEW BLOCK" });
  assert.equal(replaced.action, "replace");
  assert.match(replaced.description, /Human text kept\./);
  assert.match(replaced.description, /More human text\./);
  assert.match(replaced.description, /NEW BLOCK/);
  assert.ok(!replaced.description.includes("OLD BLOCK"));
});

test("managed section is bounded and cannot smuggle markers", () => {
  assert.throws(() => planManagedDescriptionUpdate({ description: "", section: "x".repeat(MAX_MANAGED_SECTION_CHARS + 1) }), /bounded/);
  assert.throws(() => planManagedDescriptionUpdate({ description: "", section: MANAGED_SECTION_START }), /markers/);
  assert.throws(() => planManagedDescriptionUpdate({ description: "", section: "" }), /non-empty/);
});

// --- Native Issue Artifacts: compact versioned links, never HTML bytes ---------

test("issue artifact plan is versioned, compact and link-only", () => {
  const plan = planIssueArtifact({
    pr: 415, repo: "example/test", htmlArtifactUrl: htmlUrl,
    pngFallbackUrl: "https://github.com/example/test/actions/runs/1/artifacts/3",
    expiresAt: "2027-01-15T00:00:00Z", binding, summary: "Approved plan: keep 30-day retention.", now,
  });
  assert.equal(plan.delivery, "native-issue-artifact");
  assert.equal(plan.dryRun, true);
  assert.match(plan.name, /^projections-evidence-pr-415-v[\dT.\-]+\.md$/);
  assert.equal(plan.links.length, 2);
  assert.ok(!/<script|<iframe/i.test(plan.body));
  assert.match(plan.body, /external-link-only/);
  assert.match(plan.body, /never republished through Issue Artifacts/);
});

test("issue artifact plan rejects executable content and invalid URLs", () => {
  assert.throws(() => planIssueArtifact({ pr: 1, repo: "example/test", summary: "<script>alert(1)</script>", now }), /executable/);
  assert.throws(() => planIssueArtifact({ pr: 1, repo: "example/test", htmlArtifactUrl: "http://github.com/x", now }), /https/);
  assert.throws(() => planIssueArtifact({ pr: 0, repo: "example/test", now }), /positive integer/);
  assert.throws(() => planIssueArtifact({ pr: 1, repo: "not-a-slug", now }), /owner\/name/);
});

// --- Reviewed apply plan (no deletion without explicit apply) ------------------

const makeRef = (n) => ({ ref: "refs/heads/projections-preview/pr-" + n, object: { sha: "a".repeat(40) } });

test("apply plan contains only candidates, requires confirmation, and states safeguards", async () => {
  const data = {
    1: { number: 1, state: "closed", closed_at: "2026-11-01T00:00:00Z" },
    2: { number: 2, state: "open" },
    3: { number: 3, state: "closed", closed_at: "2026-12-01T00:00:00Z" },
    4: { number: 4, state: "closed", closed_at: "2026-10-01T00:00:00Z" },
  };
  const inventory = await planPreviewInventory([1, 2, 3, 4, "05"].map(makeRef), {
    now: now.getTime(), protectedPrs: [4],
    getPr: async (n) => { if (!data[n]) throw Error("missing"); return data[n]; },
  });
  assert.equal(inventory.records[0].decision, "candidate");
  const unconfirmed = planPreviewApply(inventory.records);
  assert.equal(unconfirmed.dryRun, true);
  assert.equal(unconfirmed.status, "requires-reviewed-confirmation");
  assert.equal(unconfirmed.count, 1);
  assert.equal(unconfirmed.deletions[0].ref, "refs/heads/projections-preview/pr-1");
  assert.equal(unconfirmed.deletions[0].shaAtPlanTime, "a".repeat(40));
  const confirmed = planPreviewApply(inventory.records, { confirmed: true });
  assert.equal(confirmed.status, "ready-for-explicit-apply");
  assert.ok(confirmed.safeguards.some((s) => /not a guarantee of physical/.test(s)));
  assert.ok(confirmed.safeguards.some((s) => /Re-verify each branch SHA/.test(s)));
  // Garbage records never become deletion candidates.
  assert.equal(planPreviewApply([{ ref: "refs/heads/main", sha: "a".repeat(40), decision: "retain" }, { ref: "x", sha: "nope", decision: "candidate" }]).count, 0);
});

test("inventory pagination and malformed branches never yield candidates beyond limit", async () => {
  const r = await planPreviewInventory([makeRef(1), makeRef(2)], { now: now.getTime(), limit: 1, getPr: async (n) => ({ number: n, state: "closed", closed_at: "2026-01-01T00:00:00Z" }) });
  assert.equal(r.partial, true);
  assert.equal(r.inspected, 1);
  assert.equal(planPreviewApply(r.records).count, 1);
});